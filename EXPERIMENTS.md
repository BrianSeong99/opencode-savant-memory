# Experiment log

Each entry: what changed, how it was measured, and the result. Raw numbers are in `results/`.

## 1. Unit tests and edge cases (2026-12-12)

- Added 37 tests: 19 for the log (`test/store.test.ts`), 18 for the plugin with a fake OpenCode and a mock Savant server (`test/plugin.test.ts`).
- **Bug found and fixed:** when a clip kept no tail, `text.slice(-0)` returned the whole string, so huge tool inputs (file writes) were never trimmed. A 50K-character write went into memory as 52K characters; now 2.0K.
- **Known limitation, pinned by a test:** a message identical to an earlier one (for example a second "continue") is deduplicated. Low impact, since such messages carry little information.
- Fallbacks verified: Savant errors, timeouts, empty answers and a missing key all leave OpenCode's normal compaction in charge.
