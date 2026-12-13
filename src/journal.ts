import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs"
import path from "node:path"

/**
 * An append-only JSON-lines file that several writers may share (subagents in one process, or separate processes).
 *
 * The order of lines in the file is the only source of truth. A writer appends its rows and then reads back
 * everything past the point it had already read, so its own rows and everyone else's reach `ingest` in file order.
 * Every reader therefore numbers the rows the same way, which is what lets "the earlier entry wins" mean something.
 */
export class Journal<Row> {
  private offset = 0
  private rest: Buffer = Buffer.alloc(0)

  constructor(
    readonly file: string,
    private readonly ingest: (row: Row) => void,
  ) {
    const dir = path.dirname(file)
    mkdirSync(dir, { recursive: true })
    protect(dir)
    this.sync()
  }

  /** Feeds `ingest` every complete row added since the last call. Safe to call often: it is one `fstat` when idle. */
  sync(): void {
    if (!existsSync(this.file)) return
    const fd = openSync(this.file, "r")
    try {
      const size = fstatSync(fd).size
      if (size < this.offset) {
        // The file was replaced or cut short under us. Rows already ingested stay; carry on from its new end.
        this.offset = size
        this.rest = Buffer.alloc(0)
        return
      }
      if (size === this.offset) return
      const chunk = Buffer.allocUnsafe(size - this.offset)
      let got = 0
      while (got < chunk.length) {
        const n = readSync(fd, chunk, got, chunk.length - got, this.offset + got)
        if (n <= 0) break
        got += n
      }
      this.offset += got
      const data = this.rest.length ? Buffer.concat([this.rest, chunk.subarray(0, got)]) : chunk.subarray(0, got)
      // Only whole lines are parsed. A writer caught mid-line is finished on the next sync.
      const end = data.lastIndexOf(0x0a)
      if (end < 0) {
        this.rest = Buffer.from(data)
        return
      }
      this.rest = Buffer.from(data.subarray(end + 1))
      for (const line of data.subarray(0, end).toString("utf8").split("\n")) {
        if (!line.trim()) continue
        let row: Row
        try {
          row = JSON.parse(line)
        } catch {
          continue // a damaged line never blocks the rest of the log
        }
        this.ingest(row)
      }
    } finally {
      closeSync(fd)
    }
  }

  /** Appends rows as one write, then ingests them (and anything written in between) in file order. */
  append(rows: readonly Row[]): void {
    if (rows.length === 0) return
    appendFileSync(this.file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
    this.sync()
  }
}

/**
 * The log holds the full task history, so it must never be committed by accident. A `.gitignore` that ignores
 * everything is written into the folder the first time it is used; an existing one is left alone.
 */
export function protect(dir: string): void {
  const ignore = path.join(dir, ".gitignore")
  if (existsSync(ignore)) return
  try {
    writeFileSync(ignore, "# Written by opencode-savant-memory: task history stays out of git.\n*\n", { flag: "wx" })
  } catch {
    // Another writer created it first, or the folder is read-only; neither is worth failing over.
  }
}

/** A short unique id, used to find a row again after it has been read back from the file. */
export function rowId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}
