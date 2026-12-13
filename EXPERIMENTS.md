# Experiment log

Each entry: what changed, how it was measured, and the result. Raw numbers are in `results/`.

## 1. Unit tests and edge cases (2026-12-12)

- Added 37 tests: 19 for the log (`test/store.test.ts`), 18 for the plugin with a fake OpenCode and a mock Savant server (`test/plugin.test.ts`).
- **Bug found and fixed:** when a clip kept no tail, `text.slice(-0)` returned the whole string, so huge tool inputs (file writes) were never trimmed. A 50K-character write went into memory as 52K characters; now 2.0K.
- **Known limitation, pinned by a test:** a message identical to an earlier one (for example a second "continue") is deduplicated. Low impact, since such messages carry little information.
- Fallbacks verified: Savant errors, timeouts, empty answers and a missing key all leave OpenCode's normal compaction in charge.

## 2. Basic suite against real Savant: every arm passes, so the suite is too easy (2026-12-12)

Setup: a 1M-token synthetic coding session (4,440 log entries built from real Rust source, shell runs and chatter) with 10 planted events and 8 questions. Same model (Savant) answers in every arm.

| Arm | Probes | Notes |
|---|---|---|
| memory (Savant reads all 992,795 tokens) | 8/8 | median 6.9 s per question, 100.0% of the prompt served from cache after the first call; hand-over note carries 6/6 key facts |
| baseline (OpenCode compaction, 200K window, 6 rolling compactions) | 8/8 | final checkpoint carries 6/6 key facts |
| retrieval, BM25 top entries, 8K-token budget | 8/8 | |
| retrieval, BM25, 64K-token budget | 8/8 | |

**Reading:** this suite does not separate the approaches. It has only ~10 important events in 1M tokens of noise (a summary keeps them easily), and every question shares keywords with its evidence (keyword search finds them easily). It does show the memory arm works at 1M tokens and that caching holds.

Also found: 9 back-to-back 1M-token requests tripped SubQ's tokens-per-minute limit (HTTP 429). Added retry with backoff to the client (`retries`, `retryDelayMs`) and two tests.

**Next:** a hard suite (`eval/scenario-hard.ts`) with the cases the literature says summaries and retrieval fail on: 60 dense decisions, list-everything questions, silent rule violations, a value updated without naming it, corrections that only make sense in context, and conflicting subagent work.

## 3. Hard suite at 1M tokens: found a real bug, then an honest tie (2026-12-12)

Suite: `eval/scenario-hard.ts`, 18 questions over a 1M-token history (4,534 entries): 60 dense decisions (10 sampled), list-every-rejected-crate, two silent rule violations, a port changed twice (the second time without naming it), five "no, not like that" corrections, two subagents making incompatible choices, a failed attempt, and an abstention check.

### Run v3 (first attempt)

| Arm | Score |
|---|---|
| memory | 17/18. The one miss was an **empty answer**. |
| retrieval (BM25, 8K and 64K budgets) | 14/18. Failed list-everything, both audits, and the deictic corrections. |
| baseline | invalid: one compaction came back empty and wiped the checkpoint |

**Bug found:** Savant's reasoning tokens count against `max_tokens`. On a hard question the model spent all 4,000 tokens thinking and returned no text. The same thing emptied a baseline compaction and the memory hand-over. In the plugin this would have silently fallen back to normal compaction on exactly the hardest hand-overs.

**Fix:** an empty answer with `finish_reason: "length"` is retried once with 4x the room; defaults raised (recall 16K, hand-over 32K). Two new tests (41 total).

### Run v4 (after the fix, baseline given OpenCode's real 32K summary allowance)

| Arm | Probes | Key facts in hand-over | Speed |
|---|---|---|---|
| memory (Savant reads 992,841 tokens) | **18/18** | 10/10 | median 7.0 s per question, 100% warm cache; hand-over 142 s |
| baseline (OpenCode compaction, 6 rounds) | **18/18** | 10/10 (and all 60 dense values) | answers in ~2 s from a 17K-token context; 6 compactions took 255 s in total (avg 42 s) |
| retrieval (from v3) | 14/18 | n/a | ~3-8 s |

**Reading, honestly:**
- Memory beats single-shot keyword retrieval on questions with no keyword link to their evidence (list-everything, audits, deictic corrections): 18/18 vs 14/18.
- Memory does **not** beat OpenCode's compaction here. When the important content is things the user said out loud, a well-templated rolling summary keeps all of it, even 60 small config values, in about 6K characters. This matches the paper "Benchmarks Are Surprisingly Compaction-Friendly" (arXiv 2610.31778).
- The memory hand-over is slower: 142 s for one hand-over over 1M tokens vs about 42 s per normal compaction.

**Next:** test what a summary cannot keep by construction: details nobody flagged at the time (`eval/scenario-unflagged.ts`).
