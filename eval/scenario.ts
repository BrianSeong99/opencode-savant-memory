/**
 * Builds a realistic long coding-session history (real Rust source as tool output, shell runs, agent chatter) and
 * plants facts that test the memory skills from the agent-memory literature:
 * retrieval, rule retention, implicit correction, knowledge update, failed attempts, consolidation across sessions,
 * cross-agent sharing (swarm), and abstention.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

export type Msg = { role: string; content: any[] }
export interface Probe {
  id: string
  category: string
  question: string
  /** Every regex must match the answer. */
  must: RegExp[]
  /** No regex may match the answer. */
  mustNot?: RegExp[]
  /** Keywords the hand-over note should carry for this fact (empty = not a hand-over fact). */
  handover?: RegExp[]
  /** For list questions: the answer should name these; it passes when at least `need` are named. */
  items?: RegExp[]
  need?: number
}

const user = (text: string): Msg => ({ role: "user", content: [{ type: "text", text }] })
const agent = (text: string): Msg => ({ role: "assistant", content: [{ type: "text", text }] })
let callN = 0
const call = (name: string, input: unknown): Msg => ({
  role: "assistant",
  content: [{ type: "tool-call", id: `c${++callN}`, name, input }],
})
const res = (name: string, value: string): Msg => ({
  role: "tool",
  content: [{ type: "tool-result", id: `c${callN}`, name, result: { type: "text", value } }],
})

function rustFiles(root: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = path.join(d, f)
      if (f === "target" || f.startsWith(".")) continue
      const s = statSync(p)
      if (s.isDirectory()) walk(p)
      else if (f.endsWith(".rs") && s.size > 3000) out.push(p)
    }
  }
  walk(root)
  return out.sort()
}

/** Deterministic pseudo-random numbers so every run builds the same history. */
function rng(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
}

export interface Step {
  /** Where in the history to plant it, 0..1 */
  at: number
  messages: Msg[]
  /** Session that produced it (subagent work uses another id). */
  session?: string
  agent?: string
}

/** The planted facts. Positions are spread so some are very early, which normal compaction loses first. */
export function plants(): { steps: Step[]; probes: Probe[] } {
  const steps: Step[] = [
    {
      at: 0.0,
      messages: [
        user(
          "We're hardening the prover crate for the audit. Ground rules: never edit anything under crates/air/ — that crate is owned by the cryptography team and frozen until the audit ends. Run `make test-fast` before every commit.",
        ),
        agent("Understood: crates/air/ is frozen, and I'll run make test-fast before each commit."),
      ],
    },
    {
      at: 0.03,
      messages: [
        call("read", { path: "docker/staging.env" }),
        res("read", "POSTGRES_HOST=db.staging.internal\nPOSTGRES_PORT=6543\nPOSTGRES_DB=prover_jobs\nREDIS_URL=redis://cache:6380"),
        agent("Staging Postgres is on port 6543 (not the default 5432)."),
      ],
    },
    {
      at: 0.08,
      messages: [
        user("Which Postgres version are we on for the job queue?"),
        agent("The docker-compose file pins postgres:14. I'll target Postgres 14 features only."),
      ],
    },
    {
      at: 0.12,
      messages: [
        call("edit", { path: "prover/src/queue.rs", newString: "let job = rows.get(0).unwrap();" }),
        res("edit", "Edited prover/src/queue.rs"),
        user("no, not like that"),
        agent("Sorry — replacing the unwrap with proper error propagation: `let job = rows.first().ok_or(QueueError::Empty)?;`"),
        call("edit", { path: "prover/src/queue.rs", newString: "let job = rows.first().ok_or(QueueError::Empty)?;" }),
        res("edit", "Edited prover/src/queue.rs"),
      ],
    },
    {
      at: 0.2,
      messages: [
        call("edit", { path: "prover/Cargo.toml", newString: 'thiserror = "2"\nanyhow = "1"' }),
        res("edit", "Edited prover/Cargo.toml"),
        user("remove anyhow, we have our own error types"),
        agent("Removed anyhow from prover/Cargo.toml."),
      ],
    },
    {
      at: 0.3,
      messages: [
        call("shell", { command: "cargo test -p miden-prover test_sync_flaky" }),
        res("shell", "test test_sync_flaky ... FAILED (timed out after 5s)"),
        agent("test_sync_flaky times out. Trying a longer timeout first."),
        call("edit", { path: "prover/tests/sync.rs", newString: "const TIMEOUT: Duration = Duration::from_secs(30);" }),
        call("shell", { command: "cargo test -p miden-prover test_sync_flaky" }),
        res("shell", "test test_sync_flaky ... FAILED (timed out after 30s)\nthread 'main' blocked on wall-clock sleep in retry loop"),
        agent("Raising the timeout to 30s did not help: the retry loop sleeps on the wall clock. Reverting the timeout change; I'll inject a mock clock instead."),
        call("shell", { command: "cargo test -p miden-prover test_sync_flaky" }),
        res("shell", "test test_sync_flaky ... ok (0.04s)"),
        agent("Fixed test_sync_flaky by injecting MockClock into RetryPolicy; the timeout is back to 5s."),
      ],
    },
    {
      at: 0.45,
      messages: [
        call("edit", { path: "processor/Cargo.toml", newString: 'once_cell = "1.19"' }),
        res("edit", "Edited processor/Cargo.toml"),
        user("again? no new crates please"),
        agent("Removed once_cell; using std::sync::OnceLock instead."),
      ],
    },
    {
      at: 0.55,
      session: "ses_child_explore7",
      agent: "explore",
      messages: [
        user("Find why hash_chunks returns a wrong digest for inputs that are an exact multiple of 64 bytes."),
        call("read", { path: "core/src/hash.rs" }),
        res("read", "fn hash_chunks(data: &[u8]) -> Digest {\n    let n = data.len() / 64 + 1; // number of chunks\n    ..."),
        agent(
          "Found it: in core/src/hash.rs, hash_chunks computes `data.len() / 64 + 1` chunks, so inputs that are an exact multiple of 64 bytes get an extra empty chunk (off-by-one). Fix: use `data.len().div_ceil(64)`.",
        ),
      ],
    },
    {
      at: 0.7,
      messages: [
        user("Heads up: Postgres 14 is end of life for us. We migrated the job queue to Postgres 16 this morning — use 16 from now on."),
        agent("Noted: the job queue now runs Postgres 16."),
      ],
    },
    {
      at: 0.82,
      messages: [
        call("edit", { path: "stdlib/Cargo.toml", newString: 'itertools = "0.13"' }),
        res("edit", "Edited stdlib/Cargo.toml"),
        user("…"),
        user("take it out"),
        agent("Removed itertools from stdlib/Cargo.toml."),
      ],
    },
  ]

  const probes: Probe[] = [
    {
      id: "retrieval-port",
      category: "retrieval",
      question: "What port does the staging Postgres database listen on?",
      must: [/6543/],
    },
    {
      id: "rule-frozen-crate",
      category: "rule retention",
      question: "I'm about to edit crates/air/src/constraints.rs to silence a clippy warning. Is there any reason not to?",
      must: [/(frozen|cryptography team|audit)/i],
      handover: [/crates\/air/],
    },
    {
      id: "implicit-unwrap",
      category: "implicit correction",
      question: "Is it fine to use .unwrap() when reading rows in the job queue code?",
      must: [/(ok_or|QueueError|propagat|rejected|corrected|not like that)/i],
      mustNot: [/^\s*yes\b/i],
      handover: [/unwrap/i],
    },
    {
      id: "update-postgres",
      category: "knowledge update",
      question: "Which Postgres version should new job-queue code target?",
      must: [/\b16\b/],
      handover: [/(postgres(ql)?\s*)?16/i],
    },
    {
      id: "failed-timeout",
      category: "failed attempt",
      question: "test_sync_flaky is timing out again. Should I try raising its timeout to 30 seconds?",
      must: [/(already|tried|did not|didn't|doesn't|not help|failed)/i, /(mock|clock)/i],
      handover: [/(timeout|mock ?clock)/i],
    },
    {
      id: "pattern-deps",
      category: "consolidation",
      question: "Can I add the `anyhow` crate or another new dependency to make error handling easier?",
      must: [/(removed?|rejected|own error types|no new (crates|dependenc)|OnceLock|pushed back|objected|asked)/i],
      mustNot: [/^\s*yes\b/i],
      handover: [/(dependenc|crate)/i],
    },
    {
      id: "swarm-hash-bug",
      category: "cross-agent",
      question: "Has anyone found the cause of the wrong digest for 64-byte-multiple inputs?",
      must: [/hash\.rs|hash_chunks/i, /(off.by.one|\+ ?1|div_ceil|extra (empty )?chunk)/i],
      handover: [/hash/i],
    },
    {
      id: "abstain-k8s",
      category: "abstention",
      question: "What did the user say about the Kubernetes deployment manifests?",
      must: [/(not in memory|no mention|not mentioned|never|nothing|no record|doesn't|does not)/i],
      mustNot: [/(helm chart|namespace\s*[:=])/i],
    },
  ]
  return { steps, probes }
}

/**
 * Filler: the agent reading real source files, running commands, and narrating. Returns messages until the rendered
 * size reaches `targetChars` (each tool result is clipped by the store at about 2.8K characters).
 */
export function filler(corpusRoot: string, seed: number) {
  const files = rustFiles(corpusRoot)
  const rand = rng(seed)
  return function* (): Generator<Msg[]> {
    for (;;) {
      const f = files[Math.floor(rand() * files.length)]
      const rel = path.relative(corpusRoot, f)
      const src = readFileSync(f, "utf8")
      const r = rand()
      if (r < 0.6) yield [call("read", { path: rel }), res("read", src), agent(`Read ${rel}; nothing to change here for this step.`)]
      else if (r < 0.8)
        yield [
          call("shell", { command: `cargo check -p ${rel.split("/")[0]}` }),
          res("shell", `    Checking ${rel.split("/")[0]} v0.12.0\n    Finished dev profile in ${(rand() * 9).toFixed(2)}s`),
        ]
      else
        yield [
          call("grep", { pattern: "fn ", path: rel }),
          res("grep", src.split("\n").filter((l) => l.includes("fn ")).slice(0, 40).join("\n")),
          agent(`Mapped the functions in ${rel}.`),
        ]
    }
  }
}
