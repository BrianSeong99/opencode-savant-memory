/**
 * Keeps every agent of a task under one tokens-per-minute allowance.
 *
 * SubQ counts every token of a request against the minute, cached or not (measured: 5.5M a minute). A single agent
 * rarely notices. Several agents with large contexts do: seven agents holding 800K tokens each use the whole minute
 * with one request apiece, and the server answers the rest with 429. Waiting here, in the order agents asked, is
 * cheaper than failing there and retrying blind.
 */
export class Pacer {
  private spent: { at: number; tokens: number }[] = []
  private line: Promise<unknown> = Promise.resolve()

  constructor(
    /** Tokens allowed in any one window. 0 or less turns pacing off. */
    readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  /** Tokens sent in the window that ends now. */
  used(): number {
    const cutoff = this.now() - this.windowMs
    this.spent = this.spent.filter((s) => s.at > cutoff)
    return this.spent.reduce((total, s) => total + s.tokens, 0)
  }

  /**
   * Resolves when `tokens` more may be sent, and counts them as sent. Returns the milliseconds spent waiting.
   * Callers are let through strictly in the order they asked, so a large request is never starved by small ones.
   * A request larger than the whole allowance goes as soon as the window is empty.
   */
  take(tokens: number): Promise<number> {
    const turn = this.line.then(async () => {
      if (!(this.limit > 0) || !(tokens > 0)) return 0
      const need = Math.min(Math.ceil(tokens), this.limit)
      const started = this.now()
      while (this.used() + need > this.limit) {
        const oldest = this.spent[0]!
        await this.sleep(Math.max(25, oldest.at + this.windowMs - this.now() + 1))
      }
      this.spent.push({ at: this.now(), tokens: need })
      return this.now() - started
    })
    this.line = turn.catch(() => {})
    return turn
  }
}

/** A deliberately high guess at the tokens in a request, from its size in characters. Filings and code run near 3.5 to 4 characters a token. */
export const CHARS_PER_TOKEN_PACING = 3.2

export function estimateTokens(...parts: unknown[]): number {
  let chars = 0
  for (const part of parts) {
    if (part === undefined || part === null) continue
    if (typeof part === "string") chars += part.length
    else
      try {
        chars += JSON.stringify(part)?.length ?? 0
      } catch {
        // A value that cannot be serialised is not sent as text either.
      }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN_PACING)
}

/** True for requests that go to SubQ, the only provider whose allowance this plugin knows. */
export function isSavantModel(model: any): boolean {
  const text = `${model?.providerID ?? ""}/${model?.id ?? model?.modelID ?? ""}`.toLowerCase()
  return text.includes("subq") || text.includes("savant")
}
