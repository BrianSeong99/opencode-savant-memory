import { mkdtempSync, readFileSync, readdirSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

export type Behaviour = { status?: number; statuses?: number[]; delayMs?: number; text?: (body: any) => string }

/** A stand-in for Savant's OpenAI-compatible endpoint. */
export function mockSavant() {
  const state: { behaviour: Behaviour; requests: any[] } = { behaviour: {}, requests: [] }
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body: any = await req.json()
      state.requests.push(body)
      if (state.behaviour.delayMs) await Bun.sleep(state.behaviour.delayMs)
      const status = state.behaviour.statuses?.shift() ?? state.behaviour.status ?? 200
      if (status !== 200) return new Response("boom", { status })
      const text = state.behaviour.text ? state.behaviour.text(body) : `ANSWER(${body.messages.at(-1).content.slice(0, 40)})`
      return Response.json({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 100, completion_tokens: 10 } })
    },
  })
  return {
    url: `http://localhost:${server.port}`,
    stop: () => server.stop(),
    reset: () => {
      state.behaviour = {}
      state.requests.length = 0
    },
    get requests() {
      return state.requests
    },
    set behaviour(value: Behaviour) {
      state.behaviour = value
    },
    get behaviour() {
      return state.behaviour
    },
  }
}

export interface FakeOptions {
  options?: Record<string, unknown>
  /** child session → parent session */
  parents?: Record<string, string>
  /** What `ctx.model.list()` returns. */
  models?: any[]
  /** Reuse a project folder, to simulate a restart. */
  directory?: string
  /** Sessions that work in a folder of their own (a separate worktree). */
  sessionDirectories?: Record<string, string>
}

/** A stand-in for the OpenCode plugin context, with the hooks and tools the plugin registered exposed for tests. */
export function fakeOpenCode(savantURL: string, fake: FakeOptions = {}) {
  const hooks: Record<string, (e: any) => Promise<void>> = {}
  const toolHooks: Record<string, (e: any) => Promise<void>> = {}
  const tools: Record<string, any> = {}
  const directory = fake.directory ?? mkdtempSync(path.join(tmpdir(), "savant-plugin-"))
  const parents = fake.parents ?? {}
  const ctx = {
    options: { baseURL: savantURL, apiKey: "test-key", retries: 0, ...fake.options },
    location: { directory },
    session: {
      hook: async (name: string, fn: any) => void (hooks[name] = fn),
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: parents[sessionID], location: { directory: fake.sessionDirectories?.[sessionID] ?? directory } }),
    },
    model: { list: async () => fake.models ?? [] },
    tool: {
      transform: async (fn: any) => fn({ add: (t: any) => (tools[t.name] = t) }),
      hook: async (name: string, fn: any) => void (toolHooks[name] = fn),
    },
  }
  const memDir = path.join(directory, ".opencode", "savant-memory")
  const lines = (suffix: string) =>
    existsSync(memDir)
      ? readdirSync(memDir)
          .filter((f) => f.endsWith(suffix))
          .flatMap((f) => readFileSync(path.join(memDir, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)))
      : []
  return {
    ctx,
    hooks,
    toolHooks,
    tools,
    directory,
    memDir,
    events: () => lines(".events.jsonl"),
    log: () => (existsSync(path.join(memDir, "root.jsonl")) ? readFileSync(path.join(memDir, "root.jsonl"), "utf8") : ""),
    /** Runs one tool call the way OpenCode does: the before hook may refuse it; otherwise the after hook sees the result. */
    call: async (sessionID: string, agent: string, tool: string, input: any, status: "completed" | "error" = "completed") => {
      const event = { tool, input, sessionID, agent, codemode: false, id: `call-${Math.random()}`, messageID: "m" }
      try {
        await toolHooks["execute.before"]?.(event)
      } catch (error) {
        return { refused: String((error as Error).message) }
      }
      await toolHooks["execute.after"]?.({ ...event, status, result: {}, error: {} })
      return { refused: undefined }
    },
  }
}

export const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
export const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] })
export const toolCall = (name: string, input: any) => ({ role: "assistant", content: [{ type: "tool-call", name, input }] })
export const toolResult = (name: string, value: string) => ({ role: "tool", content: [{ type: "tool-result", name, result: { value } }] })
export const SAVANT = { id: "subq-savant-1.4", providerID: "subq" }
export const SMALL = { id: "small-model", providerID: "acme" }
export const MODELS = [
  { ...SAVANT, limit: { context: 4_000_000 } },
  { ...SMALL, limit: { context: 200_000 } },
]
export const contextEvent = (sessionID: string, messages: any[], agent = "build", model: any = SAVANT) => ({ sessionID, agent, messages, system: [] as any[], model })
export const textOf = (message: any): string => message.content.map((p: any) => p.text ?? "").join("")
