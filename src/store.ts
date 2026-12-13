import { createHash } from "node:crypto"
import path from "node:path"
import { Journal, rowId } from "./journal.js"
import type { Redactor } from "./redact.js"

/** One recorded step of the task: a user message, an agent reply, a tool result, a note, or a write announcement. */
export interface Entry {
  /** Position in the log, starting at 1. Assigned from the order of lines in the file, never stored. */
  n: number
  t: number
  session: string
  agent: string
  /** "user" | "assistant" | "tool" | "note" | "intent" */
  role: string
  text: string
  /** For a write announcement: the file being written, relative to the project folder. */
  file?: string
  id?: string
}

type Row = { kind: "seen"; hash: string } | (Omit<Entry, "n"> & { kind?: undefined; n?: number })

export interface ClipOptions {
  /** Characters kept from the start of a long tool input or output. */
  head: number
  /** Characters kept from the end of a long tool output. */
  tail: number
}

const MARKER = "[savant-memory handover]"

export function clip(text: string, { head, tail }: ClipOptions) {
  if (text.length <= head + tail + 200) return text
  // `slice(-0)` would return the whole string, so an empty tail must be explicit.
  const end = tail > 0 ? text.slice(-tail) : ""
  return `${text.slice(0, head)}\n…[${text.length - head - tail} chars omitted]…\n${end}`
}

function asText(value: unknown): string {
  if (value == null) return ""
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** Turns one model message into plain text for the log. Returns "" for messages worth skipping. */
export function renderMessage(message: any, clipOpts: ClipOptions): string {
  const parts: any[] = Array.isArray(message?.content)
    ? message.content
    : typeof message?.content === "string"
      ? [{ type: "text", text: message.content }]
      : []
  const out: string[] = []
  for (const part of parts) {
    switch (part?.type) {
      case "text":
        if (typeof part.text === "string" && part.text.trim()) out.push(part.text.trim())
        break
      case "tool-call":
        out.push(`→ call ${part.name}(${clip(asText(part.input), { head: clipOpts.head, tail: 0 })})`)
        break
      case "tool-result": {
        const result = part.result?.value ?? part.result
        out.push(`← ${part.name}: ${clip(asText(result), clipOpts)}`)
        break
      }
      case "media":
        out.push(`[media attachment]`)
        break
      default:
        break // reasoning, effort and compaction parts are left out
    }
  }
  const text = out.join("\n")
  if (text.includes(MARKER)) return "" // our own hand-over notes are never fed back in
  return text
}

/** Stable identity for a message, so the same message seen across many requests is logged once. */
export function fingerprint(message: any): string {
  const strip = (value: any): any => {
    if (Array.isArray(value)) return value.map(strip)
    if (value && typeof value === "object") {
      const copy: any = {}
      for (const [k, v] of Object.entries(value)) {
        if (k === "native" || k === "providerMetadata" || k === "cache" || k === "metadata") continue
        copy[k] = strip(v)
      }
      return copy
    }
    return value
  }
  return createHash("sha1").update(`${message?.role}:${JSON.stringify(strip(message?.content))}`).digest("hex")
}

export interface RenderOptions {
  /** Drop the oldest entries until the text fits. */
  maxChars?: number
  /** Label the top-level session's entries "(main)" instead of leaving them unlabelled. */
  labelMain?: boolean
}

/**
 * An append-only log of everything that happened in one task, shared by a session and its subagents.
 * Nothing is ever removed, so the start of the rendered transcript never changes and Savant's prompt cache keeps hitting.
 */
export class MemoryStore {
  readonly file: string
  private readonly journal: Journal<Row>
  private entries: Entry[] = []
  private seen = new Set<string>()
  private byId = new Map<string, Entry>()

  constructor(
    dir: string,
    readonly root: string,
    private readonly redact: Redactor = (text) => text,
  ) {
    this.file = path.join(dir, `${root}.jsonl`)
    this.journal = new Journal<Row>(this.file, (row) => {
      if (row.kind === "seen") {
        this.seen.add(row.hash)
        return
      }
      if (typeof row.text !== "string" || typeof row.role !== "string") return
      const entry: Entry = { ...row, n: this.entries.length + 1 }
      this.entries.push(entry)
      if (entry.id) this.byId.set(entry.id, entry)
    })
  }

  /** Picks up entries written by other processes sharing this log. */
  sync() {
    this.journal.sync()
  }

  get size() {
    return this.entries.length
  }

  /** Records a message if it is new. Returns true when something was added. */
  add(message: any, session: string, agent: string, clipOpts: ClipOptions): boolean {
    if (message?.role === "system") return false
    const hash = fingerprint(message)
    if (this.seen.has(hash)) return false
    const text = this.redact(renderMessage(message, clipOpts))
    const rows: Row[] = [{ kind: "seen", hash }]
    if (text) rows.push({ id: rowId(), t: Date.now(), session, agent, role: String(message.role), text })
    this.journal.append(rows)
    return Boolean(text)
  }

  /** Adds an entry that is not a model message: a note an agent posted, or a write announcement. */
  addEntry(role: "note" | "intent", text: string, session: string, agent: string, file?: string): Entry {
    const id = rowId()
    const row: Row = { id, t: Date.now(), session, agent, role, text: this.redact(text), ...(file ? { file } : {}) }
    this.journal.append([row])
    return this.byId.get(id) ?? { ...row, n: this.entries.length }
  }

  addNote(text: string, session: string, agent: string) {
    return this.addEntry("note", text, session, agent)
  }

  /** Notes posted so far, newest last. */
  notes(limit = 50): Entry[] {
    return this.entries.filter((e) => e.role === "note").slice(-limit)
  }

  /** Entries after position `n`, oldest first. */
  since(n: number): Entry[] {
    return n <= 0 ? this.entries.slice() : this.entries.slice(n)
  }

  /** Sessions that have written to this log. */
  sessions(): Set<string> {
    return new Set(this.entries.map((e) => e.session))
  }

  private block(e: Entry, labelMain: boolean): string {
    const isMain = e.session === this.root
    // What a subagent receives in the "user" role is its task from another agent, not the human. Labelling it as the
    // user's words made other agents who read the log take that task for their own.
    const who =
      e.role === "user"
        ? isMain
          ? "USER"
          : "INSTRUCTIONS TO"
        : e.role === "assistant"
          ? "AGENT"
          : e.role === "note"
            ? "NOTE"
            : e.role === "intent"
              ? "WRITING"
              : "TOOL"
    const where = isMain
      ? labelMain
        ? " (main agent)"
        : e.agent && e.agent !== "build"
          ? ` (${e.agent} ${e.session.slice(-6)})`
          : ""
      : ` (${e.agent || "agent"} ${e.session.slice(-6)})`
    return `[#${e.n}] ${who}${where}\n${e.text}\n`
  }

  /** Renders entries as numbered blocks. With `maxChars`, the oldest are dropped first and `omitted` says how many. */
  render(entries: readonly Entry[], options: RenderOptions = {}): { text: string; omitted: number } {
    const blocks = entries.map((e) => this.block(e, options.labelMain ?? false))
    let start = 0
    if (options.maxChars !== undefined) {
      let length = blocks.reduce((sum, b) => sum + b.length + 1, 0)
      while (length > options.maxChars && start < blocks.length - 1) length -= blocks[start++].length + 1
    }
    return { text: blocks.slice(start).join("\n"), omitted: start }
  }

  /**
   * The whole history as one transcript. When it would pass `maxChars`, the oldest entries are dropped, which is the
   * only case where the cached prefix changes.
   */
  transcript(maxChars: number): { text: string; first: number; total: number } {
    const { text, omitted } = this.render(this.entries, { maxChars })
    return { text, first: omitted + 1, total: this.entries.length }
  }
}

export { MARKER }
