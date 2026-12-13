import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { setup } from "../src/index"
import { Pacer, estimateTokens } from "../src/pace"
import { resolveOptions } from "../src/options"
import { MODELS, SAVANT, SMALL, contextEvent, fakeOpenCode, mockSavant, user } from "./helpers"

const savant = mockSavant()
afterAll(() => savant.stop())
beforeEach(() => {
  savant.reset()
  for (const name of ["SAVANT_MEMORY_MODE", "SAVANT_MEMORY_SWARM", "SAVANT_MEMORY_TPM", "SUBQ_API_KEY"]) delete process.env[name]
})

function fakeClock() {
  let t = 5_000_000
  return { now: () => t, sleep: async (ms: number) => void (t += ms), advance: (ms: number) => void (t += ms) }
}
const family = { a: "root", b: "root" }
const big = (label: string) => user(label + " " + "x".repeat(32_000)) // about 10,000 tokens by the pacer's estimate

describe("pacing through the request hook", () => {
  test("agents of one task share one allowance: the request that would go over waits its turn", async () => {
    const clock = fakeClock()
    const o = fakeOpenCode(savant.url, { parents: family, models: MODELS, options: { swarm: "shared", catchup: "none" } })
    await setup(o.ctx, { pacer: new Pacer(25_000, 60_000, clock.now, clock.sleep) })
    await o.hooks.context(contextEvent("a", [big("a1")], "general"))
    clock.advance(10_000)
    await o.hooks.context(contextEvent("b", [big("b1")], "general"))
    const before = clock.now()
    await o.hooks.context(contextEvent("a", [big("a1"), big("a2")], "general")) // about 20,000 more: over 25,000 until a1 and b1 are a minute old
    expect(clock.now() - before).toBeGreaterThanOrEqual(60_000)
    const requests = o.events().filter((e: any) => e.type === "request")
    expect(requests).toHaveLength(3)
    expect(requests[0].waitedMs).toBe(0)
    expect(requests[1].waitedMs).toBe(0)
    expect(requests[2].waitedMs).toBeGreaterThanOrEqual(50_000)
    expect(requests[2].tokens).toBeGreaterThan(20_000)
  })

  test("record mode is paced too, so a baseline run is throttled the same way", async () => {
    const clock = fakeClock()
    const o = fakeOpenCode(savant.url, { parents: family, models: MODELS, options: { mode: "record" } })
    await setup(o.ctx, { pacer: new Pacer(15_000, 60_000, clock.now, clock.sleep) })
    await o.hooks.context(contextEvent("a", [big("a1")], "general"))
    const before = clock.now()
    await o.hooks.context(contextEvent("b", [big("b1")], "general"))
    expect(clock.now() - before).toBeGreaterThanOrEqual(60_000)
  })

  test("requests to another provider are not held back", async () => {
    const clock = fakeClock()
    const o = fakeOpenCode(savant.url, { parents: family, models: MODELS, options: { swarm: "shared", catchup: "none" } })
    await setup(o.ctx, { pacer: new Pacer(15_000, 60_000, clock.now, clock.sleep) })
    const before = clock.now()
    await o.hooks.context(contextEvent("a", [big("a1")], "general", SMALL))
    await o.hooks.context(contextEvent("b", [big("b1")], "general", SMALL))
    expect(clock.now()).toBe(before)
    expect(o.events().filter((e: any) => e.type === "request")).toHaveLength(0)
  })

  test("the plugin's own questions to Savant spend the same allowance", async () => {
    const clock = fakeClock()
    const pacer = new Pacer(1_000_000, 60_000, clock.now, clock.sleep)
    const o = fakeOpenCode(savant.url, { parents: family, models: MODELS, options: { swarm: "briefing" } })
    await setup(o.ctx, { pacer })
    await o.hooks.context(contextEvent("root", [big("the task")], "build"))
    const afterMain = pacer.used()
    await o.hooks.context(contextEvent("a", [user("do the first part")], "general")) // briefed by Savant from the log
    expect(savant.requests).toHaveLength(1)
    // the briefing question (the whole log) and then a's own request were both counted
    expect(pacer.used()).toBeGreaterThan(afterMain + estimateTokens("x".repeat(32_000)))
  })

  test("tpm 0 turns pacing off", async () => {
    const o = fakeOpenCode(savant.url, { parents: family, models: MODELS, options: { swarm: "shared", catchup: "none", tpm: 0 } })
    await setup(o.ctx)
    const started = Date.now()
    for (let i = 0; i < 5; i++) await o.hooks.context(contextEvent("a", [big("a" + i)], "general"))
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(o.events().filter((e: any) => e.type === "request")).toHaveLength(0)
  })

  test("a pacer that breaks never blocks the request", async () => {
    const pacer = new Pacer(10, 60_000, Date.now, async () => { throw new Error("timer broke") })
    const o = fakeOpenCode(savant.url, { parents: family, models: MODELS, options: { swarm: "shared", catchup: "none" } })
    await setup(o.ctx, { pacer })
    await o.hooks.context(contextEvent("a", [big("a1")], "general"))
    await o.hooks.context(contextEvent("a", [big("a1"), big("a2")], "general"))
    expect(o.events().some((e: any) => e.type === "error" && e.where === "pace")).toBe(true)
  })
})

describe("tpm setting", () => {
  test("defaults to 5,000,000 and can be set by option or environment", () => {
    expect(resolveOptions({}, {}, "/p").tpm).toBe(5_000_000)
    expect(resolveOptions({ tpm: 1_000_000 }, {}, "/p").tpm).toBe(1_000_000)
    expect(resolveOptions({ tpm: 1_000_000 }, { SAVANT_MEMORY_TPM: "0" }, "/p").tpm).toBe(0)
    const bad = resolveOptions({ tpm: "lots" }, {}, "/p")
    expect(bad.tpm).toBe(5_000_000)
    expect(bad.warnings.join(" ")).toContain("tpm")
  })
})
