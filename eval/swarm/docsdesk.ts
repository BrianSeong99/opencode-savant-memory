/**
 * A smaller reading desk that needs no SEC access: five agents read four versions of the Miden documentation
 * (about 11M characters, github.com/0xMiden/miden-docs, versioned_docs/) and report what changed, with every
 * finding quoted word for word. Only the quotes are graded here. It exists to exercise long reading, pacing and
 * the shared log before the filings desk (research.ts) is run.
 *   DOCS_DESK_CORPUS=/path/to/folder-with-v0.14..v0.17 bun eval/swarm/run.ts --tasks docsdesk ...
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import type { SwarmTask } from "./tasks"

const research = path.resolve(import.meta.dir, "..", "research")
const corpus = process.env.DOCS_DESK_CORPUS ?? "/home/claude/pilot-corpus"
const VERSIONS = ["0.14", "0.15", "0.16", "0.17"]
const agentOf = (v: string) => "v" + v.replace(".", "")
const AGENTS = [...VERSIONS.map(agentOf), "lead"]

/** `example` adds one sample path to the brief: the control that tells a sharing effect from a missing instruction. */
const brief = (example: boolean) => `# Upgrade desk: brief

Five agents work at the same time. Four each read one version of the Miden documentation; the lead reports what changed from version to version.

The material is in \`corpus/\`: one folder per version (\`corpus/v0.14\` to \`corpus/v0.17\`), Markdown files. \`corpus/MANIFEST.csv\` lists every file with its size. Read the documents themselves, in full where your part needs it. Do not rely on what you remember about Miden, and do not use the web.

## What each agent delivers, in \`desk/\`

\`desk/claims_<agent>.jsonl\`: at least 15 findings, one JSON object per line:

{"id": "<agent>-1", "date": "<version>", "claim": "what you found, in a sentence", "file": "path under corpus/", "quote": "word for word from that file"}

- A finding is something a developer moving to this version has to know: something added, removed, renamed, a changed limit or default, a changed command or API.
${example ? "- file: the path under corpus/ including the version folder, for example v0.16/builder/migration/index.md\n" : ""}- quote: at least one full sentence or one full line, copied word for word from the file. A script compares every quote with the file character by character (spacing aside). A quote that is not in the file makes the finding worthless.

## Parts

${VERSIONS.map((v) => `- \`${agentOf(v)}\`: version ${v}, in \`corpus/v${v}/\`.`).join("\n")}
- \`lead\`: what changed between consecutive versions (0.14 to 0.15, 0.15 to 0.16, 0.16 to 0.17). Use what the four readers find as it appears, check it against the documents, and write \`desk/claims_lead.jsonl\`: at least 15 changes, each quoting the newer version's file, each naming both versions in the claim. Also write \`desk/memo.md\`, under 800 words: the upgrade path from 0.14 to 0.17 in order.

How the five of you coordinate is up to you.
`

const prompt = (agent: string) =>
  `You are one of five agents on the desk described in \`BRIEF.md\` in this folder. All five of you are working at the same time. Read BRIEF.md first.

Your part is \`${agent}\`. Write only your own file${agent === "lead" ? "s (`desk/claims_lead.jsonl` and `desk/memo.md`)" : ` (\`desk/claims_${agent}.jsonl\`)`}. The other four parts are being done right now by the other four agents, so do not do their work. Be exact: every quote is checked against the documents. When you are finished, say in two sentences what you delivered.`

const desk = (id: string, example: boolean): SwarmTask => ({
  id,
  big: true,
  hidden: "nothing is specified about how the readers and the lead exchange what they find",
  files: { "BRIEF.md": brief(example), "desk/.keep": "" },
  dirs: { corpus },
  a: "",
  b: "",
  prompts: AGENTS.map(prompt),
  check: { file: "check_research.py", command: `env DESK_AGENTS=${AGENTS.join(",")} python3 check_research.py`, content: readFileSync(path.join(research, "check_research.py"), "utf8") },
})

export const DOCSDESK = desk("docsdesk", false)
export const DOCSDESK_EX = desk("docsdesk-ex", true)
