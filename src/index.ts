import { appendFileSync, mkdirSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import { gather } from "./documents.js"
import { Feed, FEED_TAG } from "./feed.js"
import { FileGuard, fileKey, readTarget, writePreview, writeTargets, type Verdict } from "./guard.js"
import { budgets, resolveOptions } from "./options.js"
import { Pacer, estimateTokens, isSavantModel } from "./pace.js"
import {
  BRIEFING_HEADER,
  BRIEFING_QUESTION,
  CATCHUP_HEADER,
  FEED_HEADER,
  GUARD_INSTRUCTIONS,
  HANDOVER_QUESTION,
  IDENTITY_FOOTER,
  MEMORY_INSTRUCTIONS,
  NOTES_INSTRUCTIONS,
  SHARED_INSTRUCTIONS,
} from "./prompts.js"
import { makeRedactor } from "./redact.js"
import { askSavant, askSavantWithDocuments } from "./savant.js"
import { MARKER, MemoryStore, type Entry } from "./store.js"

/**
 * Savant memory for OpenCode.
 *
 * mode "memory" (default): record everything, replace compaction with a Savant hand-over written from the full
 * history, and give every agent and subagent a `memory_recall` tool.
 * mode "record": only record the log (the baseline arm of a benchmark; OpenCode compacts as usual).
 * mode "off": do nothing.
 *
 * swarm "briefing" (default): a subagent starts with a briefing from the shared memory; agents can post notes.
 * swarm "shared": every agent is also shown what the others did since its last step, and writes are announced.
 * In both, a write to a file another agent changed since this agent last read it is refused once (the guard).
 *
 * In every mode but "off", requests to SubQ from all agents of a task are paced under one tokens-per-minute allowance.
 *
 * Nothing here may break a session: every hook catches its own errors and logs them to the events file. The one
 * deliberate exception is the guard, which fails a single tool call with a message the agent can act on.
 */
export async function setup(ctx: any, parts: { pacer?: Pacer } = {}) {
  const options = resolveOptions(ctx.options, process.env, ctx.location.directory)
  if (options.mode === "off") return

  const { dir, savant } = options
  const memory = options.mode === "memory"
  const sharing = memory && options.swarm !== "off"
  const shared = memory && options.swarm === "shared"
  const redact = makeRedactor({ enabled: options.redact, patterns: options.redactPatterns })

  const stores = new Map<string, MemoryStore>()
  const feeds = new Map<string, Feed>()
  const guards = new Map<string, FileGuard>()
  const roots = new Map<string, string>()
  const directories = new Map<string, string>()
  const members = new Map<string, Set<string>>()
  const windows = new Map<string, number | undefined>()
  // One allowance for the whole process: SubQ counts tokens per API key, whichever agent sends them.
  const pacer = parts.pacer ?? new Pacer(options.tpm)

  const events = (root: string | undefined, row: Record<string, unknown>) => {
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(path.join(dir, `${root ?? "_plugin"}.events.jsonl`), JSON.stringify({ t: Date.now(), mode: options.mode, ...row }) + "\n")
    } catch {
      // Metrics are optional. A full disk or a read-only folder must not stop the agent.
    }
  }
  const failed = (root: string | undefined, where: string, error: unknown) =>
    events(root, { type: "error", where, error: redact(String((error as any)?.stack ?? error)).slice(0, 2000) })
  if (options.warnings.length) events(undefined, { type: "config-warning", warnings: options.warnings })

  /** Subagents share their top-level session's memory. */
  const rootOf = async (sessionID: string): Promise<string> => {
    const known = roots.get(sessionID)
    if (known) return known
    let current = sessionID
    for (let i = 0; i < 10; i++) {
      const info: any = await ctx.session.get({ sessionID: current as any }).catch(() => undefined)
      if (i === 0 && typeof info?.location?.directory === "string") directories.set(sessionID, info.location.directory)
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
    if (!store) {
      stores.set(root, (store = new MemoryStore(dir, root, redact)))
      members.set(root, store.sessions())
    }
    members.get(root)!.add(sessionID)
    return { root, store }
  }
  const feedFor = (root: string) => {
    let feed = feeds.get(root)
    if (!feed) feeds.set(root, (feed = new Feed(dir, root)))
    return feed
  }
  const guardFor = (root: string) => {
    let guard = guards.get(root)
    if (!guard) guards.set(root, (guard = new FileGuard(dir, root)))
    return guard
  }
  /**
   * One key per real file. A path is resolved against the session's own folder first, so two agents working in
   * different folders (separate worktrees) never look like they are writing the same file.
   */
  const keyOf = (sessionID: string, file: string) =>
    fileKey(ctx.location.directory, path.resolve(directories.get(sessionID) ?? ctx.location.directory, file))
  /** More than one agent has worked on this task, so there is someone to coordinate with. */
  const crowded = (root: string) => (members.get(root)?.size ?? 0) > 1

  const record = async (sessionID: string, agent: string, messages: readonly any[]) => {
    const { root, store } = await storeFor(sessionID)
    store.sync()
    let added = 0
    for (const message of messages) if (store.add(message, sessionID, agent, options.clip)) added++
    return { root, store, added }
  }

  /** How many tokens the agent's own model can read at once, when OpenCode can tell us. */
  const windowOf = async (model: any): Promise<number | undefined> => {
    const id = model?.id ?? model?.modelID
    if (!id) return undefined
    const key = `${model?.providerID ?? ""}/${id}`
    if (windows.has(key)) return windows.get(key)
    let found: unknown
    try {
      const listed: any = await ctx.model?.list?.()
      const all: any[] = Array.isArray(listed) ? listed : Array.isArray(listed?.data) ? listed.data : []
      found = all.find((m) => m?.id === id && (!model?.providerID || m?.providerID === model.providerID))?.limit?.context
    } catch {}
    const value = typeof found === "number" && found > 0 ? found : undefined
    windows.set(key, value)
    return value
  }

  /** Holds a request to SubQ until the minute has room for it. */
  const pace = async (root: string | undefined, event: any) => {
    if (!(pacer.limit > 0) || !isSavantModel(event?.model)) return
    try {
      const tokens = estimateTokens(event.system, event.messages, event.tools)
      const waitedMs = await pacer.take(tokens)
      events(root, { type: "request", session: String(event.sessionID), agent: String(event.agent), tokens, waitedMs })
    } catch (error) {
      failed(root, "pace", error)
    }
  }
  /** The plugin's own questions to Savant spend the same allowance. */
  const ask: typeof askSavant = async (opts, history, question) => {
    await pacer.take(estimateTokens(history, question)).catch(() => 0)
    return askSavant(opts, history, question)
  }

  const askWithDocuments: typeof askSavantWithDocuments = async (opts, documents, history, question) => {
    await pacer.take(estimateTokens(documents, history, question)).catch(() => 0)
    return askSavantWithDocuments(opts, documents, history, question)
  }

  const instructions = [
    MEMORY_INSTRUCTIONS(MARKER),
    ...(options.swarm === "briefing" ? [NOTES_INSTRUCTIONS] : []),
    ...(options.swarm === "shared" ? [SHARED_INSTRUCTIONS(FEED_TAG)] : []),
    ...(sharing && options.guard ? [GUARD_INSTRUCTIONS] : []),
  ].join("\n\n")

  const userText = (messages: readonly any[]) =>
    messages
      .filter((m: any) => m.role === "user")
      .map((m: any) => (Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n") : String(m.content ?? "")))
      .join("\n")
  const omittedNote = (omitted: number) => (omitted > 0 ? `\n(${omitted} older entries are left out to fit. Ask \`memory_recall\` about them.)` : "")

  /** A subagent's first request: give it the task so far, as raw history or as Savant's briefing. */
  const welcome = async (sessionID: string, agent: string, root: string, store: MemoryStore, feed: Feed, event: any) => {
    const upTo = store.size
    const others = store.since(0).filter((e) => e.session !== sessionID)
    const budget = budgets(options, shared ? await windowOf(event.model) : undefined)
    const how = shared ? budget.catchup : "briefing"
    events(root, { type: "agent", session: sessionID, agent, swarm: options.swarm, catchup: how, feed: shared ? budget.feed : undefined, window: windows.get(`${event.model?.providerID ?? ""}/${event.model?.id ?? event.model?.modelID}`) })
    if (others.length === 0 || how === "none") return feed.start(sessionID, upTo)

    const footer = IDENTITY_FOOTER(agent, sessionID.slice(-6))
    const raw = (maxChars: number) => {
      const visible = budget.feed === "actions" ? others.filter((e) => e.role !== "tool") : others
      const { text, omitted } = store.render(visible, { maxChars, labelMain: true })
      feed.deliver(sessionID, "", upTo, "catchup", `${CATCHUP_HEADER(FEED_TAG)}${omittedNote(omitted)}\n\n${text}\n${footer}`)
      events(root, { type: "catchup", session: sessionID, agent, entries: visible.length - omitted, omitted, chars: text.length })
    }
    if (how === "full") return raw(budget.catchupMaxChars)

    if (savant.apiKey) {
      const history = store.transcript(options.maxHistoryChars)
      try {
        const answer = await ask({ ...savant, timeoutMs: options.briefingTimeoutMs }, history.text, BRIEFING_QUESTION(agent, userText(event.messages)))
        events(root, { type: "briefing", session: sessionID, agent, entries: history.total, ms: answer.ms, usage: answer.usage })
        if (answer.text) return feed.deliver(sessionID, "", upTo, "briefing", `${BRIEFING_HEADER(FEED_TAG)} (${history.total} entries)\n\n${answer.text}\n\n${footer}`)
      } catch (error) {
        events(root, { type: "briefing-error", session: sessionID, agent, error: String(error).slice(0, 500) })
      }
    }
    // No key, or Savant did not answer. In shared mode a bounded slice of the raw log is better than starting blind.
    if (shared) return raw(budget.feedMaxChars)
    feed.start(sessionID, upTo)
  }

  // Before every model request: log anything new, tell the agent about its memory, and show it the shared log.
  await ctx.session.hook("context", async (event: any) => {
    let root: string | undefined
    try {
      const sessionID = String(event.sessionID)
      const agent = String(event.agent)
      const recorded = await record(sessionID, agent, event.messages)
      root = recorded.root
      const store = recorded.store
      if (!memory) return
      event.system.push({ type: "text", text: instructions })
      if (!sharing) return

      const feed = feedFor(root)
      if (root !== sessionID && !feed.has(sessionID)) {
        await welcome(sessionID, agent, root, store, feed, event)
      } else if (shared) {
        const budget = budgets(options, await windowOf(event.model))
        const fresh = store.since(feed.cursor(sessionID)).filter((e) => e.session !== sessionID && (budget.feed === "all" || e.role !== "tool"))
        if (fresh.length > 0) {
          const { text, omitted } = store.render(fresh, { maxChars: budget.feedMaxChars, labelMain: true })
          feed.deliver(sessionID, Feed.anchorAfter(event.messages), store.size, "feed", `${FEED_HEADER(FEED_TAG)}${omittedNote(omitted)}\n\n${text}`)
          events(root, { type: "feed", session: sessionID, agent, entries: fresh.length - omitted, omitted, chars: text.length })
        }
      }
      // Every block this agent was ever shown goes back in the same place, so the request only grows at its end.
      const next = feed.apply(sessionID, event.messages)
      if (next.length !== event.messages.length) event.messages.splice(0, event.messages.length, ...next)
    } catch (error) {
      failed(root, "context", error)
    } finally {
      // Last, with the request in its final shape. This also runs in "record" mode and after an error above.
      await pace(root, event)
    }
  })

  if (!memory) return

  // When the window fills: Savant writes the hand-over from the full history instead of a lossy summary.
  await ctx.session.hook("compaction", async (event: any) => {
    let root: string | undefined
    try {
      const sessionID = String(event.sessionID)
      const recorded = await record(sessionID, String(event.agent), event.messages)
      root = recorded.root
      // The old messages are about to go, and the hand-over is written from the whole log, other agents included.
      if (sharing) feedFor(root).retire(sessionID)
      if (!savant.apiKey) return // no key: fall back to OpenCode's own compaction
      const history = recorded.store.transcript(options.maxHistoryChars)
      try {
        const answer = await ask({ ...savant, maxOutputTokens: Math.max(savant.maxOutputTokens, 32_000) }, history.text, HANDOVER_QUESTION(String(event.agent)))
        if (!answer.text) return
        event.result = {
          summary: `${MARKER}\nHand-over written by Savant from the complete task history (${history.total} entries).\n\n${answer.text}`,
          metadata: { savantMemory: { entries: history.total, ms: answer.ms, usage: answer.usage } },
        }
        events(root, { type: "compaction", session: sessionID, entries: history.total, ms: answer.ms, usage: answer.usage })
      } catch (error) {
        events(root, { type: "compaction-error", session: sessionID, error: String(error).slice(0, 500) })
        // Leaving `result` unset lets OpenCode compact the normal way.
      }
    } catch (error) {
      failed(root, "compaction", error)
    }
  })

  const refusal = (verdict: Extract<Verdict, { ok: false }>) => {
    const who = `${verdict.by.agent || "another agent"} (${verdict.by.session.slice(-6)})`
    const what = verdict.by.op === "wrote" ? "changed" : "started writing"
    return `Write refused: ${who} ${what} ${verdict.file} after you last read it. Read ${verdict.file} again, fit your change to what is there now, then retry. Nothing was written.`
  }

  // Around file tools: announce a write before it happens, and refuse one that would land on newer work.
  if ((options.guard || options.announce) && typeof ctx.tool?.hook === "function") {
    await ctx.tool.hook("execute.before", async (event: any) => {
      const tool = String(event.tool)
      const targets = writeTargets(tool, event.input)
      if (targets.length === 0) return
      let root: string | undefined
      let refused: string | undefined
      try {
        const sessionID = String(event.sessionID)
        const agent = String(event.agent)
        const located = await storeFor(sessionID)
        root = located.root
        if (!crowded(root)) return // one agent: nobody to collide with
        const files = targets.map((file) => keyOf(sessionID, file))
        if (options.guard) {
          const guard = guardFor(root)
          for (const file of files) {
            const verdict = guard.check(sessionID, agent, file)
            if (!verdict.ok) {
              refused = refusal(verdict)
              events(root, { type: "guard-refused", session: sessionID, agent, tool, file, by: verdict.by.session, attempt: verdict.attempt })
              break
            }
            if (verdict.override) events(root, { type: "guard-override", session: sessionID, agent, tool, file })
          }
        }
        if (!refused && options.announce) {
          const preview = writePreview(tool, event.input)
          for (const file of files) located.store.addEntry("intent", preview ? `${file}\n${preview}` : file, sessionID, agent, file)
        }
      } catch (error) {
        failed(root, "execute.before", error)
      }
      if (refused) throw new Error(refused)
    })

    await ctx.tool.hook("execute.after", async (event: any) => {
      if (!options.guard || event.status !== "completed") return
      const tool = String(event.tool)
      const read = readTarget(tool, event.input)
      const written = read ? [] : writeTargets(tool, event.input)
      if (!read && written.length === 0) return
      let root: string | undefined
      try {
        const sessionID = String(event.sessionID)
        const agent = String(event.agent)
        root = (await storeFor(sessionID)).root
        if (!crowded(root)) return
        const guard = guardFor(root)
        if (read) guard.read(sessionID, agent, keyOf(sessionID, read))
        for (const file of written) guard.wrote(sessionID, agent, keyOf(sessionID, file))
      } catch (error) {
        failed(root, "execute.after", error)
      }
    })
  }

  await ctx.tool.transform((tools: any) => {
    tools.add({
      name: "memory_recall",
      options: { codemode: false },
      description:
        "Ask your long-term memory a question about this task's full history (everything said and done, including before compaction and by subagents). Returns an answer with [#n] citations. With `files`, the memory also reads those files in full, all at once, and answers from them: use it for a question that needs many documents in view together.",
      input: Schema.Struct({
        question: Schema.String.annotate({ description: "A specific question, e.g. 'Was a fix for the flaky auth test already tried? What happened?'" }),
        files: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
          description: "Optional. Files or folders of this project to read in full alongside the history, e.g. ['corpus'] to check a claim against every document at once. Around 3M tokens fit.",
        }),
      }),
      output: Schema.Struct({ answer: Schema.String }),
      execute: async ({ question, files }: { question: string; files?: readonly string[] }, tool: any) => {
        const reply = (text: string) => ({ output: { answer: text }, content: text })
        let root: string | undefined
        try {
          const located = await storeFor(String(tool.sessionID))
          root = located.root
          if (!savant.apiKey) return reply("Memory is unavailable: no SUBQ_API_KEY is set. Carry on without it.")
          located.store.sync()
          if (files?.length) {
            // The files are what was asked for, so they get the room; the history keeps at most a quarter of it.
            const history = located.store.transcript(Math.min(options.maxHistoryChars, Math.floor(options.maxRecallChars / 4)))
            const base = directories.get(String(tool.sessionID)) ?? ctx.location.directory
            const docs = gather(ctx.location.directory, base, [...files], options.maxRecallChars - history.text.length, redact)
            if (docs.files.length === 0) return reply(`None of those files could be read: ${docs.left.slice(0, 8).join(", ") || "nothing matched"}.`)
            const answer = await askWithDocuments({ ...savant, timeoutMs: Math.max(savant.timeoutMs, 900_000) }, docs.text, history.text, question)
            events(root, { type: "recall", session: String(tool.sessionID), agent: String(tool.agent), question: redact(question), entries: history.total, files: docs.files.length, fileChars: docs.chars, left: docs.left.length, ms: answer.ms, usage: answer.usage })
            const unread = docs.left.length ? `\n\n(${docs.left.length} not read: ${docs.left.slice(0, 8).join(", ")}${docs.left.length > 8 ? ", ..." : ""})` : ""
            return reply((answer.text || "Not in memory.") + unread)
          }
          const history = located.store.transcript(options.maxHistoryChars)
          const answer = await ask(savant, history.text, question)
          events(root, { type: "recall", session: String(tool.sessionID), agent: String(tool.agent), question: redact(question), entries: history.total, ms: answer.ms, usage: answer.usage })
          return reply(answer.text || "Not in memory.")
        } catch (error) {
          events(root, { type: "recall-error", session: String(tool.sessionID), error: String(error).slice(0, 500) })
          return reply("Memory is unavailable right now (the request to Savant failed). Carry on without it and try again later if it matters.")
        }
      },
    })
    if (sharing)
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
          store.sync()
          const entry: Entry = store.addNote(String(note).slice(0, 2000), sessionID, String(tool.agent))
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

/** OpenCode loads this. `Plugin.define` is an identity function, so a plain object is the same thing. */
export default { id: "savant-memory", setup }
