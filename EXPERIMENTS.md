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

## 4. Unflagged suite at 1M tokens: the result that separates the approaches (2026-12-12)

Suite: `eval/scenario-unflagged.ts`, 7 questions about things nobody pointed out when they happened, on the same busy 1M-token history (4,570 entries):
- three needles buried in tool output (a build warning, a benchmark number, a commit hash);
- five silent mismatches, where the agent later wrote docs that contradict a tool output it saw earlier (asked as one "list every mismatch" audit, plus one targeted check);
- a timeline question and a list-every-doc-file question.

| Arm | Score | What failed |
|---|---|---|
| **memory** (Savant reads 993,184 tokens) | **7/7** | nothing. Found all 5 doc-vs-code mismatches, each with both entry citations. |
| baseline (OpenCode compaction, 6 rounds) | 2/7 | 2 of 3 needles, both mismatch questions, the timeline question. Its answer: the checkpoint "does not contain the text the agent wrote into those files, nor the tool outputs". |
| retrieval (BM25, 8K budget) | 4/7 | commit-hash needle, both mismatch questions |
| retrieval (BM25, 64K budget) | 4/7 | same three. It found the doc edits by keyword but not the tool outputs they contradict: "Tool output in memory: Not in memory". |

Memory latency: median 5.7 s per question, 3.7-26 s range, 100% warm-cache hits.

**Hard + unflagged combined (25 questions, 1M tokens):** memory 25/25, OpenCode compaction 20/25, keyword retrieval 18/25.

**Reading:**
- A summary keeps what looked important when it was written. Retrieval finds what shares words with the question. Neither can answer a question that needs two unflagged, unrelated-looking entries side by side. Reading everything can.
- This is the contest's first criterion (a result "a short-context model with retrieval couldn't match"), measured.

**Limits of this evidence:**
- Synthetic history, one seed, one run per arm; model answers vary run to run. Scoring is by regex, spot-checked by hand.
- The retrieval baseline is simple: single-shot BM25 over log entries. A tuned multi-step retriever would likely recover the needles. It would still have no keyword path to a contradiction nobody knows about.
- This measures answering questions from memory, not whether an agent finishes a real task better. That end-to-end run is still to do.
- Another empty-answer mode showed up (finish reason `stop`, reasoning only). The client now retries any empty answer once; test added (42 total).

## 5. Optimization attempt: low reasoning effort (2026-12-12)

Change: `reasoning_effort: "low"` on recall (now possible through the `extra` option).

| Setting | Unflagged suite | Median latency |
|---|---|---|
| default | 7/7 | 5.7 s |
| low | 7/7 | 5.5 s |

**Result: no measurable gain.** Latency is dominated by reading the 1M-token prompt, not by reasoning. Kept the default.

## Open issues

- **Hand-over speed:** 142 s over 1M tokens vs about 42 s for a normal compaction. Ideas: write the hand-over in the background before the window fills (OpenCode does this for its own summaries), or update the previous hand-over instead of rewriting it.
- **Swarm:** in the smoke test only the main agent used `memory_post`, and one recall after a compaction got no cache hit (0 of 97K tokens). Needs a targeted test.
- **Cache lifetime is unknown.** Hits were 100% for calls seconds apart; a call a few minutes later with a changed request parameter was cold.
