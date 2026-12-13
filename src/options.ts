import path from "node:path"
import type { SavantOptions } from "./savant.js"
import type { ClipOptions } from "./store.js"

/** Everything the plugin can be told. Each setting can come from the plugin's options or an environment variable. */
export interface Options {
  /**
   * "memory": record the task, let Savant write hand-overs and answer recall questions (default).
   * "record": only record. "off": do nothing.
   */
  mode: "memory" | "record" | "off"
  /**
   * How agents working on the same task share what they know.
   * "briefing" (default): a subagent starts with a short briefing written by Savant, and agents can post notes.
   * "shared": every agent is also shown what the others did since its last step.
   * "off": agents share nothing.
   */
  swarm: "shared" | "briefing" | "off"
  /** In shared mode, what others' work an agent is shown. "actions" (default): everything except tool results. "all": everything. "auto": "all" on a long window. */
  feed: "all" | "actions" | "auto"
  /** In shared mode, how a subagent starts. "full": the raw log so far. "briefing": Savant's summary. "none". "auto": by window size. */
  catchup: "full" | "briefing" | "none" | "auto"
  /** Refuse a write to a file another agent changed since this agent last read it. */
  guard: boolean
  /** Put a line in the shared log when an agent starts writing a file. */
  announce: boolean
  dir: string
  clip: ClipOptions
  /** Largest history sent to Savant, in characters. */
  maxHistoryChars: number
  /** Most characters one recall with `files` may send: the files and the history together. About 3.5M tokens by default. */
  maxRecallChars: number
  /** Upper bound on one feed delivery, in characters. The window-based limit applies when it is smaller. */
  feedMaxChars: number
  /** Upper bound on a subagent's raw catch-up, in characters. The window-based limit applies when it is smaller. */
  catchupMaxChars: number
  briefingTimeoutMs: number
  /**
   * Tokens per minute that all agents of a task together may send to SubQ. Requests wait their turn instead of
   * being refused. SubQ's own limit was measured at 5.5M a minute, cached tokens included. 0 turns this off.
   */
  tpm: number
  redact: boolean
  redactPatterns: string[]
  savant: SavantOptions
  /** Settings that were given but not understood, reported once in the events file. */
  warnings: string[]
}

/** A window this large is treated as "long context": raw history is shared instead of summaries. */
export const LONG_WINDOW_TOKENS = 900_000
const CHARS_PER_TOKEN = 3.5

export function resolveOptions(raw: Record<string, any> | undefined, env: Record<string, string | undefined>, projectDirectory: string): Options {
  const opts = raw ?? {}
  const warnings: string[] = []
  const pick = <T extends string>(name: string, value: unknown, allowed: readonly T[], fallback: T): T => {
    if (value === undefined || value === null || value === "") return fallback
    const text = String(value).toLowerCase()
    if ((allowed as readonly string[]).includes(text)) return text as T
    warnings.push(`${name}: "${value}" is not one of ${allowed.join(", ")}; using "${fallback}"`)
    return fallback
  }
  const flag = (name: string, value: unknown, fallback: boolean): boolean => {
    if (value === undefined || value === null || value === "") return fallback
    if (typeof value === "boolean") return value
    const text = String(value).toLowerCase()
    if (["true", "1", "on", "yes"].includes(text)) return true
    if (["false", "0", "off", "no"].includes(text)) return false
    warnings.push(`${name}: "${value}" is not true or false; using ${fallback}`)
    return fallback
  }
  const number = (name: string, value: unknown, fallback: number, min = 0): number => {
    if (value === undefined || value === null || value === "") return fallback
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= min) return parsed
    warnings.push(`${name}: "${value}" is not a number of at least ${min}; using ${fallback}`)
    return fallback
  }

  // Earlier versions took true/false for swarm.
  const swarmRaw = env.SAVANT_MEMORY_SWARM ?? opts.swarm
  const swarmText = swarmRaw === true || swarmRaw === "true" ? "briefing" : swarmRaw === false || swarmRaw === "false" ? "off" : swarmRaw
  const swarm = pick("swarm", swarmText, ["shared", "briefing", "off"] as const, "briefing")

  return {
    mode: pick("mode", env.SAVANT_MEMORY_MODE ?? opts.mode, ["memory", "record", "off"] as const, "memory"),
    swarm,
    // "actions" by default: in five-agent runs the full feed was no faster, and every token an agent is shown counts
    // against SubQ's per-minute limit on every later request it makes.
    feed: pick("feed", env.SAVANT_MEMORY_FEED ?? opts.feed, ["all", "actions", "auto"] as const, "actions"),
    catchup: pick("catchup", env.SAVANT_MEMORY_CATCHUP ?? opts.catchup, ["full", "briefing", "none", "auto"] as const, "auto"),
    guard: flag("guard", env.SAVANT_MEMORY_GUARD ?? opts.guard, swarm !== "off"),
    announce: flag("announce", env.SAVANT_MEMORY_ANNOUNCE ?? opts.announce, swarm === "shared"),
    dir: env.SAVANT_MEMORY_DIR ?? opts.dir ?? path.join(projectDirectory, ".opencode", "savant-memory"),
    clip: { head: number("clipHead", opts.clipHead, 2_000), tail: number("clipTail", opts.clipTail, 800) },
    // About 3.3M tokens at ~3.5 chars a token, leaving room under Savant's 4M window for the question and answer.
    maxHistoryChars: number("maxHistoryChars", opts.maxHistoryChars, 11_500_000, 1),
    maxRecallChars: number("maxRecallChars", opts.maxRecallChars, 13_500_000, 1),
    feedMaxChars: number("feedMaxChars", opts.feedMaxChars, 2_000_000, 1),
    catchupMaxChars: number("catchupMaxChars", opts.catchupMaxChars, 6_000_000, 1),
    briefingTimeoutMs: number("briefingTimeoutMs", opts.briefingTimeoutMs, 90_000, 1),
    tpm: number("tpm", env.SAVANT_MEMORY_TPM ?? opts.tpm, 5_000_000),
    redact: flag("redact", env.SAVANT_MEMORY_REDACT ?? opts.redact, true),
    redactPatterns: Array.isArray(opts.redactPatterns) ? opts.redactPatterns.map(String) : [],
    savant: {
      apiKey: env.SUBQ_API_KEY ?? opts.apiKey ?? "",
      baseURL: env.SUBQ_BASE_URL ?? opts.baseURL ?? "https://api.subq.ai/v1",
      model: env.SAVANT_MEMORY_MODEL ?? opts.model ?? "subq-savant-latest",
      maxOutputTokens: number("maxOutputTokens", opts.maxOutputTokens, 16_000, 1),
      timeoutMs: number("timeoutMs", opts.timeoutMs, 300_000, 1),
      retries: opts.retries === undefined ? undefined : number("retries", opts.retries, 5),
      retryDelayMs: opts.retryDelayMs === undefined ? undefined : number("retryDelayMs", opts.retryDelayMs, 15_000),
    },
    warnings,
  }
}

/** Budgets that depend on how much the working model can read at once. An unknown window is treated as 200K tokens. */
export function budgets(options: Options, windowTokens: number | undefined) {
  const window = windowTokens && windowTokens > 0 ? windowTokens : 200_000
  const long = window >= LONG_WINDOW_TOKENS
  return {
    long,
    feed: options.feed === "auto" ? (long ? "all" : "actions") : options.feed,
    catchup: options.catchup === "auto" ? (long ? "full" : "briefing") : options.catchup,
    // One delivery takes at most 15% of the window, a catch-up at most 40%.
    feedMaxChars: Math.floor(Math.min(options.feedMaxChars, window * 0.15 * CHARS_PER_TOKEN)),
    catchupMaxChars: Math.floor(Math.min(options.catchupMaxChars, window * 0.4 * CHARS_PER_TOKEN)),
  } as const
}
