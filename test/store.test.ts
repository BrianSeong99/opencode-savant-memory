import { describe, expect, test } from "bun:test"
import { mkdtempSync, appendFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { MemoryStore, fingerprint, renderMessage, MARKER } from "../src/store"

const clip = { head: 2000, tail: 800 }
const dir = () => mkdtempSync(path.join(tmpdir(), "savant-mem-"))
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] })
const call = (name: string, input: unknown) => ({
  role: "assistant",
  content: [{ type: "tool-call", id: "c1", name, input }],
})
const result = (name: string, value: string) => ({
  role: "tool",
  content: [{ type: "tool-result", id: "c1", name, result: { type: "text", value } }],
})

describe("recording", () => {
  test("the same message seen on every request is logged once", () => {
    const s = new MemoryStore(dir(), "root")
    const history = [user("fix the bug"), assistant("on it"), call("read", { path: "a.ts" }), result("read", "code")]
    for (let i = 0; i < 5; i++) for (const m of history) s.add(m, "root", "build", clip)
    expect(s.size).toBe(4)
  })

  test("identical text from different roles is kept as two entries", () => {
    const s = new MemoryStore(dir(), "root")
    s.add(user("ok"), "root", "build", clip)
    s.add(assistant("ok"), "root", "build", clip)
    expect(s.size).toBe(2)
  })

  test("a message repeated later in the task (same text, new turn) is deduplicated", () => {
    // Known limitation, pinned by this test: identical messages collapse even when they are separate turns.
    const s = new MemoryStore(dir(), "root")
    s.add(user("continue"), "root", "build", clip)
    s.add(assistant("done step 1"), "root", "build", clip)
    s.add(user("continue"), "root", "build", clip)
    expect(s.size).toBe(2)
  })

  test("system messages are never logged", () => {
    const s = new MemoryStore(dir(), "root")
    expect(s.add({ role: "system", content: [{ type: "text", text: "you are" }] }, "root", "build", clip)).toBe(false)
    expect(s.size).toBe(0)
  })

  test("our own hand-over notes are not fed back into memory", () => {
    const s = new MemoryStore(dir(), "root")
    expect(s.add(user(`${MARKER}\n## Goal\n...`), "root", "build", clip)).toBe(false)
    expect(s.size).toBe(0)
  })

  test("reasoning-only and empty messages add nothing", () => {
    const s = new MemoryStore(dir(), "root")
    s.add({ role: "assistant", content: [{ type: "reasoning", text: "thinking" }] }, "root", "build", clip)
    s.add({ role: "assistant", content: [] }, "root", "build", clip)
    s.add({ role: "assistant" }, "root", "build", clip)
    expect(s.size).toBe(0)
  })

  test("string content is accepted", () => {
    const s = new MemoryStore(dir(), "root")
    s.add({ role: "user", content: "plain string" }, "root", "build", clip)
    expect(s.transcript(1e6).text).toContain("plain string")
  })

  test("fingerprint ignores provider metadata and cache hints", () => {
    const a = { role: "user", content: [{ type: "text", text: "x", cache: { type: "ephemeral" }, providerMetadata: { a: 1 } }] }
    const b = { role: "user", content: [{ type: "text", text: "x" }] }
    expect(fingerprint(a)).toBe(fingerprint(b))
  })

  test("unicode and emoji survive", () => {
    const s = new MemoryStore(dir(), "root")
    s.add(user("한국어 テスト 🚀 — naïve"), "root", "build", clip)
    expect(s.transcript(1e6).text).toContain("한국어 テスト 🚀 — naïve")
  })
})

describe("clipping", () => {
  test("long tool output keeps the start and the end", () => {
    const body = "START" + "x".repeat(20_000) + "END"
    const text = renderMessage(result("shell", body), clip)
    expect(text).toContain("START")
    expect(text).toContain("END")
    expect(text).toContain("chars omitted")
    expect(text.length).toBeLessThan(3_200)
  })

  test("short tool output is kept whole", () => {
    expect(renderMessage(result("shell", "ok 3 passed"), clip)).toBe("← shell: ok 3 passed")
  })

  test("huge tool-call input keeps only its start", () => {
    const text = renderMessage(call("write", { content: "A".repeat(50_000) }), clip)
    expect(text.length).toBeLessThan(2_400)
  })

  test("user messages are never clipped", () => {
    const long = "rule ".repeat(5_000)
    expect(renderMessage(user(long), clip)).toBe(long.trim())
  })

  test("media parts become a placeholder", () => {
    expect(renderMessage({ role: "user", content: [{ type: "media", media: "data:..." }] }, clip)).toBe("[media attachment]")
  })
})

describe("transcript", () => {
  test("entries are numbered in order and labelled", () => {
    const s = new MemoryStore(dir(), "root")
    s.add(user("a"), "root", "build", clip)
    s.add(assistant("b"), "root", "build", clip)
    s.addNote("claiming src/x", "child1", "general")
    const t = s.transcript(1e6).text
    expect(t).toMatch(/\[#1\] USER\na/)
    expect(t).toMatch(/\[#2\] AGENT\nb/)
    expect(t).toMatch(/\[#3\] NOTE \(general [^)]+\)\nclaiming src\/x/)
  })

  test("over budget, the oldest entries are dropped first", () => {
    const s = new MemoryStore(dir(), "root")
    for (let i = 1; i <= 100; i++) s.add(user(`message ${i} ${"z".repeat(100)}`), "root", "build", clip)
    const t = s.transcript(2_000)
    expect(t.total).toBe(100)
    expect(t.first).toBeGreaterThan(1)
    expect(t.text).toContain("message 100")
    expect(t.text).not.toContain("message 1 ")
    expect(t.text.length).toBeLessThanOrEqual(2_000)
  })

  test("the transcript prefix is stable as entries are added (cache-friendly)", () => {
    const s = new MemoryStore(dir(), "root")
    s.add(user("first"), "root", "build", clip)
    const before = s.transcript(1e6).text
    s.add(assistant("second"), "root", "build", clip)
    expect(s.transcript(1e6).text.startsWith(before.trimEnd())).toBe(true)
  })
})

describe("persistence", () => {
  test("reloading from disk keeps entries and does not re-log seen messages", () => {
    const d = dir()
    const a = new MemoryStore(d, "root")
    a.add(user("keep me"), "root", "build", clip)
    a.addNote("a note", "root", "build")
    const b = new MemoryStore(d, "root")
    expect(b.size).toBe(2)
    expect(b.add(user("keep me"), "root", "build", clip)).toBe(false)
    expect(b.notes().map((n) => n.text)).toEqual(["a note"])
  })

  test("a corrupt line in the log is skipped, not fatal", () => {
    const d = dir()
    const a = new MemoryStore(d, "root")
    a.add(user("good"), "root", "build", clip)
    appendFileSync(a.file, "{not json\n")
    const b = new MemoryStore(d, "root")
    expect(b.size).toBe(1)
    b.add(user("after"), "root", "build", clip)
    expect(readFileSync(a.file, "utf8")).toContain("after")
  })
})
