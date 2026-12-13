// How Savant behaves with very large requests: time to first answer by size, whether the cache holds at that size,
// and whether several agents with large contexts can call at once (a per-minute token limit would show up here).
//   bun probe/big-context-probe.ts [sizes in thousands of tokens, default 500,1000,2000,3000]
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

const key = process.env.SUBQ_API_KEY!
const base = process.env.SUBQ_BASE_URL ?? "https://api.subq.ai/v1"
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
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, max_tokens: 1500, messages }),
      signal: AbortSignal.timeout(600_000),
    })
    const body: any = await res.json().catch(() => ({}))
    const u = body?.usage ?? {}
    const row = { label, status: res.status, seconds: Math.round((Date.now() - t) / 100) / 10, prompt: u.prompt_tokens, cached: u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens, out: u.completion_tokens, answer: (body?.choices?.[0]?.message?.content ?? "").slice(0, 90), err: res.ok ? undefined : JSON.stringify(body).slice(0, 240) }
    console.log(JSON.stringify(row))
    return row
  } catch (e: any) {
    const row = { label, status: 0, seconds: Math.round((Date.now() - t) / 100) / 10, err: String(e?.message ?? e).slice(0, 200) }
    console.log(JSON.stringify(row))
    return row
  }
}

const sizes = (process.argv[2] ?? "500,1000,2000,3000").split(",").map(Number)
const single = process.argv.includes("--single") // one request at a time, a minute apart
const all = corpus(Math.max(...sizes) * 1000 * 3.4 + 1000)
const sys = { role: "system", content: "You answer in one short sentence." }
const nonce = `probe-${Date.now()}-${Math.random().toString(36).slice(2)}`
// A marker hidden two thirds of the way in: answering needs the whole request to have been read.
const marker = (k: number) => `\n// NOTE-${k}: the storage key for this probe is "heron-${k * 7 + 13}-quartz".\n`

for (const k of sizes) {
  const chars = Math.round(k * 1000 * 3.4)
  const cut = Math.round(chars * 0.66)
  const text = `${nonce}-${k}\n` + all.slice(0, cut) + marker(k) + all.slice(cut, chars)
  const ask = (q: string) => [sys, { role: "user", content: text }, { role: "user", content: q }]
  const first = await call(`${k}K first`, ask(`What is the storage key mentioned in NOTE-${k}? Reply with the key only.`))
  if (first.status !== 200) { console.log(JSON.stringify({ label: `${k}K stopped`, reason: "first request failed" })); break }
  if (single) await Bun.sleep(65_000) // stay inside the per-minute token limit
  await call(`${k}K repeat`, ask("Name one Rust trait defined in this code. Reply with the name only."))
  if (single) { await Bun.sleep(65_000); continue }
  const burst = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => call(`${k}K six at once #${i}`, ask(`Name one function whose name starts with the letter ${"abcdef"[i - 1]}. Reply with the name only.`))))
  console.log(JSON.stringify({ label: `${k}K summary`, burstOk: burst.filter((b) => b.status === 200).length, burstSlowest: Math.max(...burst.map((b) => b.seconds)) }))
}
