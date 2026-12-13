// Probes how Savant's prompt cache and rate limit behave, to pick the request layout for shared mode.
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

const key = process.env.SUBQ_API_KEY!
const base = "https://api.subq.ai/v1"
const model = "subq-savant-1.4"

function corpus(chars: number): string {
  const out: string[] = []
  let n = 0
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (n >= chars) return
      const p = path.join(dir, name)
      const s = statSync(p)
      if (s.isDirectory()) { if (!name.startsWith(".") && name !== "target") walk(p) }
      else if (name.endsWith(".rs")) { const t = readFileSync(p, "utf8"); out.push(`// ${p}\n${t}`); n += t.length }
    }
  }
  walk(process.env.CORPUS ?? "./corpus/miden-vm")
  return out.join("\n").slice(0, chars)
}

async function call(label: string, messages: any[]) {
  const t = Date.now()
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, max_tokens: 2000, messages }),
  })
  const body: any = await res.json().catch(() => ({}))
  const u = body?.usage ?? {}
  const rl: Record<string, string> = {}
  res.headers.forEach((v, k) => { if (/ratelimit|retry-after|x-cache|request-id/i.test(k)) rl[k] = v })
  console.log(JSON.stringify({ label, status: res.status, ms: Date.now() - t, prompt: u.prompt_tokens, cached: u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens, out: u.completion_tokens, rl, err: res.ok ? undefined : JSON.stringify(body).slice(0, 200) }))
  return body
}

const nonce = `run-${Date.now()}-${Math.random().toString(36).slice(2)}`
const all = corpus(460_000)
const X = `${nonce}\n${all.slice(0, 350_000)}`
const Y = all.slice(350_000, 380_000)
const Z = all.slice(380_000, 410_000)
const sys = { role: "system", content: "You answer in one short sentence." }
const q = (s: string) => ({ role: "user", content: `${s} Reply with one short sentence.` })

await call("1 first: X", [sys, { role: "user", content: X }, q("How many files did you see?")])
await call("2 same X, new question", [sys, { role: "user", content: X }, q("Name one function.")])
await call("3 X+Y inside the same message", [sys, { role: "user", content: X + Y }, q("Name one struct.")])
await call("4 X, then Y as a new message", [sys, { role: "user", content: X }, { role: "user", content: Y }, q("Name one trait.")])
await call("5 X, Y, then Z as a new message", [sys, { role: "user", content: X }, { role: "user", content: Y }, { role: "user", content: Z }, q("Name one enum.")])
await call("6 X, assistant turn, Y", [sys, { role: "user", content: X }, { role: "assistant", content: "Noted." }, { role: "user", content: Y }, q("Name one module.")])
await call("7 different system, same X", [{ role: "system", content: "You are terse." }, { role: "user", content: X }, q("Name one macro.")])
await call("8 short message before X", [sys, { role: "user", content: "Task: tidy the parser." }, { role: "user", content: X }, q("Name one constant.")])
await call("9 change in the middle of X", [sys, { role: "user", content: X.slice(0, 175_000) + "CHANGED" + X.slice(175_000) }, q("Name one test.")])
