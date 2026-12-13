import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { FileGuard, fileKey, readTarget, writePreview, writeTargets } from "../src/guard"
import { setup } from "../src/index"
import { contextEvent, fakeOpenCode, mockSavant, user } from "./helpers"

const savant = mockSavant()
afterAll(() => savant.stop())
beforeEach(() => {
  savant.reset()
  for (const name of ["SAVANT_MEMORY_MODE", "SAVANT_MEMORY_SWARM", "SAVANT_MEMORY_GUARD", "SUBQ_API_KEY"]) delete process.env[name]
})
const tmp = () => mkdtempSync(path.join(tmpdir(), "savant-guard-"))

describe("guard rules", () => {
  test("an agent alone on a file is never refused", () => {
    const guard = new FileGuard(tmp(), "root")
    expect(guard.check("a", "build", "src/x.ts").ok).toBe(true)
    guard.wrote("a", "build", "src/x.ts")
    expect(guard.check("a", "build", "src/x.ts").ok).toBe(true)
  })

  test("a write on top of another agent's newer write is refused, and allowed after a fresh read", () => {
    const guard = new FileGuard(tmp(), "root")
    guard.read("b", "general", "ser.rs")
    expect(guard.check("a", "general", "ser.rs").ok).toBe(true)
    guard.wrote("a", "general", "ser.rs")
    const verdict = guard.check("b", "general", "ser.rs")
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.by).toMatchObject({ session: "a", op: "wrote" })
    guard.read("b", "general", "ser.rs")
    expect(guard.check("b", "general", "ser.rs").ok).toBe(true)
  })

  test("two agents going for the same file at once: the earlier one proceeds, the later one is refused", () => {
    const guard = new FileGuard(tmp(), "root")
    expect(guard.check("a", "general", "shared.ts").ok).toBe(true)
    const second = guard.check("b", "general", "shared.ts")
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.by).toMatchObject({ session: "a", op: "intent" })
  })

  test("re-reading while the other write is still in flight is not enough: the finished write refuses again", () => {
    const guard = new FileGuard(tmp(), "root")
    expect(guard.check("a", "general", "f.ts").ok).toBe(true) // a announces
    expect(guard.check("b", "general", "f.ts").ok).toBe(false)
    guard.read("b", "general", "f.ts") // b re-reads too early: a has not landed yet
    guard.wrote("a", "general", "f.ts") // a lands
    expect(guard.check("b", "general", "f.ts").ok).toBe(false)
    guard.read("b", "general", "f.ts")
    expect(guard.check("b", "general", "f.ts").ok).toBe(true)
  })

  test("an agent that will not re-read is let through after two refusals, so it can never be stuck", () => {
    const guard = new FileGuard(tmp(), "root")
    guard.check("a", "general", "f.ts")
    guard.wrote("a", "general", "f.ts")
    expect(guard.check("b", "general", "f.ts")).toMatchObject({ ok: false, attempt: 1 })
    expect(guard.check("b", "general", "f.ts")).toMatchObject({ ok: false, attempt: 2 })
    expect(guard.check("b", "general", "f.ts")).toEqual({ ok: true, override: true })
  })

  test("different files never collide, and another agent only reading a file blocks nobody", () => {
    const guard = new FileGuard(tmp(), "root")
    guard.check("a", "general", "a.ts")
    guard.wrote("a", "general", "a.ts")
    expect(guard.check("b", "general", "b.ts").ok).toBe(true)
    guard.read("a", "general", "c.ts")
    expect(guard.check("b", "general", "c.ts").ok).toBe(true)
  })

  test("an agent's own earlier writes do not refuse it", () => {
    const guard = new FileGuard(tmp(), "root")
    for (let i = 0; i < 3; i++) {
      expect(guard.check("a", "general", "f.ts").ok).toBe(true)
      guard.wrote("a", "general", "f.ts")
    }
  })

  test("the state survives a restart and is shared by two processes", () => {
    const dir = tmp()
    const one = new FileGuard(dir, "root")
    one.check("a", "general", "f.ts")
    one.wrote("a", "general", "f.ts")
    const two = new FileGuard(dir, "root")
    expect(two.check("b", "general", "f.ts").ok).toBe(false)
    two.read("b", "general", "f.ts")
    expect(two.check("b", "general", "f.ts").ok).toBe(true)
    two.wrote("b", "general", "f.ts")
    expect(one.check("a", "general", "f.ts").ok).toBe(false) // the first process sees the second's write
  })
})

describe("reading tool calls", () => {
  test("write targets for edit, write and patch", () => {
    expect(writeTargets("edit", { path: "src/a.ts", oldString: "x", newString: "y" })).toEqual(["src/a.ts"])
    expect(writeTargets("write", { path: "b.md", content: "hi" })).toEqual(["b.md"])
    const patchText = "*** Begin Patch\n*** Update File: src/one.ts\n@@\n-a\n+b\n*** Add File: src/two.ts\n+new\n*** Delete File: old.ts\n*** Update File: src/three.ts\n*** Move to: src/four.ts\n*** End Patch"
    expect(writeTargets("patch", { patchText }).sort()).toEqual(["old.ts", "src/four.ts", "src/one.ts", "src/three.ts", "src/two.ts"])
    expect(writeTargets("read", { path: "a.ts" })).toEqual([])
    expect(writeTargets("shell", { command: "echo hi > a.ts" })).toEqual([])
    expect(writeTargets("edit", undefined)).toEqual([])
  })

  test("read target", () => {
    expect(readTarget("read", { path: "a.ts" })).toBe("a.ts")
    expect(readTarget("edit", { path: "a.ts" })).toBeUndefined()
  })

  test("every spelling of a path is one key", () => {
    const base = "/work/project"
    expect(fileKey(base, "src/a.ts")).toBe("src/a.ts")
    expect(fileKey(base, "./src/a.ts")).toBe("src/a.ts")
    expect(fileKey(base, "/work/project/src/a.ts")).toBe("src/a.ts")
    expect(fileKey(base, "src/../src/a.ts")).toBe("src/a.ts")
    expect(fileKey(base, "/etc/hosts")).toBe("/etc/hosts")
  })

  test("the preview shows the decision and is cut to size", () => {
    expect(writePreview("edit", { oldString: "little", newString: "big" })).toBe("replacing:\nlittle\nwith:\nbig")
    expect(writePreview("write", { content: "x".repeat(2000) }, 100).length).toBeLessThan(140)
  })
})

describe("guard inside the plugin", () => {
  const family = { parents: { a: "root", b: "root" } }
  const start = async (options: Record<string, unknown> = {}) => {
    const o = fakeOpenCode(savant.url, { ...family, options: { swarm: "shared", catchup: "none", ...options } })
    await setup(o.ctx)
    return o
  }

  test("one agent working alone is never refused and nothing is journaled", async () => {
    const o = await start()
    await o.hooks.context(contextEvent("root", [user("task")]))
    expect((await o.call("root", "build", "write", { path: "a.ts", content: "1" })).refused).toBeUndefined()
    expect((await o.call("root", "build", "edit", { path: "a.ts", oldString: "1", newString: "2" })).refused).toBeUndefined()
    expect(o.log()).not.toContain('"role":"intent"')
  })

  test("the refusal names who changed the file and says what to do; a re-read clears it", async () => {
    const o = await start()
    await o.hooks.context(contextEvent("a", [user("task a")], "general"))
    await o.hooks.context(contextEvent("b", [user("task b")], "general"))
    await o.call("b", "general", "read", { path: "ser.rs" })
    expect((await o.call("a", "general", "write", { path: "ser.rs", content: "big-endian" })).refused).toBeUndefined()
    const blocked = await o.call("b", "general", "edit", { path: "./ser.rs", oldString: "x", newString: "y" })
    expect(blocked.refused).toContain("Write refused")
    expect(blocked.refused).toContain("ser.rs")
    expect(blocked.refused).toContain("Read ser.rs again")
    expect(o.events().find((e) => e.type === "guard-refused")).toMatchObject({ session: "b", by: "a", file: "ser.rs", attempt: 1 })
    await o.call("b", "general", "read", { path: "ser.rs" })
    expect((await o.call("b", "general", "edit", { path: "ser.rs", oldString: "x", newString: "y" })).refused).toBeUndefined()
  })

  test("a write that failed is not counted as a change", async () => {
    const o = await start()
    await o.hooks.context(contextEvent("a", [user("task a")], "general"))
    await o.hooks.context(contextEvent("b", [user("task b")], "general"))
    await o.call("a", "general", "edit", { path: "f.ts", oldString: "x", newString: "y" }, "error")
    // a announced, so b is told once; but after b re-reads there is no later write from a to refuse it again.
    expect((await o.call("b", "general", "write", { path: "f.ts", content: "1" })).refused).toContain("started writing")
    await o.call("b", "general", "read", { path: "f.ts" })
    expect((await o.call("b", "general", "write", { path: "f.ts", content: "1" })).refused).toBeUndefined()
  })

  test("a patch touching several files is refused if any one of them is stale", async () => {
    const o = await start()
    await o.hooks.context(contextEvent("a", [user("task a")], "general"))
    await o.hooks.context(contextEvent("b", [user("task b")], "general"))
    await o.call("a", "general", "write", { path: "two.ts", content: "1" })
    const patchText = "*** Begin Patch\n*** Update File: one.ts\n*** Update File: two.ts\n*** End Patch"
    expect((await o.call("b", "general", "patch", { patchText })).refused).toContain("two.ts")
  })

  test("in shared mode a write is announced in the log before it happens, with a preview", async () => {
    const o = await start()
    await o.hooks.context(contextEvent("a", [user("task a")], "general"))
    await o.hooks.context(contextEvent("b", [user("task b")], "general"))
    await o.call("a", "general", "edit", { path: "ser.rs", oldString: "to_le_bytes", newString: "to_be_bytes" })
    const next = contextEvent("b", [user("task b")], "general")
    await o.hooks.context(next)
    const shown = next.messages.map((m: any) => m.content[0].text).join("\n")
    expect(shown).toContain("WRITING (general a)")
    expect(shown).toContain("ser.rs")
    expect(shown).toContain("to_be_bytes")
  })

  test("a refused write is not announced", async () => {
    const o = await start()
    await o.hooks.context(contextEvent("a", [user("task a")], "general"))
    await o.hooks.context(contextEvent("b", [user("task b")], "general"))
    await o.call("a", "general", "write", { path: "f.ts", content: "AAA" })
    await o.call("b", "general", "write", { path: "f.ts", content: "BBB-refused" })
    expect(o.log()).not.toContain("BBB-refused")
  })

  test("briefing mode guards by default but does not announce", async () => {
    const o = await start({ swarm: "briefing" })
    await o.hooks.context(contextEvent("a", [user("task a")], "general"))
    await o.hooks.context(contextEvent("b", [user("task b")], "general"))
    await o.call("a", "general", "write", { path: "f.ts", content: "1" })
    expect(o.log()).not.toContain('"role":"intent"')
    expect((await o.call("b", "general", "write", { path: "f.ts", content: "2" })).refused).toContain("Write refused")
  })

  test("guard: false turns refusals off; swarm off registers no tool hooks at all", async () => {
    const off = await start({ guard: false })
    await off.hooks.context(contextEvent("a", [user("task a")], "general"))
    await off.hooks.context(contextEvent("b", [user("task b")], "general"))
    await off.call("a", "general", "write", { path: "f.ts", content: "1" })
    expect((await off.call("b", "general", "write", { path: "f.ts", content: "2" })).refused).toBeUndefined()
    const none = await start({ swarm: "off" })
    expect(Object.keys(none.toolHooks)).toEqual([])
  })

  test("the third try goes through and is logged as an override", async () => {
    const o = await start()
    await o.hooks.context(contextEvent("a", [user("task a")], "general"))
    await o.hooks.context(contextEvent("b", [user("task b")], "general"))
    await o.call("a", "general", "write", { path: "f.ts", content: "1" })
    expect((await o.call("b", "general", "write", { path: "f.ts", content: "2" })).refused).toBeTruthy()
    expect((await o.call("b", "general", "write", { path: "f.ts", content: "2" })).refused).toBeTruthy()
    expect((await o.call("b", "general", "write", { path: "f.ts", content: "2" })).refused).toBeUndefined()
    expect(o.events().some((e) => e.type === "guard-override")).toBe(true)
  })

  test("agents working in separate folders (worktrees) are never treated as writing the same file", async () => {
    const o = fakeOpenCode(savant.url, { ...family, options: { swarm: "shared", catchup: "none" }, sessionDirectories: { a: "/tmp/wt-a", b: "/tmp/wt-b" } })
    await setup(o.ctx)
    await o.hooks.context(contextEvent("a", [user("task a")], "general"))
    await o.hooks.context(contextEvent("b", [user("task b")], "general"))
    expect((await o.call("a", "general", "write", { path: "src/x.ts", content: "1" })).refused).toBeUndefined()
    expect((await o.call("b", "general", "write", { path: "src/x.ts", content: "2" })).refused).toBeUndefined()
  })

  test("other tools pass straight through", async () => {
    const o = await start()
    await o.hooks.context(contextEvent("a", [user("task a")], "general"))
    await o.hooks.context(contextEvent("b", [user("task b")], "general"))
    expect((await o.call("b", "general", "shell", { command: "ls" })).refused).toBeUndefined()
    expect((await o.call("b", "general", "grep", { pattern: "x" })).refused).toBeUndefined()
  })
})
