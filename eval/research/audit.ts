/**
 * The whole-corpus audit: Savant reads every document the desk had in ONE request (139 filings and the price files,
 * about 3M tokens) and checks the desk's findings against them. The findings arrive as bare statements, without
 * their quotes or file names, and some have been altered to be false (eval/research/audit_set.py), so the result can
 * be scored: how many altered statements it catches, how many true ones it wrongly doubts, and whether every line it
 * cites is in the document word for word.
 *
 * The documents come first and never change, so the first request reads them and every later one reuses SubQ's cache.
 *   bun eval/research/audit.ts <run folder> <set.json> <out folder> [statements per request, default 44]
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

/**
 * One streamed chat completion. A request this size takes minutes, and a connection that carries no bytes for five
 * minutes was closed on the way (seen here as ECONNRESET), so the answer is read as it is written.
 */
async function chat(opts: { apiKey: string; baseURL: string; model: string; maxOutputTokens: number; timeoutMs: number }, messages: { role: string; content: string }[]) {
  const started = Date.now()
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${opts.baseURL}/chat/completions`, {
      method: "POST",
      signal: AbortSignal.timeout(opts.timeoutMs),
      headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({ model: opts.model, max_tokens: opts.maxOutputTokens, messages, stream: true, stream_options: { include_usage: true } }),
    })
    if (res.status === 429 && attempt < 6) { await res.body?.cancel().catch(() => {}); await Bun.sleep(45_000); continue }
    if (!res.ok) throw new Error(`Savant ${res.status}: ${(await res.text()).slice(0, 400)}`)
    let text = "", usage: any = {}, finish = "", pending = "", firstByte = 0
    const decoder = new TextDecoder()
    for await (const chunk of res.body as any) {
      firstByte ||= Date.now() - started
      pending += decoder.decode(chunk, { stream: true })
      const lines = pending.split("\n")
      pending = lines.pop() ?? ""
      for (const line of lines) {
        if (!line.startsWith("data:")) continue
        const data = line.slice(5).trim()
        if (!data || data === "[DONE]") continue
        try {
          const event = JSON.parse(data)
          text += event.choices?.[0]?.delta?.content ?? ""
          finish = event.choices?.[0]?.finish_reason ?? finish
          if (event.usage) usage = event.usage
        } catch {}
      }
    }
    return { text: text.trim(), ms: Date.now() - started, firstByteMs: firstByte, finish, retried: attempt, usage: { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens } }
  }
}

const [run, setFile, out, per = "44"] = process.argv.slice(2)
if (!run || !setFile || !out) throw new Error("usage: bun eval/research/audit.ts <run folder> <set.json> <out folder> [per request]")
mkdirSync(out, { recursive: true })

function documents(root: string): { file: string; text: string }[] {
  const found: { file: string; text: string }[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = path.join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else found.push({ file: path.relative(root, p), text: readFileSync(p, "utf8") })
    }
  }
  walk(root)
  return found
}

const docs = documents(path.join(run, "corpus"))
const corpus = docs.map((d) => `=== DOCUMENT: ${d.file} ===\n${d.text}`).join("\n\n")
const statements: { sid: string; about: string; date: string; text: string }[] = JSON.parse(readFileSync(setFile, "utf8")).statements

const SYSTEM = `You are auditing the work of a research desk. The first message holds every document the desk had: SEC filings of NVIDIA and nine related companies, and daily price files. Each starts with a line "=== DOCUMENT: <path> ===". Judge only from these documents, never from what you remember about the companies.`

const ask = (batch: typeof statements) => `Below are ${batch.length} statements the desk made. Some are wrong. Check each one against the documents: every figure, date, company and direction in it.

Answer with one JSON object per line and nothing else, in the order given:
{"id": "S001", "verdict": "supported" or "contradicted" or "not_found", "file": "<path of the document that settles it>", "quote": "<one full sentence or table line from that document, copied word for word>", "says": "<only if contradicted: what the document says instead, under 20 words>"}

- supported: the documents say what the statement says.
- contradicted: the documents say something else. Quote the line that shows it.
- not_found: nothing in the documents settles it.

${batch.map((s) => `[${s.sid}] (${s.about}${s.date ? `, ${s.date}` : ""}) ${s.text}`).join("\n")}`

const opts = { apiKey: process.env.SUBQ_API_KEY!, baseURL: (process.env.SUBQ_BASE_URL ?? "https://api.subq.ai/v1").replace(/\/$/, ""), model: "subq-savant-1.4", maxOutputTokens: 40_000, timeoutMs: 1_500_000 }
console.log(JSON.stringify({ documents: docs.length, chars: corpus.length, statements: statements.length, perRequest: Number(per) }))

const log: any[] = []
let lastStart = 0
for (let i = 0, n = 1; i < statements.length; i += Number(per), n++) {
  // One request of this size is more than half of a minute's allowance (5.5M tokens, cached ones included).
  const wait = lastStart + 62_000 - Date.now()
  if (wait > 0) await Bun.sleep(wait)
  lastStart = Date.now()
  const batch = statements.slice(i, i + Number(per))
  try {
    const answer = await chat(opts, [{ role: "system", content: SYSTEM }, { role: "user", content: corpus }, { role: "user", content: ask(batch) }])
    writeFileSync(path.join(out, `answer-${n}.txt`), answer.text)
    const row = { request: n, statements: batch.length, seconds: Math.round(answer.ms / 1000), firstByteSeconds: Math.round(answer.firstByteMs / 1000), promptTokens: answer.usage?.prompt_tokens, cachedTokens: answer.usage?.cached_tokens, outputTokens: answer.usage?.completion_tokens, finish: answer.finish, retried: answer.retried }
    log.push(row)
    console.log(JSON.stringify(row))
  } catch (error) {
    const row = { request: n, statements: batch.length, error: String(error).slice(0, 400) }
    log.push(row)
    console.log(JSON.stringify(row))
  }
  writeFileSync(path.join(out, "requests.json"), JSON.stringify({ documents: docs.length, chars: corpus.length, requests: log }, null, 1))
}
