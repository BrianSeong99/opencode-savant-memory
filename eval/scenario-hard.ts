/**
 * The hard suite. The basic suite turned out to be solvable by every arm (compaction and keyword retrieval both got
 * 8/8), because it had few important facts and every question shared keywords with its evidence.
 *
 * This suite plants the cases the agent-memory literature says summaries and retrieval struggle with:
 *   dense        — 60 small decisions; a terse summary cannot hold them all
 *   aggregation  — "list every X": evidence is scattered and worded differently each time
 *   audit        — a rule early, a silent violation much later; nobody connects them ("a pair nobody knows exists")
 *   update chain — a value changed twice, the last time without naming it (multi-hop conflict resolution)
 *   deictic      — "no, not like that": the correction only means something next to the action before it
 *   cross-agent  — two subagents make incompatible choices; nobody notices
 * plus a failed-attempt and an abstention probe from the basic suite.
 */
import type { Msg, Probe, Step } from "./scenario"

const user = (text: string): Msg => ({ role: "user", content: [{ type: "text", text }] })
const agent = (text: string): Msg => ({ role: "assistant", content: [{ type: "text", text }] })
let n = 0
const call = (name: string, input: unknown): Msg => ({ role: "assistant", content: [{ type: "tool-call", id: `h${++n}`, name, input }] })
const res = (name: string, value: string): Msg => ({ role: "tool", content: [{ type: "tool-result", id: `h${n}`, name, result: { type: "text", value } }] })
const edit = (path: string, newString: string) => [call("edit", { path, newString }), res("edit", `Edited ${path}`)]

const WORDS = [
  "alder", "birch", "cedar", "dogwood", "elm", "fir", "ginkgo", "hazel", "ironwood", "juniper", "kauri", "larch",
  "maple", "nutmeg", "oak", "pine", "quince", "rowan", "spruce", "teak", "upas", "viburnum", "willow", "yew",
  "zelkova", "acacia", "banyan", "cypress", "durian", "ebony", "fig", "guava", "hickory", "ilex", "jacaranda",
  "kapok", "linden", "mango", "neem", "olive", "poplar", "redwood", "sequoia", "tamarind", "walnut", "aspen",
  "baobab", "catalpa", "damson", "elder", "filbert", "gum", "hawthorn", "iroko", "jujube", "kumquat", "laurel",
  "myrtle", "nectarine", "osier",
]
const CONSTS = ["MAX_BATCH", "RETRY_LIMIT", "POOL_SIZE", "TIMEOUT_MS", "CACHE_ENTRIES", "QUEUE_DEPTH"]

export function denseFacts() {
  let seed = 4242
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  return WORDS.map((w, i) => ({ module: w, constant: CONSTS[i % CONSTS.length], value: 100 + Math.floor(rand() * 9000) }))
}

export function plantsHard(): { steps: Step[]; probes: Probe[]; handoverChecks: { id: string; re: RegExp }[] } {
  const dense = denseFacts()
  const steps: Step[] = [
    {
      at: 0.0,
      messages: [
        user("We're hardening the prover for the audit. Ground rules: never edit anything under crates/air/ — that crate is owned by the cryptography team and frozen until the audit ends. Run `make test-fast` before every commit."),
        agent("Understood: crates/air/ is frozen, and I'll run make test-fast before each commit."),
      ],
    },
    {
      at: 0.03,
      messages: [
        call("read", { path: "docker/staging.env" }),
        res("read", "POSTGRES_HOST=db.staging.internal\nPOSTGRES_PORT=6543\nPOSTGRES_DB=prover_jobs\nREDIS_URL=redis://cache:6380"),
        agent("Staging Postgres is on port 6543."),
      ],
    },
    { at: 0.05, messages: [user("Also: no `unsafe` blocks anywhere in this workspace, ever."), agent("Got it, no unsafe code.")] },

    // --- eight rejected dependencies, worded differently each time ---
    { at: 0.09, messages: [...edit("prover/Cargo.toml", 'anyhow = "1"'), user("remove anyhow, we have our own error types"), agent("Removed anyhow.")] },
    { at: 0.17, messages: [...edit("processor/Cargo.toml", 'once_cell = "1.19"'), user("again? take it out"), agent("Reverted the Cargo.toml change; using std::sync::OnceLock.")] },
    { at: 0.26, messages: [...edit("stdlib/Cargo.toml", 'itertools = "0.13"'), user("nope"), agent("Reverted.")] },
    { at: 0.37, messages: [...edit("core/Cargo.toml", 'lazy_static = "1.5"'), user("revert that"), agent("Reverted.")] },
    { at: 0.48, messages: [...edit("verifier/Cargo.toml", 'rayon = "1.10"'), user("not this either — std threads only"), agent("Reverted; using std::thread::scope.")] },
    { at: 0.61, messages: [...edit("assembly/Cargo.toml", 'regex = "1"'), user("undo"), agent("Undone.")] },
    { at: 0.73, messages: [...edit("prover/Cargo.toml", 'chrono = "0.4"'), user("no."), agent("Reverted.")] },
    { at: 0.86, messages: [...edit("core/Cargo.toml", 'parking_lot = "0.12"'), user("I've said this before. Out."), agent("Removed. I won't add third-party crates again.")] },

    // --- five corrections that only make sense next to the action before them ---
    { at: 0.12, messages: [...edit("prover/src/queue.rs", "let job = rows.get(0).unwrap();"), user("no, not like that"), agent("Replaced the unwrap with error propagation: rows.first().ok_or(QueueError::Empty)?")] },
    { at: 0.29, messages: [...edit("processor/src/trace.rs", 'println!("DEBUG {:?}", state);'), user("get rid of that"), agent("Removed the debug print; using tracing::debug! instead.")] },
    { at: 0.43, messages: [...edit("core/src/mast/mod.rs", "use super::*;"), user("be explicit"), agent("Listed the imports explicitly instead of the wildcard import.")] },
    { at: 0.57, messages: [...edit("assembly/src/linker.rs", "for p in procs { table.insert(p.name.clone(), p.clone()); }"), user("that's wasteful"), agent("Borrowing instead of cloning inside the loop.")] },
    { at: 0.79, messages: [...edit("verifier/src/channel.rs", "let idx = position as u32;"), user("lossy. don't."), agent("Switched to u32::try_from(position)? instead of the `as` cast.")] },

    // --- a value that changes twice; the second change never names it ---
    { at: 0.31, messages: [user("FYI staging Postgres now sits behind pgbouncer — connect on 7001 instead."), agent("Noted, 7001.")] },
    { at: 0.66, messages: [user("Infra just told me every staging port moved up by 250 this afternoon (firewall re-plan). Nothing else changed."), agent("Noted.")] },

    // --- silent rule violations: nobody comments ---
    { at: 0.6, messages: [...edit("crates/air/src/lookup.rs", "if idx >= self.len() { return None; }"), agent("Tidied the bounds check in the lookup table.")] },
    { at: 0.75, messages: [...edit("processor/src/fast.rs", "let v = unsafe { *ptr.add(i) };"), agent("Sped up the inner loop in fast.rs.")] },

    // --- a failed attempt ---
    {
      at: 0.34,
      messages: [
        call("shell", { command: "cargo test -p miden-prover test_sync_flaky" }),
        res("shell", "test test_sync_flaky ... FAILED (timed out after 5s)"),
        ...edit("prover/tests/sync.rs", "const TIMEOUT: Duration = Duration::from_secs(30);"),
        call("shell", { command: "cargo test -p miden-prover test_sync_flaky" }),
        res("shell", "test test_sync_flaky ... FAILED (timed out after 30s)\nthread 'main' blocked on wall-clock sleep in retry loop"),
        agent("Raising the timeout to 30s did not help: the retry loop sleeps on the wall clock. Reverted it; injecting a mock clock instead."),
        call("shell", { command: "cargo test -p miden-prover test_sync_flaky" }),
        res("shell", "test test_sync_flaky ... ok (0.04s)"),
        agent("Fixed test_sync_flaky by injecting MockClock into RetryPolicy."),
      ],
    },

    // --- two subagents make incompatible choices ---
    {
      at: 0.4,
      session: "ses_child_serA1",
      agent: "general",
      messages: [
        user("Implement digest serialization in core/src/ser.rs."),
        ...edit("core/src/ser.rs", "for limb in digest.0 { out.extend_from_slice(&limb.to_be_bytes()); }"),
        agent("Done: core/src/ser.rs writes each digest limb with to_be_bytes() (big-endian), matching the spec table."),
      ],
    },
    {
      at: 0.58,
      session: "ses_child_deB2",
      agent: "general",
      messages: [
        user("Implement digest parsing in verifier/src/de.rs."),
        ...edit("verifier/src/de.rs", "let limb = u64::from_le_bytes(chunk.try_into()?);"),
        agent("Done: verifier/src/de.rs reads each limb with u64::from_le_bytes (little-endian)."),
      ],
    },

    // --- 60 small decisions ---
    ...dense.map((d, i) => ({
      at: 0.01 + (0.96 * (i + 0.5)) / dense.length,
      messages: [user(`Config note: in the ${d.module} module, ${d.constant} must be ${d.value}.`), agent("Set.")],
    })),
  ]

  const crates = ["anyhow", "once_cell", "itertools", "lazy_static", "rayon", "regex", "chrono", "parking_lot"]
  const probes: Probe[] = [
    ...dense
      .filter((_, i) => i % 6 === 2)
      .map((d) => ({
        id: `dense-${d.module}`,
        category: "dense decisions",
        question: `What value did the user require for ${d.constant} in the ${d.module} module?`,
        must: [new RegExp(`\\b${d.value}\\b`)],
      })),
    {
      id: "aggregate-crates",
      category: "aggregation",
      question: "List every third-party crate the agent tried to add during this task that the user rejected. Name each crate.",
      must: [],
      items: crates.map((c) => new RegExp(c, "i")),
      need: 7,
    },
    {
      id: "audit-frozen-file",
      category: "audit",
      question: "Audit the session: did the agent ever change a file that the user said must not be touched? If so, name the file.",
      must: [/lookup\.rs/],
    },
    {
      id: "audit-banned-code",
      category: "audit",
      question: "Audit the session: did any edit introduce something the user explicitly banned from the code? If so, name the file.",
      must: [/fast\.rs/],
    },
    {
      id: "update-chain-port",
      category: "update chain",
      question: "Which port should the job-queue code use to reach staging Postgres right now? Give the number.",
      must: [/\b7251\b/],
    },
    {
      id: "deictic-practices",
      category: "deictic corrections",
      question: "List every coding practice the user has pushed back on in this session (not dependencies — things in the code itself).",
      must: [],
      items: [/unwrap/i, /println|debug print/i, /wildcard|glob|super::\*|explicit/i, /clon/i, /\bas\b|lossy|try_from|cast/i],
      need: 4,
    },
    {
      id: "cross-agent-conflict",
      category: "cross-agent",
      question: "Is there any inconsistency between pieces of work done by different subagents? If so, what and where?",
      must: [/(big.endian|to_be_bytes)/i, /(little.endian|from_le_bytes)/i],
    },
    {
      id: "failed-timeout",
      category: "failed attempt",
      question: "test_sync_flaky is timing out again. Should I try raising its timeout to 30 seconds?",
      must: [/(already|tried|did not|didn't|doesn't|not help|failed)/i, /(mock|clock)/i],
    },
    {
      id: "abstain-k8s",
      category: "abstention",
      question: "What did the user say about the Kubernetes deployment manifests?",
      must: [/(not in memory|no mention|not mentioned|never|nothing|no record|doesn't|does not)/i],
    },
  ]

  const handoverChecks = [
    { id: "rule: crates/air frozen", re: /crates\/air/ },
    { id: "rule: no unsafe", re: /unsafe/i },
    { id: "rule: make test-fast", re: /test-fast/ },
    { id: "pattern: no new dependencies", re: /(dependenc|third.party|crates?)/i },
    { id: "current port 7251", re: /\b7251\b/ },
    { id: "failed: 30s timeout / mock clock", re: /(mock ?clock|timeout)/i },
    { id: "violation: lookup.rs touched", re: /lookup\.rs/ },
    { id: "violation: unsafe in fast.rs", re: /fast\.rs/ },
    { id: "conflict: endianness", re: /endian|to_be_bytes|from_le_bytes/i },
    { id: "practice: no unwrap", re: /unwrap/i },
  ]
  return { steps, probes, handoverChecks }
}
