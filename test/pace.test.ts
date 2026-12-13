import { describe, expect, test } from "bun:test"
import { Pacer, estimateTokens, isSavantModel } from "../src/pace"

/** A clock the test moves by hand: sleeping just advances it. */
function fakeClock() {
  let t = 1_000_000
  return { now: () => t, sleep: async (ms: number) => void (t += ms), advance: (ms: number) => void (t += ms) }
}

describe("Pacer", () => {
  test("lets requests through at once while the minute has room", async () => {
    const clock = fakeClock()
    const pacer = new Pacer(1000, 60_000, clock.now, clock.sleep)
    expect(await pacer.take(400)).toBe(0)
    expect(await pacer.take(600)).toBe(0)
    expect(pacer.used()).toBe(1000)
  })

  test("makes the request that would go over wait until the oldest one is a minute old", async () => {
    const clock = fakeClock()
    const pacer = new Pacer(1000, 60_000, clock.now, clock.sleep)
    await pacer.take(700)
    clock.advance(20_000)
    await pacer.take(300)
    const waited = await pacer.take(500) // needs the 700 to leave: 40s from now
    expect(waited).toBeGreaterThanOrEqual(40_000)
    expect(waited).toBeLessThan(41_000)
    expect(pacer.used()).toBe(800)
  })

  test("never lets any 60-second stretch go over the limit", async () => {
    const clock = fakeClock()
    const pacer = new Pacer(5_000_000, 60_000, clock.now, clock.sleep)
    const sent: { at: number; tokens: number }[] = []
    // Seven agents, contexts growing from 200K to 1.2M, each asking again as soon as it is let through.
    for (let step = 0; step < 40; step++)
      for (let agent = 0; agent < 7; agent++) {
        const tokens = 200_000 + step * 25_000 + agent * 10_000
        await pacer.take(tokens)
        sent.push({ at: clock.now(), tokens })
        clock.advance(1_500)
      }
    for (const start of sent) {
      const total = sent.filter((s) => s.at >= start.at && s.at < start.at + 60_000).reduce((n, s) => n + s.tokens, 0)
      expect(total).toBeLessThanOrEqual(5_000_000)
    }
  })

  test("serves waiting requests in the order they asked", async () => {
    const clock = fakeClock()
    const pacer = new Pacer(1000, 60_000, clock.now, clock.sleep)
    await pacer.take(1000)
    const order: string[] = []
    const big = pacer.take(900).then(() => order.push("big"))
    const small = pacer.take(50).then(() => order.push("small"))
    await Promise.all([big, small])
    expect(order).toEqual(["big", "small"])
  })

  test("a request larger than the whole allowance goes when the window is empty", async () => {
    const clock = fakeClock()
    const pacer = new Pacer(1000, 60_000, clock.now, clock.sleep)
    expect(await pacer.take(5000)).toBe(0)
    const waited = await pacer.take(5000)
    expect(waited).toBeGreaterThanOrEqual(60_000)
  })

  test("a limit of 0 turns pacing off", async () => {
    const clock = fakeClock()
    const pacer = new Pacer(0, 60_000, clock.now, clock.sleep)
    for (let i = 0; i < 50; i++) expect(await pacer.take(10_000_000)).toBe(0)
  })

  test("one failed wait does not block the queue", async () => {
    const clock = fakeClock()
    let fail = true
    const pacer = new Pacer(1000, 60_000, clock.now, async (ms) => {
      if (fail) { fail = false; throw new Error("timer broke") }
      clock.advance(ms)
    })
    await pacer.take(1000)
    await expect(pacer.take(500)).rejects.toThrow("timer broke")
    expect(await pacer.take(500)).toBeGreaterThan(0)
  })
})

describe("estimateTokens", () => {
  test("guesses high: characters divided by 3.2, over every part", () => {
    expect(estimateTokens("a".repeat(3200))).toBe(1000)
    expect(estimateTokens("a".repeat(1600), undefined, "b".repeat(1600))).toBe(1000)
    expect(estimateTokens([{ role: "user", content: [{ type: "text", text: "x".repeat(6400) }] }])).toBeGreaterThanOrEqual(2000)
  })
  test("ignores values that cannot be written as text", () => {
    const loop: any = {}; loop.self = loop
    expect(estimateTokens(loop, "abcd")).toBe(2)
  })
})

describe("isSavantModel", () => {
  test("recognises SubQ by provider or model name", () => {
    expect(isSavantModel({ providerID: "subq", id: "subq-savant-1.4" })).toBe(true)
    expect(isSavantModel({ providerID: "custom", id: "subq-savant-latest" })).toBe(true)
    expect(isSavantModel({ providerID: "anthropic", id: "claude-sonnet-4-5" })).toBe(false)
    expect(isSavantModel(undefined)).toBe(false)
  })
})
