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
