import { describe, expect, test } from "bun:test"
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Journal, protect } from "../src/journal"
import { MemoryStore } from "../src/store"

const tmp = () => mkdtempSync(path.join(tmpdir(), "savant-journal-"))
const msg = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
const clip = { head: 2000, tail: 800 }

describe("journal", () => {
  test("two writers on one file see every row in the same order", () => {
    const file = path.join(tmp(), "log.jsonl")
    const a: any[] = []
    const b: any[] = []
    const ja = new Journal<any>(file, (row) => a.push(row.v))
    const jb = new Journal<any>(file, (row) => b.push(row.v))
    ja.append([{ v: "a1" }])
    jb.append([{ v: "b1" }, { v: "b2" }])
    ja.append([{ v: "a2" }])
    jb.sync()
    expect(a).toEqual(["a1", "b1", "b2", "a2"])
    expect(b).toEqual(a)
  })

  test("a row is ingested once, however often sync runs", () => {
    const file = path.join(tmp(), "log.jsonl")
    const seen: any[] = []
    const journal = new Journal<any>(file, (row) => seen.push(row.v))
    journal.append([{ v: 1 }])
    journal.sync()
    journal.sync()
    expect(seen).toEqual([1])
  })

  test("a line another writer has only half written is read once it is complete", () => {
    const file = path.join(tmp(), "log.jsonl")
    const seen: any[] = []
    const journal = new Journal<any>(file, (row) => seen.push(row.v))
    appendFileSync(file, '{"v":"whole"}\n{"v":"ha')
    journal.sync()
    expect(seen).toEqual(["whole"])
    appendFileSync(file, 'lf"}\n')
    journal.sync()
    expect(seen).toEqual(["whole", "half"])
  })

  test("a multi-byte character split across two reads is not garbled", () => {
    const file = path.join(tmp(), "log.jsonl")
    const seen: any[] = []
    const journal = new Journal<any>(file, (row) => seen.push(row.v))
    const bytes = Buffer.from('{"v":"naïve 日本"}\n', "utf8")
    appendFileSync(file, bytes.subarray(0, 10))
    journal.sync()
    appendFileSync(file, bytes.subarray(10))
    journal.sync()
    expect(seen).toEqual(["naïve 日本"])
  })

  test("a damaged line is skipped and the rest still loads", () => {
    const file = path.join(tmp(), "log.jsonl")
    writeFileSync(file, '{"v":1}\nnot json at all\n{"v":3}\n')
    const seen: any[] = []
    new Journal<any>(file, (row) => seen.push(row.v))
    expect(seen).toEqual([1, 3])
  })

  test("a file cut short under the reader does not crash or replay", () => {
    const file = path.join(tmp(), "log.jsonl")
    const seen: any[] = []
    const journal = new Journal<any>(file, (row) => seen.push(row.v))
    journal.append([{ v: 1 }, { v: 2 }])
    writeFileSync(file, "")
    journal.sync()
    journal.append([{ v: 3 }])
    expect(seen).toEqual([1, 2, 3])
  })

  test("the log folder is git-ignored on first use, and an existing .gitignore is left alone", () => {
    const dir = path.join(tmp(), "mem")
    new Journal<any>(path.join(dir, "log.jsonl"), () => {})
    expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toContain("\n*\n")
    const other = path.join(tmp(), "mem2")
    mkdirSync(other, { recursive: true })
    writeFileSync(path.join(other, ".gitignore"), "keep-me\n")
    protect(other)
    expect(readFileSync(path.join(other, ".gitignore"), "utf8")).toBe("keep-me\n")
    expect(existsSync(path.join(other, ".gitignore"))).toBe(true)
  })
})

describe("store on a shared file", () => {
  test("two stores (two processes) number entries the same way", () => {
    const dir = tmp()
    const a = new MemoryStore(dir, "root")
    const b = new MemoryStore(dir, "root")
    a.add(msg("from a"), "s1", "build", clip)
    b.sync()
    b.add(msg("from b"), "s2", "general", clip)
    const note = a.addNote("a note", "s1", "build")
    b.sync()
    expect(note.n).toBe(3)
    expect(a.since(0).map((e) => [e.n, e.text])).toEqual([[1, "from a"], [2, "from b"], [3, "a note"]])
    expect(b.since(0).map((e) => [e.n, e.text])).toEqual(a.since(0).map((e) => [e.n, e.text]))
  })

  test("a message another process already logged is not logged twice", () => {
    const dir = tmp()
    const a = new MemoryStore(dir, "root")
    const b = new MemoryStore(dir, "root")
    expect(a.add(msg("once"), "s1", "build", clip)).toBe(true)
    b.sync()
    expect(b.add(msg("once"), "s1", "build", clip)).toBe(false)
    expect(b.size).toBe(1)
  })

  test("a log written by version 0.2 (stored numbers, no ids) still loads in order", () => {
    const dir = tmp()
    writeFileSync(
      path.join(dir, "root.jsonl"),
      ['{"kind":"seen","hash":"h1"}', '{"n":1,"t":1,"session":"s","agent":"build","role":"user","text":"old one"}', '{"n":2,"t":2,"session":"s","agent":"build","role":"note","text":"old note"}'].join("\n") + "\n",
    )
    const store = new MemoryStore(dir, "root")
    expect(store.size).toBe(2)
    expect(store.notes().map((e) => e.text)).toEqual(["old note"])
    expect(store.addNote("new", "s", "build").n).toBe(3)
  })

  test("since() returns only entries after a position", () => {
    const store = new MemoryStore(tmp(), "root")
    for (const t of ["one", "two", "three"]) store.add(msg(t), "s", "build", clip)
    expect(store.since(1).map((e) => e.text)).toEqual(["two", "three"])
    expect(store.since(3)).toEqual([])
    expect(store.since(0)).toHaveLength(3)
  })

  test("render labels the main agent and each subagent, and drops the oldest when over budget", () => {
    const store = new MemoryStore(tmp(), "root")
    store.add(msg("main says hi"), "root", "build", clip)
    store.add(msg("sub says hi"), "ses_child_abc123", "general", clip)
    const all = store.render(store.since(0), { labelMain: true })
    expect(all.text).toContain("[#1] USER (main agent)")
    expect(all.text).toContain("[#2] INSTRUCTIONS TO (general abc123)")
    const tight = store.render(store.since(0), { labelMain: true, maxChars: 45 })
    expect(tight.omitted).toBe(1)
    expect(tight.text).not.toContain("main says hi")
  })
})
