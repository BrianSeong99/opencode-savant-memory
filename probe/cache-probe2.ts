import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
const key = process.env.SUBQ_API_KEY!
const base = "https://api.subq.ai/v1", model = "subq-savant-1.4"
function corpus(chars: number): string {
  const out: string[] = []; let n = 0
  const walk = (dir: string) => { for (const name of readdirSync(dir).sort()) { if (n >= chars) return; const p = path.join(dir, name); const s = statSync(p)
    if (s.isDirectory()) { if (!name.startsWith(".") && name !== "target") walk(p) } else if (name.endsWith(".rs")) { const t = readFileSync(p, "utf8"); out.push(`// ${p}\n${t}`); n += t.length } } }
  walk(process.env.CORPUS ?? "./corpus/miden-vm"); return out.join("\n").slice(0, chars)
}
async function call(label: string, messages: any[]) {
  const t = Date.now()
  const res = await fetch(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify({ model, max_tokens: 1500, messages }) })
  const body: any = await res.json().catch(() => ({})); const u = body?.usage ?? {}
  console.log(JSON.stringify({ label, status: res.status, ms: Date.now() - t, prompt: u.prompt_tokens, cached: u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens }))
}
const mode = process.argv[2]
const all = corpus(700_000)
const sys = { role: "system", content: "You answer in one short sentence." }
const q = (s: string) => ({ role: "user", content: `${s} One short sentence.` })
const U = (s: string) => ({ role: "user", content: s })
if (mode === "grow") {
  const nonce = `grow-${Date.now()}-${Math.random().toString(36).slice(2)}\n`
  const X = nonce + all.slice(0, 300_000)
  await call("A1 X", [sys, U(X), q("Name one function.")])
  await call("A2 X again", [sys, U(X), q("Name one struct.")])
  await call("A3 X + 2K chars in same message", [sys, U(X + all.slice(300_000, 302_000)), q("Name one trait.")])
  await call("A4 X + 2K again (now cached whole?)", [sys, U(X + all.slice(300_000, 302_000)), q("Name one enum.")])
  await call("A5 X + 60K chars in same message", [sys, U(X + all.slice(300_000, 360_000)), q("Name one module.")])
  await call("A6 X with last 2K chars removed", [sys, U(X.slice(0, -2000)), q("Name one macro.")])
  // Chunked: the same text split into separate messages, then grown by adding a message.
  const n2 = `chunk-${Date.now()}-${Math.random().toString(36).slice(2)}\n`
  const c = [n2 + all.slice(0, 100_000), all.slice(100_000, 200_000), all.slice(200_000, 300_000), all.slice(300_000, 400_000), all.slice(400_000, 500_000)]
  await call("B1 three chunks", [sys, U(c[0]), U(c[1]), U(c[2]), q("Name one function.")])
  await call("B2 four chunks", [sys, U(c[0]), U(c[1]), U(c[2]), U(c[3]), q("Name one struct.")])
  await call("B3 five chunks", [sys, U(c[0]), U(c[1]), U(c[2]), U(c[3]), U(c[4]), q("Name one trait.")])
  await call("B4 five chunks, third one edited at its end", [sys, U(c[0]), U(c[1]), U(c[2] + "\nextra line"), U(c[3]), U(c[4]), q("Name one enum.")])
  await call("B5 system grows at the end", [{ role: "system", content: sys.content + "\nBe polite." }, U(c[0]), U(c[1]), q("Name one module.")])
  await call("B6 two system messages, second is new", [sys, { role: "system", content: "Shared log follows." }, U(c[0]), U(c[1]), q("Name one macro.")])
  // Parallel: do simultaneous first requests share the cache?
  const n3 = `par-${Date.now()}-${Math.random().toString(36).slice(2)}\n`
  const P = n3 + all.slice(0, 300_000)
  await Promise.all([1, 2, 3].map((i) => call(`C${i} parallel first request, same prefix`, [sys, U(P), q(`Name function number ${i}.`)])))
} else if (mode === "ttl") {
  const nonce = `ttl-${Date.now()}-${Math.random().toString(36).slice(2)}\n`
  const X = nonce + all.slice(0, 200_000)
  await call("T0 first", [sys, U(X), q("Name one function.")])
  let elapsed = 0
  for (const wait of [60, 120, 300, 600]) {
    await new Promise((r) => setTimeout(r, wait * 1000)); elapsed += wait
    await call(`T after ${wait}s idle (total ${elapsed}s)`, [sys, U(X), q(`Name one thing, attempt ${elapsed}.`)])
  }
}
