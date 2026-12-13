export interface SavantOptions {
  apiKey: string
  baseURL: string
  model: string
  maxOutputTokens: number
  timeoutMs: number
  /** Extra attempts after a 429 (rate limit). Default 5. */
  retries?: number
  /** Base wait between attempts when the server gives no Retry-After. Default 15s, growing each attempt. */
  retryDelayMs?: number
  /** Extra request fields, for example `{ reasoning_effort: "low" }`. */
  extra?: Record<string, unknown>
}

export interface SavantAnswer {
  text: string
  usage?: { prompt_tokens?: number; completion_tokens?: number; cached_tokens?: number }
  ms: number
  /** How many times the request was retried after a rate limit. */
  retried?: number
  /** The provider's finish reason, for diagnostics. */
  finish?: string
}

export const MEMORY_SYSTEM = `You are the long-term memory of a coding agent working on a task.
The message below holds the complete, unedited history of the task so far: every user message, every agent reply, every tool call and its (sometimes trimmed) result, numbered [#n] in order. Subagent work is marked with the subagent's name.
Rules:
- Answer only from this history. Do not guess. If the history does not say, answer "Not in memory."
- Cite the entries you rely on, like [#12] or [#40-#44].
- Prefer the most recent information when entries disagree, and say that they disagree.
- Pay special attention to: what the user asked for or forbade, decisions and their reasons, approaches already tried and why they failed, and work that was later undone.
- Be concise and concrete: file paths, function names, commands, error messages.`

/**
 * One chat completion against an OpenAI-compatible endpoint (SubQ). A 429 is retried with backoff: SubQ limits tokens
 * per minute, and one request over a large history can use most of a minute's allowance even when it is cached.
 */
export async function chat(opts: SavantOptions, messages: { role: string; content: string }[]): Promise<SavantAnswer> {
  const started = Date.now()
  const retries = opts.retries ?? 5
  // Savant's reasoning counts against max_tokens, and a hard question can come back with no answer text at all.
  let maxTokens = opts.maxOutputTokens
  let grown = false
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
    try {
      const res = await fetch(`${opts.baseURL.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        signal: controller.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
        body: JSON.stringify({ model: opts.model, max_tokens: maxTokens, messages, ...opts.extra }),
      })
      if (res.status === 429 && attempt < retries) {
        const after = Number(res.headers.get("retry-after"))
        const wait = Number.isFinite(after) && after > 0 ? after * 1000 : (opts.retryDelayMs ?? 15_000) * (attempt + 1)
        await res.body?.cancel().catch(() => {})
        await new Promise((resolve) => setTimeout(resolve, wait))
        continue
      }
      const body: any = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(`Savant ${res.status}: ${JSON.stringify(body).slice(0, 500)}`)
      const text: string = (body?.choices?.[0]?.message?.content ?? "").trim()
      // Empty text happens two ways: the allowance ran out while reasoning ("length"), or the model stopped after
      // reasoning without writing an answer ("stop"). Either way, try once more; give more room if it ran out.
      if (!text && !grown) {
        grown = true
        if (body?.choices?.[0]?.finish_reason === "length") maxTokens = Math.min(maxTokens * 4, 64_000)
        continue
      }
      const u = body?.usage ?? {}
      return {
        text,
        usage: {
          prompt_tokens: u.prompt_tokens,
          completion_tokens: u.completion_tokens,
          cached_tokens: u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens,
        },
        ms: Date.now() - started,
        retried: attempt,
        finish: body?.choices?.[0]?.finish_reason,
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * Asks Savant a question about the history. The system prompt and the history come first and stay byte-identical
 * between calls (the history only grows at the end), so repeated questions reuse Savant's prompt cache.
 */
export function askSavant(opts: SavantOptions, history: string, question: string): Promise<SavantAnswer> {
  return chat(opts, [
    { role: "system", content: MEMORY_SYSTEM },
    { role: "user", content: `<history>\n${history}\n</history>` },
    { role: "user", content: question },
  ])
}

export const DOCUMENTS_RULES = `
The first message holds documents from the project, each under a line "=== DOCUMENT: <path> ===". For anything those documents settle, answer from them and not from what you remember, and quote the line you rely on together with its path.`

/**
 * Like askSavant, with whole project files in view as well. The documents come first: they are the large part and do
 * not change while the history grows, so later questions over the same files reuse SubQ's cache for all of them.
 */
export function askSavantWithDocuments(opts: SavantOptions, documents: string, history: string, question: string): Promise<SavantAnswer> {
  return chat(opts, [
    { role: "system", content: MEMORY_SYSTEM + DOCUMENTS_RULES },
    { role: "user", content: `<documents>\n${documents}\n</documents>` },
    { role: "user", content: `<history>\n${history}\n</history>` },
    { role: "user", content: question },
  ])
}
