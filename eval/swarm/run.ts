/**
 * Runs the shared-context test in real OpenCode.
 *
 *   bun eval/swarm/run.ts --arms isolated,shared --tasks codec,stats --repeats 1 --concurrency 3 --label pilot
 *
 * For every task and arm it makes a fresh project folder, starts OpenCode with a coordinator prompt that launches
 * two subagents at once, waits for it to finish, then drops the hidden check into the folder and runs it.
 * The only difference between arms is the plugin's mode:
 *   isolated  the plugin only records (OpenCode behaves as it does without it)
 *   briefing  subagents start with a Savant briefing, notes, write guard (the plugin's default)
 *   shared    every agent also sees the others' work as it happens, and writes are announced
 */
import { spawn } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Database } from "bun:sqlite"
import { DESK } from "./desk"
import { REGISTRY } from "./registry"
import { RESEARCH } from "./research"
import { DOCSDESK, DOCSDESK_EX } from "./docsdesk"
import { SHOP } from "./shop"
import { COORDINATOR, TASKS, type SwarmTask } from "./tasks"

const args = new Map<string, string>()
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1] ?? "")
const label = args.get("label") ?? `run-${Date.now()}`
const arms = (args.get("arms") ?? "isolated,shared").split(",")
const wanted = args.get("tasks")?.split(",")
const repeats = Number(args.get("repeats") ?? 1)
const concurrency = Number(args.get("concurrency") ?? 3)
const model = args.get("model") ?? "subq/subq-savant-1.4"
const timeoutMs = Number(args.get("timeout") ?? 480) * 1000
const base = args.get("out") ?? process.env.SWARM_RUNS ?? "/tmp/swarm-runs"
const repo = path.resolve(import.meta.dir, "..", "..")

const ARM_ENV: Record<string, Record<string, string>> = {
  isolated: { SAVANT_MEMORY_MODE: "record" },
  briefing: { SAVANT_MEMORY_MODE: "memory", SAVANT_MEMORY_SWARM: "briefing" },
  shared: { SAVANT_MEMORY_MODE: "memory", SAVANT_MEMORY_SWARM: "shared", SAVANT_MEMORY_FEED: "all" },
  // The feed without tool results: what the others said, called and wrote, not what they read.
  "shared-actions": { SAVANT_MEMORY_MODE: "memory", SAVANT_MEMORY_SWARM: "shared", SAVANT_MEMORY_FEED: "actions" },
  // No plugin help. The coordinator writes the interfaces first, then starts isolated workers.
  planfirst: { SAVANT_MEMORY_MODE: "record" },
  // Only the write guard: no sharing of any kind.
  "guard-only": { SAVANT_MEMORY_MODE: "memory", SAVANT_MEMORY_SWARM: "off", SAVANT_MEMORY_GUARD: "true" },
  // Shared feed without the write guard and announcements, to see which part does the work.
  "feed-only": { SAVANT_MEMORY_MODE: "memory", SAVANT_MEMORY_SWARM: "shared", SAVANT_MEMORY_FEED: "all", SAVANT_MEMORY_GUARD: "false", SAVANT_MEMORY_ANNOUNCE: "false" },
}

function sh(command: string, argv: string[], options: { cwd: string; env?: Record<string, string>; timeoutMs: number }) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    const child = spawn(command, argv, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    child.stdout.on("data", (d) => (stdout += d))
    child.stderr.on("data", (d) => (stderr += d))
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, options.timeoutMs)
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: stderr + String(error), timedOut })
    })
  })
}

const jsonl = (file: string): any[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
          try {
            return [JSON.parse(line)]
          } catch {
            return []
          }
        })
    : []

/** Token totals for every session OpenCode ran in a folder (the coordinator and its subagents), from its own database. */
function usage(dir: string) {
  try {
    const db = new Database(path.join(os.homedir(), ".local", "share", "opencode", "opencode.db"), { readonly: true })
    const rows = db
      .query("select cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read from session_v2 where directory = ?")
      .all(dir) as any[]
    const sum = (key: string) => rows.reduce((total, row) => total + (row[key] ?? 0), 0)
    // The largest single request any agent made: how much it had to hold in view at once.
    let peak = 0
    // Work done, and how fast SubQ was generating while it was done. The speed differs by a factor of two from run
    // to run, so seconds alone do not compare two runs; steps and generated tokens do.
    let steps = 0
    let generated = 0
    const speeds: number[] = []
    for (const message of db.query("select m.data as data from session_message m join session_v2 s on s.id = m.session_id where s.directory = ? and m.type = 'assistant'").all(dir) as any[]) {
      try {
        const data = JSON.parse(message.data)
        const tokens = data.tokens
        peak = Math.max(peak, (tokens?.input ?? 0) + (tokens?.cache?.read ?? 0))
        const made = (tokens?.output ?? 0) + (tokens?.reasoning ?? 0)
        steps += 1
        generated += made
        const seconds = ((data.time?.streamed ?? 0) - (data.time?.firstToken ?? 0)) / 1000
        if (seconds > 2 && made > 200) speeds.push(made / seconds)
      } catch {}
    }
    speeds.sort((x, y) => x - y)
    const tokensPerSecond = speeds.length ? Math.round(speeds[Math.floor(speeds.length / 2)]!) : 0
    const fresh = sum("tokens_input")
    const cached = sum("tokens_cache_read")
    db.close()
    return { sessions: rows.length, peakContext: peak, steps, generated, tokensPerSecond, inputFresh: fresh, inputCached: cached, cachedShare: fresh + cached ? Number((cached / (fresh + cached)).toFixed(3)) : 0, output: sum("tokens_output") + sum("tokens_reasoning"), cost: Number(sum("cost").toFixed(5)) }
  } catch (error) {
    return { sessions: 0, peakContext: 0, steps: 0, generated: 0, tokensPerSecond: 0, inputFresh: 0, inputCached: 0, cachedShare: 0, output: 0, cost: 0, error: String(error).slice(0, 120) }
  }
}

async function runOne(task: SwarmTask, arm: string, rep: number) {
  const dir = path.join(base, label, `${task.id}-${arm}-${rep}`)
  mkdirSync(path.join(dir, ".opencode", "plugins"), { recursive: true })
  for (const [name, content] of Object.entries(task.files ?? {})) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    writeFileSync(path.join(dir, name), content)
  }
  for (const [dest, from] of Object.entries(task.dirs ?? {})) cpSync(from, path.join(dir, dest), { recursive: true })
  writeFileSync(path.join(dir, ".gitignore"), ".opencode/\n")
  symlinkSync(repo, path.join(dir, ".opencode", "plugins", "savant-memory"))
  await sh("git", ["init", "-q"], { cwd: dir, timeoutMs: 20_000 })
  await sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start"], { cwd: dir, timeoutMs: 20_000 })

  const started = Date.now()
  const run = await sh("opencode", ["run", "--standalone", "--auto", "--format", "json", "-m", model, COORDINATOR(task, arm === "planfirst")], {
    cwd: dir,
    env: ARM_ENV[arm],
    timeoutMs,
  })
  const seconds = Math.round((Date.now() - started) / 1000)
  writeFileSync(path.join(dir, ".opencode", "run.jsonl"), run.stdout)
  writeFileSync(path.join(dir, ".opencode", "run.err"), run.stderr)

  // The check goes in only now, so neither agent could have read it.
  for (const [dest, from] of Object.entries(task.check.dirs ?? {})) cpSync(from, path.join(dir, dest), { recursive: true })
  writeFileSync(path.join(dir, task.check.file), task.check.content)
  const [command, ...rest] = task.check.command.split(" ")
  const check = await sh(command, rest, { cwd: dir, timeoutMs: 90_000 })

  // What happened, from the plugin's own files.
  const mem = path.join(dir, ".opencode", "savant-memory")
  const files = existsSync(mem) ? readdirSync(mem) : []
  const log = files.filter((f) => f.endsWith(".jsonl") && !/\.(events|feed|files)\.jsonl$/.test(f)).flatMap((f) => jsonl(path.join(mem, f))).filter((r) => r.kind !== "seen")
  const events = files.filter((f) => f.endsWith(".events.jsonl")).flatMap((f) => jsonl(path.join(mem, f)))
  const bySession = new Map<string, { first: number; last: number; agent: string }>()
  for (const row of log) {
    const s = bySession.get(row.session) ?? { first: row.t, last: row.t, agent: row.agent }
    s.first = Math.min(s.first, row.t)
    s.last = Math.max(s.last, row.t)
    bySession.set(row.session, s)
  }
  const subs = [...bySession.values()].filter((s) => s.agent !== "build").sort((x, y) => x.first - y.first)
  // Seconds during which every subagent was at work at once.
  const expected = task.prompts?.length ?? 2
  const overlap = subs.length >= 2 ? Math.round((Math.min(...subs.map((s) => s.last)) - Math.max(...subs.map((s) => s.first))) / 1000) : null
  const score = /SCORE (\d+)\/(\d+)/.exec(check.stdout)
  const main = jsonl(path.join(dir, ".opencode", "run.jsonl"))
  const spawned = main.filter((e) => e.type === "tool_use" && e.part?.tool === "subagent").length
  const mainWrote = main.filter((e) => e.type === "tool_use" && ["write", "edit", "patch", "shell"].includes(e.part?.tool)).length
  const count = (type: string) => events.filter((e) => e.type === type).length
  const result = {
    task: task.id,
    arm,
    rep,
    pass: check.code === 0,
    score: score ? `${score[1]}/${score[2]}` : undefined,
    expectedSubagents: expected,
    seconds,
    timedOut: run.timedOut,
    exit: run.code,
    subagents: subs.length,
    spawned,
    overlapSeconds: overlap,
    mainWrote,
    entries: log.length,
    intents: log.filter((r) => r.role === "intent").length,
    notes: log.filter((r) => r.role === "note").length,
    feeds: count("feed"),
    catchups: count("catchup"),
    briefings: count("briefing"),
    refused: count("guard-refused"),
    recalls: count("recall"),
    usage: usage(dir),
    errors: events.filter((e) => e.type === "error").map((e) => `${e.where}: ${String(e.error).slice(0, 160)}`),
    checkOutput: (check.stdout + check.stderr).trim().slice(-500),
    dir,
  }
  console.log(JSON.stringify({ ...result, checkOutput: result.pass ? "ok" : result.checkOutput.slice(-240) }))
  return result
}

const tasks = [...TASKS, SHOP, DESK, REGISTRY, RESEARCH, DOCSDESK, DOCSDESK_EX].filter((t) => (wanted ? wanted.includes(t.id) : !t.big))
const queue: (() => Promise<any>)[] = []
for (let rep = 1; rep <= repeats; rep++) for (const task of tasks) for (const arm of arms) queue.push(() => runOne(task, arm, rep))
// --shuffle <seed>: run in a fixed random order, so no mode always goes first.
if (args.has("shuffle")) {
  let state = Number(args.get("shuffle")) || 1
  const rand = () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  for (let i = queue.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[queue[i], queue[j]] = [queue[j], queue[i]]
  }
}
const results: any[] = []
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) results.push(await job())
  }),
)

const summary: Record<string, { pass: number; total: number; valid: number; validPass: number; seconds: number; cost: number; inputTokens: number }> = {}
for (const r of results) {
  const s = (summary[r.arm] ??= { pass: 0, total: 0, valid: 0, validPass: 0, seconds: 0, cost: 0, inputTokens: 0 })
  s.total++
  s.seconds += r.seconds
  s.cost = Number((s.cost + r.usage.cost).toFixed(5))
  s.inputTokens += r.usage.inputFresh + r.usage.inputCached
  if (r.pass) s.pass++
  // A run only tests anything if two subagents really worked at the same time and the coordinator kept its hands off.
  if (r.subagents >= r.expectedSubagents && (r.overlapSeconds ?? 0) > 0 && r.mainWrote <= (r.arm === "planfirst" ? 3 : 0) && !r.timedOut) {
    s.valid++
    if (r.pass) s.validPass++
  }
}
mkdirSync(path.join(repo, "results"), { recursive: true })
const out = path.join(repo, "results", `swarm-${label}.json`)
writeFileSync(out, JSON.stringify({ label, model, arms, repeats, when: new Date().toISOString(), summary, results }, null, 2))
console.log("SUMMARY", JSON.stringify(summary), "→", out)
