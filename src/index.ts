import { appendFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import { MARKER, MemoryStore, type ClipOptions } from "./store.js"
import { askSavant, type SavantOptions } from "./savant.js"

/**
 * Savant memory for OpenCode.
 *
 * mode "memory" (default): record everything, replace compaction with a Savant hand-over written from the full
 * history, and give every agent and subagent a `memory_recall` tool.
 * mode "record": only record the log (the baseline arm of a benchmark; OpenCode compacts as usual).
 * mode "off": do nothing.
 */
const INSTRUCTIONS = `${MARKER}
You have long-term memory: the complete, unedited history of this task (including work done by subagents and everything from before any compaction) is kept and can be queried with the \`memory_recall\` tool.
Call \`memory_recall\` with a specific question:
- right after your context was compacted, to recover details you need;
- before retrying a fix, to check whether it was already tried and why it failed;
- before deleting, reverting or rewriting code, to check for user instructions or earlier decisions about it;
- when you are unsure what the user asked for or decided earlier.
Recall answers cite history entries like [#42]. A recall call takes several seconds, so ask focused questions rather than calling it every step.`

const SWARM_INSTRUCTIONS = `This memory is shared by every agent working on this task: the main agent and all subagents running in parallel. Everything each of you does is recorded into it as you work.
- Use \`memory_post\` to tell the others something short and important: what you are taking on ("claiming: src/auth/*"), a finding, a decision, or a warning ("do not upgrade lodash, it breaks the build").
- Before starting a piece of work, ask \`memory_recall\` whether another agent already did it, is doing it, or found it fails.
- When you spawn subagents, they receive a briefing from the shared memory automatically, so your task prompt can stay short.`

const BRIEFING_QUESTION = (agent: string, task: string) => `A new subagent (${agent}) is starting in parallel with others. Its task:
<task>
${task.slice(0, 6000)}
</task>
Brief it from the shared history. Be short (under 400 words), specific, and cite entries. Include only what matters for this task:
- user rules and preferences that apply to it;
- related work other agents have done, are claiming, or found (so it does not duplicate or conflict);
- approaches already tried for this area that failed, and why;
- relevant decisions and their reasons.
If nothing in the history bears on this task, say so in one line.`

const HANDOVER_QUESTION = (agent: string) => `The working agent (${agent}) has run out of context and its window is about to be cleared.
Write the hand-over note it will continue from. Use exactly these sections, be specific (paths, names, commands, numbers), and cite entries:
## Goal
What the user asked for, in their words where possible, including later changes to the request.
## User rules and preferences
Everything the user required, forbade or corrected, explicit or implied by their reactions.
## Done so far
What is finished and verified, and how it was verified.
## Tried and failed — do not repeat
Each approach that failed or was reverted, and why.
## Decisions
Choices made and the reason for each.
## Current state
What the agent was in the middle of, the latest test or build result, and anything left broken.
## Next steps
The concrete next actions.
Finish with one line reminding the agent it can ask \`memory_recall\` for any detail.`

export async function setup(ctx: any) {
  {
    const opts = (ctx.options ?? {}) as Record<string, any>
    const mode: "memory" | "record" | "off" = (process.env.SAVANT_MEMORY_MODE as any) ?? opts.mode ?? "memory"
    if (mode === "off") return

    const dir: string =
      process.env.SAVANT_MEMORY_DIR ?? opts.dir ?? path.join(ctx.location.directory, ".opencode", "savant-memory")
    const clipOpts: ClipOptions = { head: opts.clipHead ?? 2_000, tail: opts.clipTail ?? 800 }
    // About 3.3M tokens at ~3.5 chars a token, leaving room under Savant's 4M window for the question and answer.
    const maxChars: number = opts.maxHistoryChars ?? 11_500_000
    const savant: SavantOptions = {
      apiKey: process.env.SUBQ_API_KEY ?? opts.apiKey ?? "",
      baseURL: process.env.SUBQ_BASE_URL ?? opts.baseURL ?? "https://api.subq.ai/v1",
      model: process.env.SAVANT_MEMORY_MODEL ?? opts.model ?? "subq-savant-latest",
      maxOutputTokens: opts.maxOutputTokens ?? 8_000,
      timeoutMs: opts.timeoutMs ?? 300_000,
    }

    // Swarm mode: subagents get a briefing from the shared memory when they start, and can post notes to each other.
    const swarm: boolean = (process.env.SAVANT_MEMORY_SWARM ?? String(opts.swarm ?? "true")) !== "false"
    const briefed = new Set<string>()

    const stores = new Map<string, MemoryStore>()
    const roots = new Map<string, string>()
    const events = (root: string, row: Record<string, unknown>) =>
      appendFileSync(path.join(dir, `${root}.events.jsonl`), JSON.stringify({ t: Date.now(), mode, ...row }) + "\n")

    /** Subagents share their top-level session's memory. */
    const rootOf = async (sessionID: string): Promise<string> => {
      const known = roots.get(sessionID)
      if (known) return known
      let current = sessionID
      for (let i = 0; i < 10; i++) {
        const info: any = await ctx.session.get({ sessionID: current as any }).catch(() => undefined)
        const parent = info?.parentID
        if (!parent) break
        current = String(parent)
      }
      roots.set(sessionID, current)
      return current
    }
    const storeFor = async (sessionID: string) => {
      const root = await rootOf(sessionID)
      let store = stores.get(root)
      if (!store) stores.set(root, (store = new MemoryStore(dir, root)))
      return { root, store }
    }
    const record = async (sessionID: string, agent: string, messages: readonly any[]) => {
      const { root, store } = await storeFor(sessionID)
      let added = 0
      for (const message of messages) if (store.add(message, sessionID, agent, clipOpts)) added++
      return { root, store, added }
    }

    // Before every model request: log anything new, and tell the agent about its memory.
    await ctx.session.hook("context", async (event: any) => {
      const sessionID = String(event.sessionID)
      const agent = String(event.agent)
      const { root, store } = await record(sessionID, agent, event.messages)
      if (mode !== "memory") return
      event.system.push({ type: "text", text: swarm ? `${INSTRUCTIONS}\n\n${SWARM_INSTRUCTIONS}` : INSTRUCTIONS })

      // A subagent's first request: feed it from the shared memory before it starts.
      if (!swarm || root === sessionID || briefed.has(sessionID) || !savant.apiKey) return
      briefed.add(sessionID)
      const task = event.messages
        .filter((m: any) => m.role === "user")
        .map((m: any) => (Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n") : String(m.content ?? "")))
        .join("\n")
      const history = store.transcript(maxChars)
      try {
        const answer = await askSavant(savant, history.text, BRIEFING_QUESTION(agent, task))
        if (answer.text)
          event.system.push({
            type: "text",
            text: `${MARKER}\nBriefing from the shared memory (${history.total} entries, written by Savant):\n\n${answer.text}`,
          })
        events(root, { type: "briefing", session: sessionID, agent, entries: history.total, ms: answer.ms, usage: answer.usage })
      } catch (error) {
        events(root, { type: "briefing-error", session: sessionID, agent, error: String(error) })
      }
    })

    if (mode !== "memory") return

    // When the window fills: Savant writes the hand-over from the full history instead of a lossy summary.
    await ctx.session.hook("compaction", async (event: any) => {
      const sessionID = String(event.sessionID)
      const { root, store } = await record(sessionID, String(event.agent), event.messages)
      if (!savant.apiKey) return // no key: fall back to OpenCode's own compaction
      const history = store.transcript(maxChars)
      try {
        const answer = await askSavant(savant, history.text, HANDOVER_QUESTION(String(event.agent)))
        if (!answer.text) return
        event.result = {
          summary: `${MARKER}\nHand-over written by Savant from the complete task history (${history.total} entries).\n\n${answer.text}`,
          metadata: { savantMemory: { entries: history.total, ms: answer.ms, usage: answer.usage } },
        }
        events(root, { type: "compaction", session: sessionID, entries: history.total, ms: answer.ms, usage: answer.usage })
      } catch (error) {
        events(root, { type: "compaction-error", session: sessionID, error: String(error) })
        // Leaving `result` unset lets OpenCode compact the normal way.
      }
    })

    await ctx.tool.transform((tools) => {
      tools.add({
        name: "memory_recall",
        options: { codemode: false },
        description:
          "Ask your long-term memory a question about this task's full history (everything said and done, including before compaction and by subagents). Returns an answer with [#n] citations.",
        input: Schema.Struct({
          question: Schema.String.annotate({ description: "A specific question, e.g. 'Was a fix for the flaky auth test already tried? What happened?'" }),
        }),
        output: Schema.Struct({ answer: Schema.String }),
        execute: async ({ question }: { question: string }, tool: any) => {
          const { root, store } = await storeFor(String(tool.sessionID))
          if (!savant.apiKey) return { output: { answer: "Memory unavailable: no SUBQ_API_KEY set." }, content: "Memory unavailable." }
          const history = store.transcript(maxChars)
          const answer = await askSavant(savant, history.text, question)
          events(root, {
            type: "recall",
            session: String(tool.sessionID),
            agent: String(tool.agent),
            question,
            entries: history.total,
            ms: answer.ms,
            usage: answer.usage,
          })
          const text = answer.text || "Not in memory."
          return { output: { answer: text }, content: text }
        },
      })
      if (swarm)
        tools.add({
          name: "memory_post",
          options: { codemode: false },
          description:
            "Post a short note to the memory shared by every agent on this task: what you are claiming, a finding, a decision, or a warning. Returns the latest notes from other agents.",
          input: Schema.Struct({
            note: Schema.String.annotate({ description: "One or two sentences, e.g. 'claiming: src/parser/*' or 'tests in api/ need DB_URL set'" }),
          }),
          output: Schema.Struct({ recent: Schema.String }),
          execute: async ({ note }: { note: string }, tool: any) => {
            const sessionID = String(tool.sessionID)
            const { root, store } = await storeFor(sessionID)
            const entry = store.addNote(note.slice(0, 2000), sessionID, String(tool.agent))
            events(root, { type: "note", session: sessionID, agent: String(tool.agent), n: entry.n })
            const recent = store
              .notes(20)
              .filter((e) => e.n !== entry.n)
              .map((e) => `[#${e.n}] ${e.agent} ${e.session.slice(-6)}: ${e.text}`)
              .join("\n")
            const text = `Posted as [#${entry.n}].${recent ? `\nOther notes:\n${recent}` : ""}`
            return { output: { recent }, content: text }
          },
        })
    })
  }
}

/** OpenCode loads this. `Plugin.define` is an identity function, so a plain object is the same thing. */
export default { id: "savant-memory", setup }
