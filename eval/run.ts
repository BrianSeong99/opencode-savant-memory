/**
 * Real-Savant evaluation.
 *
 *   bun eval/run.ts --sizes 100k,1m --arms memory,baseline,rag --label v2
 *
 * For each history size it builds a long, realistic coding session with planted facts, then compares three ways of
 * answering the same questions with the same model (Savant):
 *   memory   — Savant reads the full log in one request (this plugin). Also scores the hand-over note.
 *   baseline — OpenCode's own compaction, simulated with its real prompts: a checkpoint is rewritten every window of
 *              history ("summary of a summary"); questions are answered from the last checkpoint plus the recent tail,
 *              which is what the agent would actually hold.
 *   rag      — a short-context model with retrieval: BM25 over the log entries, top hits up to a token budget.
 * Results go to results/<date>-<label>.json and a table is printed.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { MemoryStore, renderMessage } from "../src/store"
import { askSavant, chat, type SavantOptions } from "../src/savant"
import { HANDOVER_QUESTION } from "../src/prompts"
import { filler, plants, type Probe } from "./scenario"
import { denseFacts, plantsHard } from "./scenario-hard"
import { plantsUnflagged } from "./scenario-unflagged"
import { FIRST, UPDATE } from "./opencode-prompts"

const arg = (name: string, def?: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? (process.argv[i + 1] ?? "true") : def
}
const parseSize = (s: string) => Math.round(parseFloat(s) * (s.endsWith("m") ? 1e6 : s.endsWith("k") ? 1e3 : 1))
const sizes = (arg("sizes", "100k") as string).split(",").map(parseSize)
const label = arg("label", "run") as string
const suite = arg("suite", "basic") as string
const arms = new Set((arg("arms", "memory") as string).split(","))
const ragBudgets = (arg("rag", "8k,64k") as string).split(",").map(parseSize)
const CHARS_PER_TOKEN = 3.6 // measured: 3,563,526 chars = 992,795 Savant prompt tokens
const WINDOW_TOKENS = parseSize(arg("window", "200k") as string) // the working agent's window in the baseline
const KEEP_TOKENS = 15_000 // OpenCode keeps about this much recent history verbatim
const clip = { head: 2000, tail: 800 }

const savant: SavantOptions = {
  apiKey: process.env.SUBQ_API_KEY ?? "",
  baseURL: process.env.SUBQ_BASE_URL ?? "https://api.subq.ai/v1",
  model: process.env.SAVANT_MEMORY_MODEL ?? "subq-savant-latest",
  maxOutputTokens: 16_000,
  timeoutMs: 600_000,
  retries: 12,
  retryDelayMs: 20_000,
  extra: arg("effort") ? { reasoning_effort: arg("effort") } : undefined,
}

/** Citations like [#16] are removed before scoring so their numbers cannot match an expected answer. */
const plain = (text: string) => text.replace(/\[#[^\]]*\]/g, "")

function score(p: Probe, answer: string) {
  const a = plain(answer)
  const missing = p.must.filter((r) => !r.test(a)).map(String)
  const forbidden = (p.mustNot ?? []).filter((r) => r.test(a)).map(String)
  const named = p.items ? p.items.filter((r) => r.test(a)).length : undefined
  const enough = p.items ? named! >= (p.need ?? p.items.length) : true
  return { pass: missing.length === 0 && forbidden.length === 0 && enough, missing, forbidden, named, of: p.items?.length }
}

function buildHistory(targetTokens: number, seed = 7) {
  const dir = mkdtempSync(path.join(tmpdir(), "savant-eval-"))
  const store = new MemoryStore(dir, "root")
  const planted: any = suite === "hard" ? plantsHard() : suite === "unflagged" ? plantsUnflagged() : plants()
  const { steps, probes } = planted
  const pending = [...steps].sort((a, b) => a.at - b.at)
  const next = filler(process.env.CORPUS ?? "/home/claude/corpus/miden-vm", seed)()
  const targetChars = targetTokens * CHARS_PER_TOKEN
  let chars = 0
  const add = (msgs: any[], session = "root", agent = "build") => {
    for (const m of msgs) {
      if (store.add(m, session, agent, clip)) chars += renderMessage(m, clip).length + 24
    }
  }
  while (chars < targetChars || pending.length) {
    while (pending.length && chars >= pending[0].at * targetChars) {
      const s = pending.shift()!
      add(s.messages, s.session ?? "root", s.agent ?? "build")
    }
    if (chars >= targetChars && !pending.length) break
    add(next.next().value as any[])
  }
  return { store, probes: probes as Probe[], handoverChecks: planted.handoverChecks as { id: string; re: RegExp }[] | undefined }
}

async function ask(arm: string, context: string, probes: Probe[]) {
  const rows = []
  for (const p of probes) {
    const a = await askSavant(savant, context, p.question)
    rows.push({ id: p.id, category: p.category, ...score(p, a.text), ms: a.ms, retried: a.retried, usage: a.usage, answer: a.text })
    console.log(
      `  ${arm.padEnd(9)} ${p.id.padEnd(20)} ${rows.at(-1)!.pass ? "PASS" : "fail"}${rows.at(-1)!.of ? ` (${rows.at(-1)!.named}/${rows.at(-1)!.of})` : ""} ${a.ms}ms cached=${a.usage?.cached_tokens}/${a.usage?.prompt_tokens}${a.retried ? ` retried=${a.retried}` : ""}`,
    )
  }
  return rows
}

async function memoryArm(history: string, probes: Probe[]) {
  const rows = await ask("memory", history, probes)
  if (process.argv.includes("--no-handover")) return { rows, handover: "", handoverMs: 0, handoverUsage: undefined }
  const h = await askSavant({ ...savant, maxOutputTokens: 32_000 }, history, HANDOVER_QUESTION("build"))
  return { rows, handover: h.text, handoverMs: h.ms, handoverUsage: h.usage }
}

/** OpenCode-style compaction: rolling checkpoint rewritten every window. Returns what the agent would hold at the end. */
async function compactLikeOpenCode(history: string) {
  const windowChars = WINDOW_TOKENS * CHARS_PER_TOKEN
  const keepChars = KEEP_TOKENS * CHARS_PER_TOKEN
  let checkpoint = ""
  let pos = 0
  const calls: any[] = []
  // Each round: the window holds the previous checkpoint plus new history until it is 85% full.
  while (history.length - pos > keepChars) {
    const room = Math.floor(windowChars * 0.85) - checkpoint.length
    const end = Math.min(history.length - keepChars, pos + room)
    if (end <= pos) break
    const chunk = history.slice(pos, end)
    const conversation = checkpoint
      ? `<conversation-checkpoint>\n<summary>\n${checkpoint}\n</summary>\n</conversation-checkpoint>\n\n${chunk}`
      : chunk
    // OpenCode gives a summary at least 32K tokens of output room (SUMMARY_OUTPUT_FLOOR). An empty summary is a
    // failed compaction, which OpenCode would attempt again, so the baseline gets up to three tries.
    let r = await chat({ ...savant, maxOutputTokens: 32_000 }, [
      { role: "user", content: conversation },
      { role: "user", content: checkpoint ? UPDATE : FIRST },
    ])
    for (let tries = 1; !r.text && tries < 3; tries++) {
      console.log(`  baseline  compaction came back empty (finish=${r.finish}, out=${r.usage?.completion_tokens}); retrying`)
      r = await chat({ ...savant, maxOutputTokens: 32_000 }, [
        { role: "user", content: conversation },
        { role: "user", content: checkpoint ? UPDATE : FIRST },
      ])
    }
    calls.push({ ms: r.ms, usage: r.usage, chars: r.text.length })
    if (!r.text) throw new Error("baseline compaction returned an empty summary three times")
    checkpoint = r.text
    pos = end
    console.log(`  baseline  compaction ${calls.length}: ${((pos / history.length) * 100).toFixed(0)}% of history, ${r.ms}ms, checkpoint ${r.text.length} chars`)
  }
  return { checkpoint, tail: history.slice(pos), calls }
}

async function baselineArm(history: string, probes: Probe[]) {
  const c = await compactLikeOpenCode(history)
  const rows = await ask("baseline", `${c.checkpoint}\n\n--- recent history ---\n${c.tail}`, probes)
  return { rows, handover: c.checkpoint, compactions: c.calls }
}

/** BM25 over log entries; returns the best entries that fit the budget, in their original order. */
function retriever(history: string) {
  const entries = history.split(/\n(?=\[#\d+\] )/)
  const tok = (s: string) => s.toLowerCase().match(/[a-z0-9_]+/g) ?? []
  const docs = entries.map(tok)
  const df = new Map<string, number>()
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1)
  const avg = docs.reduce((a, d) => a + d.length, 0) / docs.length
  const tfs = docs.map((d) => {
    const m = new Map<string, number>()
    for (const t of d) m.set(t, (m.get(t) ?? 0) + 1)
    return m
  })
  return (query: string, budgetChars: number) => {
    const q = [...new Set(tok(query))]
    const scored = docs.map((d, i) => {
      let s = 0
      for (const t of q) {
        const f = tfs[i].get(t)
        if (!f) continue
        const idf = Math.log(1 + (docs.length - df.get(t)! + 0.5) / (df.get(t)! + 0.5))
        s += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * d.length) / avg))
      }
      return { i, s }
    })
    scored.sort((a, b) => b.s - a.s)
    const picked: number[] = []
    let used = 0
    for (const { i, s } of scored) {
      if (s <= 0 || used + entries[i].length > budgetChars) continue
      picked.push(i)
      used += entries[i].length
    }
    return picked.sort((a, b) => a - b).map((i) => entries[i]).join("\n")
  }
}

async function ragArm(history: string, probes: Probe[], budgetTokens: number) {
  const retrieve = retriever(history)
  const rows = []
  for (const p of probes) {
    const context = retrieve(p.question, budgetTokens * CHARS_PER_TOKEN)
    const a = await askSavant(savant, context, p.question)
    rows.push({ id: p.id, category: p.category, ...score(p, a.text), ms: a.ms, usage: a.usage, answer: a.text })
    console.log(`  rag-${String(budgetTokens / 1000)}k`.padEnd(12) + `${p.id.padEnd(20)} ${rows.at(-1)!.pass ? "PASS" : "fail"}${rows.at(-1)!.of ? ` (${rows.at(-1)!.named}/${rows.at(-1)!.of})` : ""} ${a.ms}ms prompt=${a.usage?.prompt_tokens}`)
  }
  return { budgetTokens, rows }
}

const coverage = (text: string, probes: Probe[], checks?: { id: string; re: RegExp }[]) => {
  const t = plain(text)
  if (checks) {
    const hit = checks.filter((c) => c.re.test(t))
    const dense = denseFacts().filter((d) => new RegExp(`\\b${d.value}\\b`).test(t)).length
    return { covered: hit.length, of: checks.length, missing: checks.filter((c) => !hit.includes(c)).map((c) => c.id), denseFacts: dense, chars: text.length }
  }
  const facts = probes.filter((p) => p.handover?.length)
  const hit = facts.filter((p) => p.handover!.every((r) => r.test(t)))
  return { covered: hit.length, of: facts.length, missing: facts.filter((p) => !hit.includes(p)).map((p) => p.id) }
}

if (!savant.apiKey) throw new Error("Set SUBQ_API_KEY")
const out: any = { label, suite, effort: arg("effort") ?? "default", date: new Date().toISOString(), model: savant.model, windowTokens: WINDOW_TOKENS, sizes: [] }
mkdirSync("results", { recursive: true })
const file = `results/${out.date.slice(0, 16).replace(/[:T]/g, "-")}-${label}.json`
for (const tokens of sizes) {
  const { store, probes, handoverChecks } = buildHistory(tokens)
  const t = store.transcript(1e9)
  console.log(`\n== ${tokens.toLocaleString()} tokens target: ${t.total} entries, ${t.text.length.toLocaleString()} chars`)
  const entry: any = { targetTokens: tokens, entries: t.total, chars: t.text.length }
  out.sizes.push(entry)
  if (arms.has("rag")) {
    entry.rag = []
    for (const b of ragBudgets) entry.rag.push(await ragArm(t.text, probes, b))
    writeFileSync(file, JSON.stringify(out, null, 2))
  }
  if (arms.has("baseline") && t.text.length > WINDOW_TOKENS * CHARS_PER_TOKEN) {
    const b = await baselineArm(t.text, probes)
    entry.baseline = { ...b, coverage: coverage(b.handover, probes, handoverChecks) }
    writeFileSync(file, JSON.stringify(out, null, 2))
  }
  if (arms.has("memory")) {
    const memory = await memoryArm(t.text, probes)
    entry.promptTokens = memory.rows[0].usage?.prompt_tokens
    entry.memory = { ...memory, coverage: coverage(memory.handover, probes, handoverChecks) }
    writeFileSync(file, JSON.stringify(out, null, 2))
  }
}

console.log(`\nSaved ${file}\n`)
const acc = (rows: any[]) => `${rows.filter((r) => r.pass).length}/${rows.length}`
const med = (rows: any[]) => rows.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(rows.length / 2)]
const cache = (rows: any[]) => {
  const c = rows.slice(1).reduce((a, r) => a + (r.usage?.cached_tokens ?? 0), 0)
  const p = rows.slice(1).reduce((a, r) => a + (r.usage?.prompt_tokens ?? 0), 0)
  return p ? `${((c / p) * 100).toFixed(1)}%` : "?"
}
const byCat = (rows: any[]) => {
  const m = new Map<string, [number, number]>()
  for (const r of rows) {
    const c = m.get(r.category) ?? [0, 0]
    m.set(r.category, [c[0] + (r.pass ? 1 : 0), c[1] + 1])
  }
  return [...m].map(([k, [a, b]]) => `${k} ${a}/${b}`).join(", ")
}
for (const s of out.sizes) {
  console.log(`${s.targetTokens.toLocaleString()} tokens (${s.entries} entries)`)
  for (const [name, rows] of [["memory", s.memory?.rows], ["baseline", s.baseline?.rows], ...(s.rag ?? []).map((r: any) => [`rag-${r.budgetTokens / 1000}k`, r.rows])] as [string, any[]][])
    if (rows) console.log(`    ${name.padEnd(9)} by category: ${byCat(rows)}`)
  if (s.memory)
    console.log(`  memory    ${acc(s.memory.rows)} probes | hand-over ${s.memory.coverage.covered}/${s.memory.coverage.of} | median ${med(s.memory.rows)}ms | warm cache ${cache(s.memory.rows)}`)
  if (s.baseline)
    console.log(`  baseline  ${acc(s.baseline.rows)} probes | checkpoint ${s.baseline.coverage.covered}/${s.baseline.coverage.of} | ${s.baseline.compactions.length} compactions | failed: ${s.baseline.rows.filter((r: any) => !r.pass).map((r: any) => r.id).join(", ") || "-"}`)
  for (const r of s.rag ?? [])
    console.log(`  rag-${r.budgetTokens / 1000}k`.padEnd(12) + `${acc(r.rows)} probes | failed: ${r.rows.filter((x: any) => !x.pass).map((x: any) => x.id).join(", ") || "-"}`)
}
