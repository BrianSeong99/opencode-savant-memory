import { appendFileSync } from "node:fs"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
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

export default Plugin.define({
  id: "savant-memory",
  setup: async (ctx) => {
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
      await record(String(event.sessionID), String(event.agent), event.messages)
      if (mode === "memory") event.system.push({ type: "text", text: INSTRUCTIONS })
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
    })
  },
})
