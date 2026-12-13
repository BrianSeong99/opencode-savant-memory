/**
 * Strips secrets from text before it is written to the log. The log is later sent to SubQ and shown to other
 * agents, so a key that appears in a tool result (a printed `.env`, a curl command, a config file) must not travel
 * with it. This is a best-effort filter for well-known shapes, not a guarantee.
 */
export interface RedactOptions {
  /** Set false to store text exactly as seen. */
  enabled?: boolean
  /** Extra regular expressions (as source strings); every match is replaced. */
  patterns?: readonly string[]
  /** Environment to scan for secret values. Defaults to `process.env`. */
  env?: Record<string, string | undefined>
}

const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|APIKEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL)/i

const RULES: readonly (readonly [kind: string, pattern: RegExp])[] = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ["api-key", /\bsk-[A-Za-z0-9_-]{20,}/g],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g],
  ["github-token", /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g],
  ["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["slack-token", /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["stripe-key", /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g],
  ["npm-token", /\bnpm_[A-Za-z0-9]{36}\b/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
]

/** `Bearer <token>` and `Basic <token>` headers. */
const AUTH_HEADER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{20,}=*/g
/** `scheme://user:password@host`. */
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):([^\s@/]{3,})@/gi
/** `.env`-style lines: an upper-case name that sounds secret, then `=value`. */
const ENV_LINE = /^(\s*(?:export\s+)?[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|APIKEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL)[A-Z0-9_]*\s*=\s*)(["']?)([^\s"']{6,})\2/gm
/** A secret-sounding name assigned a quoted literal that looks like a key: `apiKey: "9f8a7b6c5d4e3f2a1b0c"`. */
const QUOTED_LITERAL = /\b([A-Za-z0-9_]*(?:secret|token|password|passwd|api_?key|private_?key|access_?key)[A-Za-z0-9_]*["']?\s*[:=]\s*)(["'`])([A-Za-z0-9+/_.=-]{16,})\2/gi

export type Redactor = (text: string) => string

export function makeRedactor(options: RedactOptions = {}): Redactor {
  if (options.enabled === false) return (text) => text
  const extra: RegExp[] = []
  for (const source of options.patterns ?? []) {
    try {
      extra.push(new RegExp(source, "g"))
    } catch {
      // An invalid pattern from config is skipped; it must not take the plugin down.
    }
  }
  // Values of secret-sounding environment variables are removed wherever they appear, whatever their shape.
  const env = options.env ?? process.env
  const known = Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && typeof value === "string" && value.length >= 12)
    .map(([, value]) => value as string)
    .sort((a, b) => b.length - a.length)

  return (text) => {
    if (!text) return text
    let out = text
    for (const value of known) if (out.includes(value)) out = out.split(value).join("[redacted:env]")
    for (const [kind, pattern] of RULES) out = out.replace(pattern, `[redacted:${kind}]`)
    out = out.replace(AUTH_HEADER, "$1 [redacted:auth]")
    out = out.replace(URL_PASSWORD, "$1:[redacted:password]@")
    out = out.replace(ENV_LINE, "$1$2[redacted:env]$2")
    out = out.replace(QUOTED_LITERAL, "$1$2[redacted:literal]$2")
    for (const pattern of extra) out = out.replace(pattern, "[redacted:custom]")
    return out
  }
}
