import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { makeRedactor } from "../src/redact"
import { MemoryStore } from "../src/store"

const redact = makeRedactor({ env: {} })
// Built at run time so this file never contains something a secret scanner would flag.
const fake = (prefix: string, n: number) => prefix + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0".repeat(3).slice(0, n)

describe("redaction", () => {
  const cases: [string, string][] = [
    ["OpenAI/SubQ style key", `key is ${fake("sk-proj-", 32)}`],
    ["GitHub token", `token ${fake("ghp_", 36)}`],
    ["GitHub fine-grained token", `${fake("github_pat_", 40)}`],
    ["AWS access key id", "aws AKIAIOSFODNN7EXAMPLE here"],
    ["Slack token", `${fake("xoxb-", 30)}`],
    ["Google API key", `${fake("AIza", 35)}`],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV"],
  ]
  for (const [name, text] of cases)
    test(`removes a ${name}`, () => {
      const out = redact(text)
      expect(out).toContain("[redacted:")
      expect(out).not.toContain(text.split(" ").sort((a, b) => b.length - a.length)[0])
    })

  test("removes a private key block", () => {
    const out = redact("before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----\nafter")
    expect(out).toBe("before\n[redacted:private-key]\nafter")
  })

  test("removes an Authorization header value but keeps the scheme", () => {
    expect(redact('curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"')).toBe('curl -H "Authorization: Bearer [redacted:auth]"')
  })

  test("removes the password from a connection URL but keeps user and host", () => {
    expect(redact("postgres://admin:hunter2secret@db.internal:5432/app")).toBe("postgres://admin:[redacted:password]@db.internal:5432/app")
  })

  test("removes values from .env-style lines and keeps the names", () => {
    const out = redact("PORT=8080\nDATABASE_PASSWORD=correcthorse\nexport STRIPE_SECRET_KEY='whsec_abcdef123456'\nDEBUG=true")
    expect(out).toBe("PORT=8080\nDATABASE_PASSWORD=[redacted:env]\nexport STRIPE_SECRET_KEY='[redacted:env]'\nDEBUG=true")
  })

  test("removes a quoted literal assigned to a secret-sounding name", () => {
    expect(redact('const config = { apiKey: "9f8a7b6c5d4e3f2a1b0c9d8e" }')).toBe('const config = { apiKey: "[redacted:literal]" }')
  })

  test("removes the value of a secret environment variable wherever it appears", () => {
    const withEnv = makeRedactor({ env: { MY_SERVICE_TOKEN: "zzz-unusual-shape-42!", HOME: "/home/someone-long-enough" } })
    expect(withEnv("sent zzz-unusual-shape-42! to /home/someone-long-enough")).toBe("sent [redacted:env] to /home/someone-long-enough")
  })

  test("leaves ordinary code alone", () => {
    const code = [
      "const token = getToken(request)",
      "max_tokens: 16000,",
      "if (password.length < 8) throw new Error('too short')",
      "function hashPassword(password: string) { return bcrypt.hash(password, 10) }",
      'const tokenType = "Bearer"',
      "git commit -m 'rotate api key handling'",
      "sha1: da39a3ee5e6b4b0d3255bfef95601890afd80709",
    ].join("\n")
    expect(redact(code)).toBe(code)
  })

  test("custom patterns are applied, and a broken one is ignored", () => {
    const custom = makeRedactor({ env: {}, patterns: ["ACME-[0-9]{6}", "(unclosed"] })
    expect(custom("ticket ACME-123456 ok")).toBe("ticket [redacted:custom] ok")
  })

  test("can be switched off", () => {
    const off = makeRedactor({ enabled: false })
    const text = `key ${fake("sk-", 30)}`
    expect(off(text)).toBe(text)
  })

  test("a secret in a tool result never reaches the log file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "savant-redact-"))
    const store = new MemoryStore(dir, "root", redact)
    const secret = fake("sk-live-", 40)
    store.add({ role: "tool", content: [{ type: "tool-result", name: "shell", result: { value: `SUBQ_API_KEY=${secret}\nok` } }] }, "s", "build", { head: 2000, tail: 800 })
    store.addNote(`use ${secret} for the demo`, "s", "build")
    const disk = readFileSync(path.join(dir, "root.jsonl"), "utf8")
    expect(disk).not.toContain(secret)
    expect(disk).toContain("[redacted:")
    expect(store.transcript(10_000).text).not.toContain(secret)
  })
})
