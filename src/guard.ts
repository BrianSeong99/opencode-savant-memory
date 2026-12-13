import path from "node:path"
import { Journal } from "./journal.js"

/**
 * Stops one agent from writing a file on top of another agent's newer work.
 *
 * There are no locks. Every read, write announcement and finished write is one line in an ordered journal. A write
 * goes ahead when nobody else has touched the file since this agent last read or wrote it; otherwise it is refused
 * once with the reason, the agent reads the file again, and the retry goes ahead. Nothing is ever held, so nothing
 * can be forgotten and left locked.
 */
type Op = "read" | "intent" | "wrote"
interface Row {
  t: number
  session: string
  agent: string
  file: string
  op: Op
}

interface FileState {
  /** Per session: position of its last read or finished write of this file. */
  synced: Map<string, number>
  /** Per session: position of its last announcement or finished write of this file. */
  touched: Map<string, { at: number; agent: string; op: Op; t: number }>
}

export type Verdict =
  | { ok: true; override?: boolean }
  | { ok: false; file: string; by: { session: string; agent: string; op: Op; t: number }; attempt: number }

export class FileGuard {
  private readonly journal: Journal<Row>
  private files = new Map<string, FileState>()
  private position = 0
  private sessions = new Set<string>()
  private refusals = new Map<string, number>()

  constructor(
    dir: string,
    root: string,
    /** After this many refusals of the same write, it is let through so an agent can never be stuck. */
    private readonly maxRefusals = 2,
  ) {
    this.journal = new Journal<Row>(path.join(dir, `${root}.files.jsonl`), (row) => {
      if (!row || typeof row.file !== "string" || typeof row.session !== "string") return
      const at = ++this.position
      this.sessions.add(row.session)
      let state = this.files.get(row.file)
      if (!state) this.files.set(row.file, (state = { synced: new Map(), touched: new Map() }))
      if (row.op === "read" || row.op === "wrote") state.synced.set(row.session, at)
      if (row.op === "intent" || row.op === "wrote") state.touched.set(row.session, { at, agent: row.agent, op: row.op, t: row.t })
    })
  }

  private write(op: Op, session: string, agent: string, file: string) {
    this.journal.append([{ t: Date.now(), session, agent, file, op }])
  }

  /** The agent has just read the file, so it has seen everything written to it up to now. */
  read(session: string, agent: string, file: string) {
    this.write("read", session, agent, file)
  }

  /**
   * May this agent write the file now? When it may, the write is announced in the same step, so two agents deciding
   * at the same moment are ordered by whose line lands in the journal first: the earlier one proceeds.
   */
  check(session: string, agent: string, file: string): Verdict {
    this.journal.sync()
    const state = this.files.get(file)
    const mine = state?.synced.get(session) ?? 0
    let newest: { session: string; at: number; agent: string; op: Op; t: number } | undefined
    for (const [other, touch] of state?.touched ?? []) {
      if (other === session || touch.at <= mine) continue
      if (!newest || touch.at > newest.at) newest = { session: other, ...touch }
    }
    if (newest) {
      const key = `${session}\n${file}\n${newest.at}`
      const attempt = (this.refusals.get(key) ?? 0) + 1
      if (attempt <= this.maxRefusals) {
        this.refusals.set(key, attempt)
        return { ok: false, file, by: { session: newest.session, agent: newest.agent, op: newest.op, t: newest.t }, attempt }
      }
      this.write("intent", session, agent, file)
      return { ok: true, override: true }
    }
    this.write("intent", session, agent, file)
    return { ok: true }
  }

  /** The agent's write has landed. */
  wrote(session: string, agent: string, file: string) {
    this.write("wrote", session, agent, file)
  }
}

/** Files a tool call will write, taken from the tool's input. Unknown tools write nothing as far as the guard knows. */
export function writeTargets(tool: string, input: unknown): string[] {
  const value = (input ?? {}) as Record<string, unknown>
  if (tool === "edit" || tool === "write") return typeof value.path === "string" && value.path ? [value.path] : []
  if (tool === "patch" && typeof value.patchText === "string") {
    const files = new Set<string>()
    for (const match of value.patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) files.add(match[1].trim())
    for (const match of value.patchText.matchAll(/^\*\*\* Move to: (.+)$/gm)) files.add(match[1].trim())
    return [...files]
  }
  return []
}

/** The file a read call looked at, if it is one. */
export function readTarget(tool: string, input: unknown): string | undefined {
  const value = (input ?? {}) as Record<string, unknown>
  return tool === "read" && typeof value.path === "string" && value.path ? value.path : undefined
}

/** One canonical spelling per file, so `./src/a.ts`, `src/a.ts` and the absolute path are the same key. */
export function fileKey(base: string, file: string): string {
  const absolute = path.resolve(base, file)
  const relative = path.relative(base, absolute)
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : absolute
}

/** A short look at what is being written, so other agents see the decision and not just the file name. */
export function writePreview(tool: string, input: unknown, max = 500): string {
  const value = (input ?? {}) as Record<string, unknown>
  const cut = (text: unknown) => {
    const s = typeof text === "string" ? text : ""
    return s.length > max ? `${s.slice(0, max)}…` : s
  }
  if (tool === "edit") return `replacing:\n${cut(value.oldString)}\nwith:\n${cut(value.newString)}`
  if (tool === "write") return `new content begins:\n${cut(value.content)}`
  if (tool === "patch") return `patch begins:\n${cut(value.patchText)}`
  return ""
}
