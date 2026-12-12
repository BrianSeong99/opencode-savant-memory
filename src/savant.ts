export interface SavantOptions {
  apiKey: string
  baseURL: string
  model: string
  maxOutputTokens: number
  timeoutMs: number
}

export interface SavantAnswer {
  text: string
  usage?: { prompt_tokens?: number; completion_tokens?: number; cached_tokens?: number }
  ms: number
}

const MEMORY_SYSTEM = `You are the long-term memory of a coding agent working on a task.
The message below holds the complete, unedited history of the task so far: every user message, every agent reply, every tool call and its (sometimes trimmed) result, numbered [#n] in order. Subagent work is marked with the subagent's name.
Rules:
- Answer only from this history. Do not guess. If the history does not say, answer "Not in memory."
- Cite the entries you rely on, like [#12] or [#40-#44].
- Prefer the most recent information when entries disagree, and say that they disagree.
- Pay special attention to: what the user asked for or forbade, decisions and their reasons, approaches already tried and why they failed, and work that was later undone.
- Be concise and concrete: file paths, function names, commands, error messages.`

/**
 * Asks Savant a question about the history. The system prompt and the history come first and stay byte-identical
 * between calls (the history only grows at the end), so repeated questions reuse Savant's prompt cache.
 */
export async function askSavant(opts: SavantOptions, history: string, question: string): Promise<SavantAnswer> {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
  try {
    const res = await fetch(`${opts.baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({
        model: opts.model,
        max_tokens: opts.maxOutputTokens,
        messages: [
          { role: "system", content: MEMORY_SYSTEM },
          { role: "user", content: `<history>\n${history}\n</history>` },
          { role: "user", content: question },
        ],
      }),
    })
    const body: any = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`Savant ${res.status}: ${JSON.stringify(body).slice(0, 500)}`)
    const text: string = body?.choices?.[0]?.message?.content ?? ""
    const u = body?.usage ?? {}
    return {
      text: text.trim(),
      usage: {
        prompt_tokens: u.prompt_tokens,
        completion_tokens: u.completion_tokens,
        cached_tokens: u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens,
      },
      ms: Date.now() - started,
    }
  } finally {
    clearTimeout(timer)
  }
}
