import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import path from "node:path"

/** One recorded step of the task: a user message, an assistant reply, or a tool result. */
export interface Entry {
  n: number
  t: number
  session: string
  agent: string
  role: string
  text: string
}

export interface ClipOptions {
  /** Characters kept from the start of a long tool input or output. */
  head: number
  /** Characters kept from the end of a long tool output. */
  tail: number
}

const MARKER = "[savant-memory handover]"

function clip(text: string, { head, tail }: ClipOptions) {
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

/**
 * An append-only log of everything that happened in one task, shared by a session and its subagents.
 * Nothing is ever removed, so the start of the rendered transcript never changes and Savant's prompt cache keeps hitting.
 */
export class MemoryStore {
  readonly file: string
  private entries: Entry[] = []
  private seen = new Set<string>()

  constructor(dir: string, rootSessionID: string) {
    mkdirSync(dir, { recursive: true })
    this.file = path.join(dir, `${rootSessionID}.jsonl`)
    if (existsSync(this.file)) {
      for (const line of readFileSync(this.file, "utf8").split("\n")) {
        if (!line.trim()) continue
        try {
          const row = JSON.parse(line)
          if (row.kind === "seen") this.seen.add(row.hash)
          else this.entries.push(row as Entry)
        } catch {}
      }
    }
  }

  get size() {
    return this.entries.length
  }

  /** Records a message if it is new. Returns true when something was added. */
  add(message: any, session: string, agent: string, clipOpts: ClipOptions): boolean {
    if (message?.role === "system") return false
    const hash = fingerprint(message)
    if (this.seen.has(hash)) return false
    this.seen.add(hash)
    const text = renderMessage(message, clipOpts)
    const lines = [JSON.stringify({ kind: "seen", hash })]
    if (text) {
      const entry: Entry = {
        n: this.entries.length + 1,
        t: Date.now(),
        session,
        agent,
        role: message.role,
        text,
      }
      this.entries.push(entry)
      lines.push(JSON.stringify(entry))
    }
    appendFileSync(this.file, lines.join("\n") + "\n")
    return Boolean(text)
  }

  /** Adds a note an agent posted for the rest of the swarm (a claim, a finding, a warning). */
  addNote(text: string, session: string, agent: string) {
    const entry: Entry = { n: this.entries.length + 1, t: Date.now(), session, agent, role: "note", text }
    this.entries.push(entry)
    appendFileSync(this.file, JSON.stringify(entry) + "\n")
    return entry
  }

  /** Notes posted so far, newest last. */
  notes(limit = 50): Entry[] {
    return this.entries.filter((e) => e.role === "note").slice(-limit)
  }

  /**
   * The whole history as one transcript. When it would pass `maxChars`, the oldest entries are dropped, which is the
   * only case where the cached prefix changes.
   */
  transcript(maxChars: number): { text: string; first: number; total: number } {
    const blocks = this.entries.map((e) => {
      const who = e.role === "user" ? "USER" : e.role === "assistant" ? "AGENT" : e.role === "note" ? "NOTE" : "TOOL"
      const where = e.agent && e.agent !== "build" ? ` (${e.agent} ${e.session.slice(-6)})` : ""
      return `[#${e.n}] ${who}${where}\n${e.text}\n`
    })
    let start = 0
    let length = blocks.reduce((sum, b) => sum + b.length, 0)
    while (length > maxChars && start < blocks.length - 1) length -= blocks[start++].length
    return { text: blocks.slice(start).join("\n"), first: start + 1, total: blocks.length }
  }
}

export { MARKER }
