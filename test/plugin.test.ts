import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { setup } from "../src/index"
import { MARKER } from "../src/store"

// ---- a mock Savant (OpenAI-compatible) server ----
type Behaviour = { status?: number; statuses?: number[]; emptyFirst?: number; emptyFinish?: string; delayMs?: number; text?: (body: any) => string }
let behaviour: Behaviour = {}
const requests: any[] = []
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const body: any = await req.json()
    requests.push(body)
    if (behaviour.delayMs) await Bun.sleep(behaviour.delayMs)
    const status = behaviour.statuses?.shift() ?? behaviour.status ?? 200
    if (status !== 200) return new Response("boom", { status })
    if (behaviour.emptyFirst && behaviour.emptyFirst-- > 0)
      return Response.json({ choices: [{ message: { content: "" }, finish_reason: behaviour.emptyFinish ?? "length" }], usage: {} })
    const text = behaviour.text ? behaviour.text(body) : `ANSWER(${body.messages.at(-1).content.slice(0, 40)})`
    return Response.json({
      choices: [{ message: { content: text } }],
      usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 50 } },
    })
  },
})
afterAll(() => server.stop())

// ---- a fake OpenCode plugin context ----
function fakeOpenCode(options: Record<string, unknown> = {}, parents: Record<string, string> = {}) {
  const hooks: Record<string, (e: any) => Promise<void>> = {}
  const tools: Record<string, any> = {}
  const directory = mkdtempSync(path.join(tmpdir(), "savant-plugin-"))
  const ctx = {
    options: { baseURL: `http://localhost:${server.port}`, apiKey: "test-key", ...options },
    location: { directory },
    session: {
      hook: async (name: string, fn: any) => void (hooks[name] = fn),
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: parents[sessionID] }),
    },
    tool: { transform: async (fn: any) => fn({ add: (t: any) => (tools[t.name] = t) }) },
  }
  const memDir = path.join(directory, ".opencode", "savant-memory")
  const events = () =>
    readdirSync(memDir)
      .filter((f) => f.endsWith(".events.jsonl"))
      .flatMap((f) => readFileSync(path.join(memDir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l)))
  return { ctx, hooks, tools, memDir, events }
}

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] })
const contextEvent = (sessionID: string, messages: any[], agent = "build") => ({ sessionID, agent, messages, system: [] as any[] })

beforeEach(() => {
  behaviour = {}
  requests.length = 0
  delete process.env.SAVANT_MEMORY_MODE
  delete process.env.SUBQ_API_KEY
})

describe("modes", () => {
  test("off: registers nothing", async () => {
    const o = fakeOpenCode({ mode: "off" })
    await setup(o.ctx)
    expect(Object.keys(o.hooks)).toEqual([])
    expect(Object.keys(o.tools)).toEqual([])
  })

  test("record: logs history but changes nothing about the agent", async () => {
    const o = fakeOpenCode({ mode: "record" })
    await setup(o.ctx)
    expect(Object.keys(o.hooks)).toEqual(["context"])
    const e = contextEvent("root", [user("hello")])
    await o.hooks.context(e)
    expect(e.system).toEqual([])
    expect(Object.keys(o.tools)).toEqual([])
    expect(readFileSync(path.join(o.memDir, "root.jsonl"), "utf8")).toContain("hello")
  })

  test("memory: adds instructions, compaction hook and both tools", async () => {
    const o = fakeOpenCode()
    await setup(o.ctx)
    expect(Object.keys(o.hooks).sort()).toEqual(["compaction", "context"])
    expect(Object.keys(o.tools).sort()).toEqual(["memory_post", "memory_recall"])
    const e = contextEvent("root", [user("hi")])
    await o.hooks.context(e)
    expect(e.system).toHaveLength(1)
    expect(e.system[0].text).toContain("memory_recall")
    expect(e.system[0].text).toContain("memory_post")
  })

  test("swarm off: no briefing and no memory_post", async () => {
    const o = fakeOpenCode({ swarm: false }, { child: "root" })
    await setup(o.ctx)
    expect(Object.keys(o.tools)).toEqual(["memory_recall"])
    const e = contextEvent("child", [user("subtask")], "general")
    await o.hooks.context(e)
    expect(requests).toHaveLength(0)
    expect(e.system[0].text).not.toContain("memory_post")
  })
})

describe("compaction", () => {
  test("Savant writes the hand-over from the full history, including what earlier windows held", async () => {
    const o = fakeOpenCode()
    await setup(o.ctx)
    await o.hooks.context(contextEvent("root", [user("RULE: never touch migrations/"), assistant("noted")]))
    // Later the window only holds recent messages; the rule is no longer in it.
    const e: any = { ...contextEvent("root", [user("keep going"), assistant("step 40")]), result: undefined }
    behaviour.text = () => "## Goal\nthe goal"
    await o.hooks.compaction(e)
    expect(e.result.summary).toContain(MARKER)
    expect(e.result.summary).toContain("## Goal")
    const sent = requests[0].messages[1].content
    expect(sent).toContain("RULE: never touch migrations/")
    expect(sent).toContain("step 40")
    expect(o.events().find((x) => x.type === "compaction")).toBeTruthy()
  })

  test("a Savant error leaves the result unset, so OpenCode compacts normally", async () => {
    const o = fakeOpenCode()
    await setup(o.ctx)
    behaviour.status = 500
    const e: any = { ...contextEvent("root", [user("x")]), result: undefined }
    await o.hooks.compaction(e)
    expect(e.result).toBeUndefined()
    expect(o.events().find((x) => x.type === "compaction-error")).toBeTruthy()
  })

  test("a Savant timeout also falls back", async () => {
    const o = fakeOpenCode({ timeoutMs: 50 })
    await setup(o.ctx)
    behaviour.delayMs = 300
    const e: any = { ...contextEvent("root", [user("x")]), result: undefined }
    await o.hooks.compaction(e)
    expect(e.result).toBeUndefined()
  })

  test("without an API key the plugin never calls Savant", async () => {
    const o = fakeOpenCode({ apiKey: "" })
    await setup(o.ctx)
    const e: any = { ...contextEvent("root", [user("x")]), result: undefined }
    await o.hooks.compaction(e)
    expect(e.result).toBeUndefined()
    expect(requests).toHaveLength(0)
  })

  test("an empty answer falls back instead of replacing the context with nothing", async () => {
    const o = fakeOpenCode()
    await setup(o.ctx)
    behaviour.text = () => "   "
    const e: any = { ...contextEvent("root", [user("x")]), result: undefined }
    await o.hooks.compaction(e)
    expect(e.result).toBeUndefined()
  })

  test("the hand-over itself is not recorded when it shows up in later requests", async () => {
    const o = fakeOpenCode()
    await setup(o.ctx)
    behaviour.text = () => "## Goal\nsecret-handover-text"
    const e: any = { ...contextEvent("root", [user("x")]), result: undefined }
    await o.hooks.compaction(e)
    await o.hooks.context(contextEvent("root", [user(e.result.summary), user("next")]))
    expect(readFileSync(path.join(o.memDir, "root.jsonl"), "utf8")).not.toContain("secret-handover-text")
  })
})

describe("swarm", () => {
  test("a subagent is briefed once, from the shared memory, on its first request", async () => {
    const o = fakeOpenCode({}, { child: "root" })
    await setup(o.ctx)
    await o.hooks.context(contextEvent("root", [user("RULE: use zoneinfo, not pytz")]))
    behaviour.text = () => "Use zoneinfo [#1]"
    const first = contextEvent("child", [user("fix the timezone test")], "general")
    await o.hooks.context(first)
    expect(requests).toHaveLength(1)
    expect(requests[0].messages[1].content).toContain("RULE: use zoneinfo")
    expect(requests[0].messages[2].content).toContain("fix the timezone test")
    // The briefing sits in the conversation, ahead of the task, and the system prompt stays constant.
    expect(first.system).toHaveLength(1)
    expect(first.messages).toHaveLength(2)
    expect(first.messages[0].content[0].text).toContain("Use zoneinfo [#1]")
    expect(first.messages[1].content[0].text).toBe("fix the timezone test")
    const second = contextEvent("child", [user("fix the timezone test"), assistant("reading")], "general")
    await o.hooks.context(second)
    expect(requests).toHaveLength(1)
    // It is still there on every later request, in the same place, so the request only grows at its end.
    expect(second.messages).toHaveLength(3)
    expect(second.messages[0]).toEqual(first.messages[0])
    expect(second.system).toEqual(first.system)
  })

  test("the top-level session is never briefed", async () => {
    const o = fakeOpenCode()
    await setup(o.ctx)
    await o.hooks.context(contextEvent("root", [user("task")]))
    expect(requests).toHaveLength(0)
  })

  test("subagents and grandchildren write into the root's memory", async () => {
    const o = fakeOpenCode({}, { child: "root", grandchild: "child" })
    await setup(o.ctx)
    await o.hooks.context(contextEvent("grandchild", [user("deep work")], "explore"))
    const logs = readdirSync(o.memDir).filter((f) => f.endsWith(".jsonl") && !/\.(events|feed|files)\.jsonl$/.test(f))
    expect(logs).toEqual(["root.jsonl"])
    expect(readFileSync(path.join(o.memDir, "root.jsonl"), "utf8")).toContain("deep work")
  })

  test("parallel subagents are each briefed", async () => {
    const o = fakeOpenCode({}, { a: "root", b: "root", c: "root" })
    await setup(o.ctx)
    await o.hooks.context(contextEvent("root", [user("split the work three ways")]))
    behaviour.delayMs = 30
    const evs = ["a", "b", "c"].map((id) => contextEvent(id, [user(`task ${id}`)], "general"))
    await Promise.all(evs.map((e) => o.hooks.context(e)))
    expect(requests).toHaveLength(3)
    for (const e of evs) expect(e.messages).toHaveLength(2)
  })

  test("a failed briefing does not block the subagent", async () => {
    const o = fakeOpenCode({}, { child: "root" })
    await setup(o.ctx)
    await o.hooks.context(contextEvent("root", [user("the main task")]))
    behaviour.status = 503
    const e = contextEvent("child", [user("subtask")], "general")
    await o.hooks.context(e)
    expect(e.system).toHaveLength(1)
    expect(e.messages).toHaveLength(1)
    expect(o.events().find((x) => x.type === "briefing-error")).toBeTruthy()
  })

  test("memory_post notes reach other agents' recall", async () => {
    const o = fakeOpenCode({}, { a: "root", b: "root" })
    await setup(o.ctx)
    const posted = await o.tools.memory_post.execute({ note: "claiming src/auth/*" }, { sessionID: "a", agent: "general" })
    expect(posted.content).toContain("Posted as [#1]")
    const other = await o.tools.memory_post.execute({ note: "claiming src/db/*" }, { sessionID: "b", agent: "general" })
    expect(other.content).toContain("claiming src/auth/*")
    await o.tools.memory_recall.execute({ question: "who has auth?" }, { sessionID: "b", agent: "general" })
    expect(requests.at(-1).messages[1].content).toContain("NOTE (general")
    expect(requests.at(-1).messages[1].content).toContain("claiming src/auth/*")
  })
})

describe("rate limits", () => {
  test("a 429 is retried and the call still succeeds", async () => {
    const o = fakeOpenCode({ retryDelayMs: 5 })
    await setup(o.ctx)
    behaviour = { statuses: [429, 429], text: () => "answer after retry" }
    const r = await o.tools.memory_recall.execute({ question: "q" }, { sessionID: "root", agent: "build" })
    expect(r.content).toBe("answer after retry")
    expect(requests).toHaveLength(3)
  })

  test("a rate limit that never clears gives up and falls back", async () => {
    const o = fakeOpenCode({ retryDelayMs: 1, retries: 2 })
    await setup(o.ctx)
    behaviour.status = 429
    const e: any = { ...contextEvent("root", [user("x")]), result: undefined }
    await o.hooks.compaction(e)
    expect(e.result).toBeUndefined()
    expect(requests).toHaveLength(3)
  })
})

describe("empty answers", () => {
  test("an answer cut off before any text (all tokens spent reasoning) is retried with more room", async () => {
    const o = fakeOpenCode({ maxOutputTokens: 1000 })
    await setup(o.ctx)
    behaviour = { emptyFirst: 1, text: () => "the real answer" }
    const r = await o.tools.memory_recall.execute({ question: "hard one" }, { sessionID: "root", agent: "build" })
    expect(r.content).toBe("the real answer")
    expect(requests.map((x) => x.max_tokens)).toEqual([1000, 4000])
  })

  test("an empty answer that finished normally (reasoning only) is also retried, with the same room", async () => {
    const o = fakeOpenCode({ maxOutputTokens: 1000 })
    await setup(o.ctx)
    behaviour = { emptyFirst: 1, emptyFinish: "stop", text: () => "second try worked" }
    const r = await o.tools.memory_recall.execute({ question: "q" }, { sessionID: "root", agent: "build" })
    expect(r.content).toBe("second try worked")
    expect(requests.map((x) => x.max_tokens)).toEqual([1000, 1000])
  })

  test("still empty after the retry: recall says so instead of returning nothing", async () => {
    const o = fakeOpenCode()
    await setup(o.ctx)
    behaviour = { emptyFirst: 2 }
    const r = await o.tools.memory_recall.execute({ question: "hard one" }, { sessionID: "root", agent: "build" })
    expect(r.content).toBe("Not in memory.")
    expect(requests).toHaveLength(2)
  })
})

describe("recall", () => {
  test("answers from Savant and logs latency and cache use", async () => {
    const o = fakeOpenCode({}, { child: "root" })
    await setup(o.ctx)
    await o.hooks.context(contextEvent("root", [user("we chose postgres because of JSONB")]))
    behaviour.text = () => "Postgres, for JSONB [#1]"
    const r = await o.tools.memory_recall.execute({ question: "why postgres?" }, { sessionID: "child", agent: "general" })
    expect(r.content).toBe("Postgres, for JSONB [#1]")
    const ev = o.events().find((x) => x.type === "recall")
    expect(ev.usage.cached_tokens).toBe(50)
    expect(typeof ev.ms).toBe("number")
  })

  test("history over the budget is trimmed from the oldest end", async () => {
    const o = fakeOpenCode({ maxHistoryChars: 500 })
    await setup(o.ctx)
    for (let i = 0; i < 50; i++) await o.hooks.context(contextEvent("root", [user(`msg-${i} ${"y".repeat(50)}`)]))
    await o.tools.memory_recall.execute({ question: "q" }, { sessionID: "root", agent: "build" })
    const sent = requests.at(-1).messages[1].content
    expect(sent.length).toBeLessThan(700)
    expect(sent).toContain("msg-49")
    expect(sent).not.toContain("msg-0 ")
  })
})
