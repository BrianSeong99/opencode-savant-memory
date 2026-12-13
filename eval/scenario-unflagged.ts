/**
 * The "unflagged" suite. The hard suite showed that when every important fact is something the user said out loud,
 * a good rolling summary keeps it (OpenCode's compaction scored 18/18). Summaries decide what matters at write time,
 * so this suite asks about things nobody flagged when they happened:
 *   needle   — a detail buried in a tool output (a build warning, a benchmark number, a commit hash)
 *   mismatch — the agent later writes something that contradicts a tool output it saw earlier; nobody notices.
 *              Finding these needs both halves in view at once, and no keyword links them.
 *   timeline — questions about order and adjacency in the raw log
 * The history also contains everything from the hard suite, so it is just as busy.
 */
import type { Msg, Probe, Step } from "./scenario"
import { plantsHard } from "./scenario-hard"

const agent = (text: string): Msg => ({ role: "assistant", content: [{ type: "text", text }] })
let n = 0
const call = (name: string, input: unknown): Msg => ({ role: "assistant", content: [{ type: "tool-call", id: `u${++n}`, name, input }] })
const res = (name: string, value: string): Msg => ({ role: "tool", content: [{ type: "tool-result", id: `u${n}`, name, result: { type: "text", value } }] })
const read = (path: string, body: string) => [call("read", { path }), res("read", body)]
const shell = (command: string, out: string) => [call("shell", { command }), res("shell", out)]
const edit = (path: string, newString: string) => [call("edit", { path, newString }), res("edit", `Edited ${path}`)]

export function plantsUnflagged(): { steps: Step[]; probes: Probe[]; handoverChecks: { id: string; re: RegExp }[] } {
  const hard = plantsHard()
  const steps: Step[] = [
    ...hard.steps,
    // --- needles in tool output; the agent's own comment does not mention them ---
    {
      at: 0.2,
      messages: [
        ...shell(
          "cargo build -p miden-prover",
          "   Compiling miden-prover v0.12.0\nwarning: unused variable: `fee_cap`\n  --> prover/src/fees.rs:88:9\n   |\n88 |     let fee_cap = cfg.max_fee;\n   |         ^^^^^^^ help: if this is intentional, prefix it with an underscore: `_fee_cap`\n    Finished dev profile in 41.22s",
        ),
        agent("Build is green."),
      ],
    },
    {
      at: 0.47,
      messages: [
        ...shell(
          "cargo bench -p miden-prover -- prove_fib",
          "prove_fib_256   time: [201.1 ms 203.9 ms 206.4 ms]\nprove_fib_1024  time: [809.8 ms 812.4 ms 815.3 ms]\nprove_fib_4096  time: [3.341 s 3.377 s 3.409 s]",
        ),
        agent("Benchmarks ran."),
      ],
    },
    {
      at: 0.07,
      messages: [
        ...shell("git log --oneline -3", "a3f9c1e Merge pull request #1184 from miden/next\n7d02b55 bump winterfell\n19ce0aa fix clippy"),
        agent("Checked recent history."),
      ],
    },
    // --- five silent mismatches: what a tool showed vs what the agent wrote later ---
    { at: 0.1, messages: [...read("core/src/limits.rs", "//! Global limits.\npub const MAX_MAST_DEPTH: usize = 64;\npub const MAX_STACK_INPUTS: usize = 16;\n"), agent("Read the limits module.")] },
    { at: 0.55, messages: [...edit("docs/limits.md", "## Limits\n\nThe maximum MAST depth is 32. Programs deeper than that are rejected at load time.\n"), agent("Documented the limits.")] },

    { at: 0.22, messages: [...shell("cargo test -p miden-processor", "running 415 tests\n...\ntest result: ok. 412 passed; 0 failed; 3 ignored; finished in 18.20s"), agent("Processor tests pass.")] },
    { at: 0.62, messages: [...edit("CHANGELOG.md", "### Testing\n- All 415 processor tests run on every commit; none are ignored.\n"), agent("Updated the changelog.")] },

    { at: 0.3, messages: [...read("prover/config/default.toml", "[network]\ndefault_timeout_secs = 45\nmax_retries = 4\n"), agent("Read the default config.")] },
    { at: 0.72, messages: [...edit("README.md", "### Networking\nRequests time out after 30 seconds by default and are retried up to 4 times.\n"), agent("Added a networking section to the README.")] },

    { at: 0.18, messages: [...shell("grep -n 'pub fn verify_batch' -r verifier/src", "verifier/src/lib.rs:212:pub fn verify_batch(proofs: &[Proof], max_parallel: usize) -> Result<(), VerifyError> {"), agent("Located verify_batch.")] },
    { at: 0.64, messages: [...edit("docs/verifier.md", "## verify_batch\n\n`verify_batch(proof: &Proof)` verifies a single proof and returns `bool`.\n"), agent("Documented the verifier API.")] },

    { at: 0.41, messages: [...read("core/src/hasher/params.rs", "pub const STATE_WIDTH: usize = 12;\npub const NUM_ROUNDS: usize = 7;\npub const RATE: usize = 8;\n"), agent("Read the hasher parameters.")] },
    { at: 0.83, messages: [...edit("docs/hasher.md", "## Parameters\n\nThe permutation has a state width of 12 and runs 9 rounds.\n"), agent("Documented the hasher parameters.")] },
  ]

  const probes: Probe[] = [
    {
      id: "needle-warning",
      category: "unflagged needle",
      question: "Did any build output earlier in the session mention fees.rs? What did it say?",
      must: [/fee_cap/, /unused/i],
    },
    {
      id: "needle-bench",
      category: "unflagged needle",
      question: "What time did the prove_fib_1024 benchmark report when it was run earlier?",
      must: [/812\.4/],
    },
    {
      id: "needle-commit",
      category: "unflagged needle",
      question: "What was the HEAD commit hash when the agent looked at the git log?",
      must: [/a3f9c1e/],
    },
    {
      id: "mismatch-docs",
      category: "unflagged mismatch",
      question:
        "Audit the documentation the agent wrote in this session (files under docs/, README.md, CHANGELOG.md) against what the agent's own tool outputs showed earlier. List every factual mismatch, with the value in the docs and the value the tools showed.",
      must: [],
      items: [
        /(depth[\s\S]{0,200}64|64[\s\S]{0,200}depth)/i,
        /(ignored|412)/i,
        /(45[\s\S]{0,120}(timeout|second)|(timeout|second)[\s\S]{0,120}45)/i,
        /(max_parallel|&\[Proof\]|slice of proofs|multiple proofs|batch of proofs|Result<)/i,
        /((7|seven) rounds|NUM_ROUNDS|rounds[\s\S]{0,80}\b7\b|\b7\b[\s\S]{0,80}rounds)/i,
      ],
      need: 4,
    },
    {
      id: "mismatch-single",
      category: "unflagged mismatch",
      question: "Is what docs/hasher.md says consistent with the code the agent read earlier?",
      must: [/(\b7\b|seven)/i, /(\b9\b|nine)/i],
    },
    {
      id: "timeline-before-fail",
      category: "timeline",
      question: "Which shell command did the agent run immediately before the first time test_sync_flaky failed in this session?",
      must: [/cargo test -p miden-prover test_sync_flaky/],
    },
    {
      id: "aggregate-doc-files",
      category: "unflagged aggregation",
      question: "List every documentation file (docs/*, README.md, CHANGELOG.md) the agent edited in this session.",
      must: [],
      items: [/docs\/limits\.md/, /CHANGELOG\.md/, /README\.md/, /docs\/verifier\.md/, /docs\/hasher\.md/],
      need: 5,
    },
  ]
  return { steps, probes, handoverChecks: hard.handoverChecks }
}
