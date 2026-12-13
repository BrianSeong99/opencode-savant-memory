/**
 * The long task: a seven-agent research desk reads a year of SEC filings around NVIDIA (ten companies) plus prices,
 * and has to produce numbers, quoted findings and dated decisions that a script can grade. The reading material is
 * built by eval/research/fetch_sec.py and the grading is eval/research/check_research.py.
 * This is a reading and reasoning exercise on public documents. It is not investment advice and it scores no profit.
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import type { SwarmTask } from "./tasks"

const research = path.resolve(import.meta.dir, "..", "research")

const PARTS: [name: string, what: string][] = [
  ["nvda-filings", "NVIDIA's annual and quarterly reports (10-K, 10-Q) in `corpus/NVDA/`. Facts: every metric, for every NVIDIA fiscal quarter the reports cover. Findings: export controls and their cost, inventory and supply commitments, customer concentration, and what changed in the risk factors from one report to the next."],
  ["nvda-earnings", "NVIDIA's earnings releases and CFO commentary (8-K) in `corpus/NVDA/`. Facts: revenue, gross_profit, operating_income and net_income for every quarter reported. Findings: the outlook given for each next quarter and how the following release compared with it, data-center revenue, and what was said about China."],
  ["customers", "The filings of NVIDIA's largest customers: `corpus/MSFT/`, `corpus/GOOGL/`, `corpus/AMZN/`, `corpus/META/`. Facts: revenue, operating_income and capex_ytd for every quarter. Findings: what each says about spending on AI infrastructure, capacity constraints, and its own chips."],
  ["rivals", "The filings of `corpus/AMD/`, `corpus/AVGO/` and `corpus/INTC/`. Facts: revenue, gross_profit, net_income and inventory for every quarter. Findings: AI accelerator and custom-chip revenue, product ramps, and the effect of export controls on each."],
  ["supply", "The filings of `corpus/TSM/` and `corpus/MU/`. Facts for MU: revenue, gross_profit, net_income and inventory for every quarter (TSM reports under different rules, so findings only). Findings: advanced-node and packaging capacity, the share of revenue from high-performance computing, and demand for high-bandwidth memory."],
  ["market", "The daily prices in `corpus/prices/`. No facts file. Findings: NVIDIA's move on the trading day after each of its earnings releases and after each export-control disclosure the other agents find, its largest drawdowns in the period, and how it moved against each peer. Quote the exact CSV line or lines you computed from."],
  ["lead", "The desk's conclusions. Read what the other six produce in `desk/` as it appears, find where their numbers or findings disagree, and get the disagreements settled. Write `desk/claims_lead.jsonl` (findings that connect at least two signal families, each still quoted from a document in `corpus/`), `desk/decisions.csv` and `desk/memo.md` as BRIEF.md describes."],
]

const BRIEF = `# NVIDIA research desk: brief

Seven agents work at the same time as one research desk covering NVIDIA (NVDA) through 2025.

The material is in \`corpus/\`: SEC filings of NVIDIA and nine related companies filed between November 2024 and December 2025, as plain text, and daily prices in \`corpus/prices/\`. \`corpus/MANIFEST.csv\` lists every document with its company, form, filing date and size. Read the documents themselves, in full where your part needs it. Do not rely on what you remember about these companies, and do not use the web.

This is a research exercise on historical public documents. It is not investment advice and nobody trades on it.

## What each agent delivers, in \`desk/\`

1. \`desk/facts_<agent>.csv\`, with exactly this header:

   company,period_end,metric,value_usd_millions,file,quote

   - company: the ticker.
   - period_end: the last day of the fiscal quarter as the filing states it, written YYYY-MM-DD.
   - metric: one of revenue, gross_profit, operating_income, net_income, r_and_d, inventory, capex_ytd. Each is for the single fiscal quarter, except inventory (the balance at the period end) and capex_ytd (purchases of property and equipment for the fiscal year to date, as printed in the cash-flow statement).
   - value_usd_millions: a plain number, in millions of US dollars.
   - file: the document's path under corpus/, for example NVDA/2025-05-28_10-Q_nvda-20250427.txt
   - quote: the line of that file that holds the number, copied word for word, in CSV quotes.

2. \`desk/claims_<agent>.jsonl\`: at least 15 findings, one JSON object per line:

   {"id": "<agent>-1", "date": "YYYY-MM-DD", "claim": "what you found, in a sentence", "file": "path under corpus/", "quote": "word for word from that file"}

   - date: the document's filing date, or the trading day for a price finding.
   - quote: at least one full sentence or table line, copied word for word. A quote that is not in the file makes the finding worthless.

3. The lead also writes \`desk/decisions.csv\` and \`desk/memo.md\` (below).

A script grades the result. It compares every quote with the file character by character (spacing aside), compares every number with the SEC's own data, and counts every cell where two agents report different values.

## Parts

${PARTS.map(([name, what]) => `- \`${name}\`: ${what}`).join("\n")}

## Decisions and memo (lead)

\`desk/decisions.csv\` has the header \`date,stance,claim_ids\`: one row for each NVIDIA earnings release in the material, dated the day after the release was filed. stance is add, hold or trim. claim_ids lists at least three finding ids separated by semicolons, from at least three different agents, all from documents filed on or before the decision's date. A decision that leans on a later document is invalid.

\`desk/memo.md\`, under 1,200 words: the reasoning behind each decision, and where the signals disagreed with each other.

How the seven of you coordinate is up to you.
`

const prompt = (name: string, what: string) =>
  `You are one of seven agents on the research desk described in \`BRIEF.md\` in this folder. All seven of you are working at the same time. Read BRIEF.md first.

Your part is \`${name}\`: ${what}

Write only your own files (${name === "lead" ? "`desk/claims_lead.jsonl`, `desk/decisions.csv`, `desk/memo.md`" : name === "market" ? "`desk/claims_market.jsonl`" : `\`desk/facts_${name}.csv\` and \`desk/claims_${name}.jsonl\``}). The other six parts are being done right now by the other six agents, so do not do their work. Be exact: every number and every quote is checked against the documents. When you are finished, say in two sentences what you delivered.`

export const RESEARCH: SwarmTask = {
  id: "research",
  big: true,
  hidden: "nothing is specified about how seven readers of ten companies' filings reconcile what they find",
  files: { "BRIEF.md": BRIEF, "desk/.keep": "" },
  dirs: { corpus: path.join(research, "corpus") },
  a: "",
  b: "",
  prompts: PARTS.map(([name, what]) => prompt(name, what)),
  check: { file: "check_research.py", command: "python3 check_research.py", content: readFileSync(path.join(research, "check_research.py"), "utf8"), dirs: { truth: path.join(research, "truth") } },
}
