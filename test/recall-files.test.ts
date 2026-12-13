import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { setup } from "../src/index"
import { gather } from "../src/documents"
import { Pacer } from "../src/pace"
import { contextEvent, fakeOpenCode, mockSavant, user } from "./helpers"

const savant = mockSavant()
afterAll(() => savant.stop())
beforeEach(() => {
  savant.reset()
  for (const name of ["SAVANT_MEMORY_MODE", "SAVANT_MEMORY_SWARM", "SAVANT_MEMORY_TPM", "SUBQ_API_KEY"]) delete process.env[name]
})

function project(files: Record<string, string | Buffer>, options: Record<string, unknown> = {}) {
  const o = fakeOpenCode(savant.url, { options })
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(o.directory, name)), { recursive: true })
    writeFileSync(path.join(o.directory, name), content)
  }
  return o
}
const recall = (o: any, input: any, sessionID = "root") => o.tools.memory_recall.execute(input, { sessionID, agent: "build" })

describe("memory_recall with files", () => {
  test("sends the files whole, in path order, ahead of the history, with the question last", async () => {
    const o = project({ "corpus/b/two.txt": "SECOND DOCUMENT BODY", "corpus/a/one.txt": "FIRST DOCUMENT BODY", "notes.md": "NOT ASKED FOR" })
    await setup(o.ctx)
    await o.hooks.context(contextEvent("root", [user("the user wants the audit")]))
    const r = await recall(o, { question: "is the claim backed?", files: ["corpus"] })
    expect(r.output.answer).toContain("ANSWER(is the claim backed?")
    const [system, documents, history, question] = savant.requests[0].messages
    expect(system.content).toContain("=== DOCUMENT: <path> ===")
    expect(documents.content.indexOf("=== DOCUMENT: corpus/a/one.txt ===\nFIRST DOCUMENT BODY")).toBeGreaterThan(-1)
    expect(documents.content.indexOf("corpus/a/one.txt")).toBeLessThan(documents.content.indexOf("corpus/b/two.txt"))
    expect(documents.content).not.toContain("NOT ASKED FOR")
    expect(history.content).toContain("the user wants the audit")
    expect(question.content).toBe("is the claim backed?")
    expect(o.events().find((e: any) => e.type === "recall")).toMatchObject({ files: 2, left: 0 })
  })

  test("the same files give the same opening bytes whatever order they are asked in, so the read is cached", async () => {
    const o = project({ "docs/x.txt": "X", "docs/y.txt": "Y", "spec.md": "SPEC" })
    await setup(o.ctx)
    await recall(o, { question: "first", files: ["spec.md", "docs"] })
    await recall(o, { question: "second", files: ["docs/y.txt", "docs/x.txt", "spec.md"] })
    expect(savant.requests[1].messages[1].content).toBe(savant.requests[0].messages[1].content)
    expect(savant.requests[1].messages[0].content).toBe(savant.requests[0].messages[0].content)
  })

  test("without files nothing changes: system, history, question", async () => {
    const o = project({ "corpus/a.txt": "A" })
    await setup(o.ctx)
    await recall(o, { question: "plain" })
    expect(savant.requests[0].messages).toHaveLength(3)
    expect(savant.requests[0].messages[0].content).not.toContain("DOCUMENT")
  })

  test("never reads outside the project, the plugin's own folder, or version control", async () => {
    const o = project({ "ok.txt": "FINE", ".opencode/savant-memory/secret.jsonl": "LOG", ".git/config": "GIT", "node_modules/x/index.js": "DEP", ".env": "TOKEN=abc" })
    writeFileSync(path.join(o.directory, "..", "outside-savant-test.txt"), "OUTSIDE")
    await setup(o.ctx)
    const r = await recall(o, { question: "q", files: ["../outside-savant-test.txt", "/etc/hostname", ".opencode", ".git/config", "."] })
    const sent = savant.requests[0].messages[1].content
    expect(sent).toContain("FINE")
    for (const leaked of ["OUTSIDE", "LOG", "GIT", "DEP", "TOKEN=abc"]) expect(sent).not.toContain(leaked)
    expect(r.output.answer).toContain("outside the project")
  })

  test("says so, and does not call Savant, when nothing could be read", async () => {
    const o = project({ "a.txt": "A" })
    await setup(o.ctx)
    const r = await recall(o, { question: "q", files: ["missing-folder", "../elsewhere"] })
    expect(r.output.answer).toContain("None of those files could be read")
    expect(r.output.answer).toContain("missing-folder (not found)")
    expect(savant.requests).toHaveLength(0)
  })

  test("files that do not fit are left out and named in the answer", async () => {
    const o = project({ "c/1.txt": "a".repeat(600), "c/2.txt": "b".repeat(600), "c/3.txt": "c".repeat(100) }, { maxRecallChars: 1000 })
    await setup(o.ctx)
    const r = await recall(o, { question: "q", files: ["c"] })
    const sent = savant.requests[0].messages[1].content
    expect(sent).toContain("a".repeat(600))
    expect(sent).not.toContain("b".repeat(600))
    expect(sent).toContain("c".repeat(100)) // a smaller file further on still fits
    expect(r.output.answer).toContain("c/2.txt (no room left)")
  })

  test("secrets in files are redacted before they leave the machine, and binary files are skipped", async () => {
    const o = project({ "conf/settings.txt": "url=x\napi_key = \"sk-abcdefghijklmnopqrstuvwxyz123456\"\n", "conf/image.bin": Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]) })
    await setup(o.ctx)
    const r = await recall(o, { question: "q", files: ["conf"] })
    const sent = savant.requests[0].messages[1].content
    expect(sent).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456")
    expect(sent).toContain("url=x")
    expect(r.output.answer).toContain("conf/image.bin (not text)")
  })

  test("a subagent's paths are resolved against its own folder", async () => {
    const o = fakeOpenCode(savant.url, { parents: { kid: "root" }, sessionDirectories: {} })
    mkdirSync(path.join(o.directory, "pkg"), { recursive: true })
    writeFileSync(path.join(o.directory, "pkg", "data.txt"), "PKG DATA")
    ;(o.ctx.session as any).get = async ({ sessionID }: any) => ({ id: sessionID, parentID: sessionID === "kid" ? "root" : undefined, location: { directory: sessionID === "kid" ? path.join(o.directory, "pkg") : o.directory } })
    await setup(o.ctx)
    await o.hooks.context(contextEvent("root", [user("task")]))
    await o.hooks.context(contextEvent("kid", [user("part")], "general"))
    await recall(o, { question: "q", files: ["data.txt"] }, "kid")
    expect(savant.requests.at(-1).messages[1].content).toContain("=== DOCUMENT: pkg/data.txt ===\nPKG DATA")
  })

  test("the large read is counted against the per-minute allowance", async () => {
    const o = project({ "big/a.txt": "z".repeat(64_000) })
    const pacer = new Pacer(1_000_000)
    await setup(o.ctx, { pacer })
    await recall(o, { question: "q", files: ["big"] })
    expect(pacer.used()).toBeGreaterThan(20_000)
  })

  test("a failed request gives the agent a plain message", async () => {
    const o = project({ "a.txt": "A" })
    await setup(o.ctx)
    savant.behaviour = { status: 500 }
    const r = await recall(o, { question: "q", files: ["a.txt"] })
    expect(r.output.answer).toContain("Memory is unavailable right now")
    expect(o.events().some((e: any) => e.type === "recall-error")).toBe(true)
  })
})

describe("gather", () => {
  test("reports what it read and what it left, and stops at the limit", () => {
    const o = project({ "d/a.txt": "12345", "d/b.txt": "67890" })
    const g = gather(o.directory, o.directory, ["d", "nope.txt"], 40)
    expect(g.files).toEqual(["d/a.txt"])
    expect(g.left).toEqual(["nope.txt (not found)", "d/b.txt (no room left)"])
    expect(g.text).toBe("=== DOCUMENT: d/a.txt ===\n12345")
  })
})
