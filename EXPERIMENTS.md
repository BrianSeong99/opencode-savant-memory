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

## 6. How Savant's prompt cache behaves (2026-12-12)

Why: shared mode puts other agents' work into every request. Whether that is affordable depends on what the cache keeps.
Method: `probe/cache-probe*.ts`, direct calls with an 80-93K-token prompt and a fresh nonce per series.

| Change to a cached request | Tokens served from cache |
|---|---|
| same prompt, new final question | 92,928 of 92,955 |
| new message added at the end | 92,928 of 101,214, then 101,120 of 108,895 on the next one |
| text added to the end of the last long message | 80,128 of 80,712 |
| an assistant turn added in between | 92,928 of 101,221 |
| one edit in the middle of the long message | 48,000 of 92,958 (everything before the edit) |
| last 2K characters removed | 0 |
| system prompt changed or extended | 0 |
| a short message inserted before the long one | 0 |
| three identical-prefix requests sent at once | first 0, the other two 80,128 of 80,182 |
| same request after 1, 2, 5 and 10 minutes idle | 54,400 of 54,490 every time |

**Reading:**
- The cache keeps the longest unchanged start of a request, in steps of 128 tokens. It survives at least 10 idle minutes.
- Anything added must go at the end. One changed byte near the start (the system prompt) costs the whole cache.
- Not every eligible request hits: 3 of 15 came back with 0 cached for no reason I could find. Budget for misses.
- The response carries no rate-limit headers, so the per-minute limit can only be found by hitting it.

**Changes made because of this:**
- The plugin's system text is now constant for a session. The briefing used to be pushed into the system prompt on a subagent's first request only, which changed the prompt's start on the second request (and dropped the briefing).
- Everything an agent is shown from the shared log is stored and re-inserted at the same position on every request.

## 7. Shared mode, first live runs (2026-12-12)

Setup: real OpenCode 2.5.1, Savant as coordinator and both subagents, `eval/swarm/run.ts`.

**Run 1 (codec task):** worked end to end. Window detected as 4,194,304 tokens, so both subagents got the raw log as catch-up and the full feed. 3 write announcements, 3 notes posted unprompted, 11 feed blocks, 73% of input tokens served from cache, $0.015 for the whole three-agent run.

**Pilot (4 tasks, both arms): shared 3/4, isolated 4/4.** The shared failure was caused by the plugin:
- The agent told to write `decoder.py` wrote `encoder.py` instead. Its catch-up showed the sibling's task as `[#2] USER (general …)  You are a subagent… Create encoder.py`, and it took that for its own task.
- The sibling then tried to write `encoder.py`, the guard refused it (correctly: another agent had just written that file), it accepted the existing file, and nobody wrote `decoder.py`.

**Fix:** a subagent's incoming task is labelled `INSTRUCTIONS TO <agent>`, the catch-up ends by naming the reader and pointing at its own task, and the system text says to do only your own task. Regression test added. The failure did not recur in 20 later shared runs.

**Lesson:** showing an agent more of what others were told can make it do their job. This is the "more context can hurt" risk, observed.

## 8. Shared vs isolated, ten tasks, two rounds (2026-12-12)

Hypothesis (written before the runs): on tasks where two agents must agree on a detail neither was told, shared mode cuts failures at least in half. If it does not, drop the idea.

Method:
- Ten small two-agent tasks, each hiding one decision (wire format, function names, file location, storage format, export style, column names, placeholder syntax, JSON keys, output folder, unit). `eval/swarm/tasks.ts`.
- A coordinator starts both subagents in one step with fixed prompts and does nothing else. Both arms use the same prompts, model and folder.
- Arms: `isolated` (plugin only records) and `shared`. The check is written into the folder after the agents stop.
- Every one of the 40 runs had two subagents overlapping in time and a coordinator that wrote nothing.

| | isolated | shared |
|---|---|---|
| passed | 18 of 20 | 19 of 20 |
| failures from a real mismatch between the two halves | 1 | 0 |
| failures from running out of time | 1 | 1 |
| total wall time | 1,960 s | 1,223 s |
| median time per run | 78 s | 49.5 s |
| pairs where this arm finished first | 5 | 15 |
| input tokens | 4.02M | 4.01M |
| share of input served from cache | 74% | 81% |
| cost | $0.228 | $0.197 |

Failures in detail:
- isolated, `people`, round 2: `ingest.py` wrote keys `first_name / last_name / birth_year`; `oldest.py` guessed `first / last / born` from the CSV header. Output was empty. This is the clash the idea is aimed at.
- both arms, `template`, round 1: the run hit the 240 s limit. In the isolated run the script had not been written yet. In the shared run my check also wrongly counted placeholders inside an HTML comment. Round 2 used a 420 s limit and the corrected check, and both arms passed.

**Result on the hypothesis: not shown.** Failures went from 2 to 1, which meets the rule on paper, but with 20 runs per arm that is one run's difference. Isolated agents rarely fail here because they share a folder: the second agent usually finds the first one's file on disk and follows it.

**What did show up, which I was not testing for:** shared runs finished sooner in 15 of 20 pairs, a median of 25% less wall time, at the same token count and slightly lower cost. If there were no real difference, 15 or more of 20 would happen about 4% of the time (two-sided sign test). I have not established why. Isolated agents slept or polled for the other file a little more often (6 shell sleeps in 5 runs against 3 in 3), and wrote more defensive code for formats they could not see.

**Limits of this evidence:**
- Tiny tasks: one file per agent, about a minute, about 200K tokens per run. Nothing here needs a long window; a short-window model could carry the same feed.
- Two runs per cell, one model, tasks I wrote myself.
- The speed result was found after the fact and needs its own test.
- Shared folders only. OpenCode 2.5.1 cannot give each subagent its own copy of the repo, which is where a shared log should matter most.

**Decision:** shared mode stays opt-in (`swarm: "shared"`). The default remains `briefing` plus the guard.

## 9. Five agents, one trading desk (2026-12-12)

Task (`eval/swarm/desk.ts`): five agents each build one part of a paper-trading desk at the same time: market data, signals, risk, broker, command line. `SPEC.md` fixes what the program prints to the cent and says nothing about how the parts talk to each other. The check replays two price files (one the agents never see) and compares every TRADE line and the final cash with a reference, 51 lines in all. Prices are invented; this says nothing about making money.

| | isolated 1 | shared 1 | isolated 2 | shared 2 |
|---|---|---|---|---|
| lines right | 51 of 51 | 51 of 51 | 51 of 51 | 51 of 51 |
| wall time | 428 s | 229 s | 374 s | 196 s |
| input tokens | 4.70M | 1.57M | 4.78M | 1.84M |
| output tokens | 129K | 43K | 124K | 51K |
| cost | $0.130 | $0.062 | $0.126 | $0.068 |

Runs were made one at a time, alternating modes. All five subagents overlapped in every run and the coordinator wrote nothing.

**Result:**
- Correctness is the same: every run matched the reference on every line. Isolated Savant agents do make five parts fit; they get there through the files on disk.
- Shared mode took 47% less time (425 s against 802 s over two runs), read 64% fewer input tokens and cost 49% less. Both pairs point the same way by a wide margin.
- Where the time goes in isolated mode: about 2.7 times the output tokens. The agents re-read each other's files as they change, wait, and rework.

**A batch I threw away:** the first attempt ran four swarms at once, 24 agents. One subagent never started: `429 Concurrent requests limit exceeded ... the limit is 10 requests in progress at a time`. OpenCode retried for 92 s and then failed that subagent, so its part was never written and the run scored 0 of 51. That was my test setup, not either mode, so the whole batch was discarded and rerun one swarm at a time.

**Limits of this evidence:** two runs per mode, one task that I wrote, one model, about four to seven minutes per run. The histories here are a few hundred thousand tokens per agent at most, so a shorter-window model could still carry them. No correctness gain has been shown anywhere yet.

**Replay:** `viz/` turns the plugin's own logs from two runs into a side-by-side pixel-art replay (`viz/build.py`, `viz/template.html`) and films it (`viz/record.mjs`). The published replay shows the first run of each mode.

## 10. Which part helps? Five modes on the trading desk (2026-12-12)

Section 9 compared shared mode with the weakest baseline. This run asks what the gain comes from, and whether a plan written before the agents start would do as well.

Same task and prompts as section 9, three runs per mode, one swarm at a time, order shuffled. `bun eval/swarm/run.ts --arms isolated,planfirst,briefing,shared-actions,shared --tasks desk --repeats 3 --shuffle 777`.

- **isolated**: the plugin only records.
- **plan first**: isolated, but the coordinator first writes `INTERFACES.md` (every function another part calls, its arguments and the exact shape of the data) and every agent is told to follow it.
- **briefing**: a subagent starts with Savant's briefing and can post notes. No live feed.
- **shared, no tool results**: the live feed without the other agents' tool results (`feed: actions`).
- **shared, everything**: the live feed with tool results (`feed: all`).

| mode | fully correct | seconds per run | median | input tokens (mean) | cost (mean) |
|---|---|---|---|---|---|
| isolated | 2 of 3 | 350, 600 (ran out of time), 453 | 453 s | 3.11M | $0.113 |
| plan first | 3 of 3 | 176, 311, 223 | 223 s | 0.87M | $0.041 |
| briefing | 3 of 3 | 250, 321, 350 | 321 s | 2.88M | $0.094 |
| shared, no tool results | 3 of 3 | 120, 177, 208 | 177 s | 1.62M | $0.054 |
| shared, everything | 3 of 3 | 188, 304, 188 | 188 s | 1.55M | $0.068 |

**Result:**
- **A written plan does as well as the shared log on this task, for less.** Plan first and both shared modes overlap in time (176 to 311 s against 120 to 304 s) and plan first used about half the tokens. With three runs each, the difference between a 223 s median and a 177 s median is not a finding.
- **Isolated is clearly the worst.** Slowest in the median, most tokens, and the only mode with a failure: one run was still going at the 10-minute limit with 6 of 51 lines right, after the coordinator had started seven subagents instead of five.
- **Notes alone are not enough.** The briefing mode sits between isolated and shared. The live feed is the part that saves the time.
- **The other agents' tool results add nothing measurable.** The feed without them was as fast and cost less. `feed` now defaults to `actions`.
- The write guard refused two writes in fifteen runs (one in briefing, one in shared without tool results). Both runs finished fully correct.

**What this means.** When the shape of the work is known before it starts, agreeing the interfaces up front buys what the shared log buys. The honest claim for shared mode is narrower: it gets the same result without anybody writing the plan, and it should matter most where a plan cannot be written, because what the agents need from each other is something one of them finds out halfway through. The trading desk is not that kind of task. Section 12 is built to be.

**Limits:** three runs per mode, one task, one model. The fifteen runs came from three batches (9, 5 and 1) because the test machine restarted twice; every run was still made alone. Isolated agents can read the recorder's log folder, which can only help that baseline.

## 11. Very large requests, and the limit that shapes a swarm (2026-12-12)

`probe/big-context-probe.ts` sends Rust source with one invented line hidden two thirds of the way in, asks for that line (nothing cached), asks a different question (cached), then asks six different questions at the same moment.

| request | first answer | hidden line found | cached repeat | six at once |
|---|---|---|---|---|
| 437K tokens | 9.9 s | yes | 4.0 s | 6 of 6 answered, slowest 8.4 s |
| 910K tokens | 20.6 s | yes | 5.5 s | 4 of 6; two refused |
| 1.81M tokens | 45.6 s | yes | 6.4 s | not tried |
| 3.22M tokens | 124.9 s | yes | 20.9 s | not tried |

**Result:**
- Savant read all four and found the line every time. Up to 1.8M tokens the first read takes about 23 to 25 s per million tokens; at 3.2M it was 39 s per million.
- The cache holds at every size. A cached repeat took 4 to 6.5 s up to 1.8M tokens and 21 s at 3.2M.
- **The per-minute limit is 5.5M tokens, and cached tokens count in full.** The refusal says so: `Tokens per minute limit exceeded ... the limit is 5,500,000 tokens per minute`. Eight requests of 910K tokens inside a minute went over it, although seven of them were cache hits.

**What this means for a swarm.** The 4M window and several agents pull against each other. One request at the full window is 73% of a minute's allowance. Seven agents holding 800K tokens each get one request a minute apiece. The number that decides how fast a swarm can go on one key is the sum of every agent's context times how often it calls, and anything that grows every agent's context (showing everyone all tool results) costs that much more on every later call.

**What changed in the plugin (0.3.1):**
- **Pacing.** All requests to SubQ from all agents of a task, and the plugin's own hand-over, briefing and recall calls, now wait their turn under one allowance (`tpm`, default 5,000,000) instead of being refused. First come, first served. It applies in `record` mode too, so a baseline run is throttled the same way as a shared one.
- **`feed` defaults to `actions`** (section 10).

## 12. A reading desk: agents read little, and the first difference in what they deliver (2026-12-13)

Task (`eval/swarm/docsdesk.ts`): five agents. Four each read one version of the Miden documentation (0.14 to 0.17; 1,087 Markdown files, 11M characters), the fifth reports what changed from version to version. Every finding has to quote its source word for word and name the file by its path under `corpus/`. A script checks every quote against the file. This was meant as a rehearsal for the filings desk (`eval/swarm/research.ts`), and it needs no outside data.

Eleven runs, one swarm at a time. "With an example" is the same brief plus one line showing a sample path.

| brief | mode | runs | runs where a reader's file paths could not be found | findings whose quote checked out | seconds per run | median |
|---|---|---|---|---|---|---|
| as written | isolated | 4 | 2 (3 of 16 readers) | 111 of 136, 102 of 169, 136 of 136, 135 of 135 | 220, 624, 785, 252 | 438 s |
| as written | shared | 4 | 0 (0 of 16 readers) | 130 of 130, 134 of 134, 138 of 138, 123 of 123 | 298, 331, 226, 180 | 262 s |
| with an example | isolated | 2 | 0 | 141 of 141, 148 of 148 | 306, 387 | |
| with an example | shared | 1 | 0 | 122 of 122 | 214 | |

**Result:**
- **Savant copies quotes exactly.** Every quote that pointed at a real file was in that file, in all eleven runs (1,420 quotes). The only failures were wrong file paths. Grading by quote works.
- **Isolated readers sometimes disagree on a convention the brief left open.** In two of four isolated runs, one or two readers wrote paths relative to their own version folder (`builder/migration/...` instead of `v0.16/builder/migration/...`), which made all of their findings unusable to the script. It did not happen in any of four shared runs. In the shared logs the agents can be seen settling it: "ids v017-N ... file relative to corpus/. Other readers may want to match."
- **Four runs each is too few to call that established** (3 of 16 readers against 0 of 16 could come from chance about one time in nine). And one example line in the brief removed it without any sharing. It is the same pattern as section 10: the shared log covers for what the instructions leave open.
- **Nobody reads more than the deliverable makes them.** In every run the agents quoted 21 to 29 of the 467 documents of any size, kept their contexts under 165K tokens and finished in minutes. They found the migration guides and stopped. A task only becomes long for Savant if breadth is something the score demands.
- **Pacing never had to act**, so it was checked separately: with the allowance set to 120,000 tokens a minute on a two-agent task, requests waited up to 50 s inside the plugin, OpenCode carried on, and the shared run still passed (137 s against about 50 s unthrottled).
- The pacer's token estimate was 13% to 20% above SubQ's own count on these runs (74 requests), so the default allowance of 5.0M is in effect about 4.2M real tokens a minute.

**Correction (section 13):** the times in this table should not be compared between modes. SubQ generated at about half speed in three of the four isolated runs and in one of the four shared runs. Among the runs where it was fast, isolated took 220 and 252 s and shared 298, 226 and 180 s: no difference. What does differ is the work: isolated runs took 89 to 118 steps, shared runs 67 to 76.

**What changed because of this:** the filings desk now scores breadth and cross-document work, not just a minimum of findings: a point for every document quoted by anyone, findings that compare two filings count separately, and the price work has to be tied to findings other agents made (`eval/research/check_research.py`, tested by `eval/research/test_check.py`).

## 13. The filings desk: seven agents, 139 SEC documents (2026-12-13)

Task (`eval/swarm/research.ts`): seven agents work at the same time as a research desk on NVIDIA through 2025. The material is 139 documents from SEC EDGAR (annual and quarterly reports and earnings releases of NVIDIA, four customers, three rivals and two suppliers, filed November 2024 to December 2025; 11.6M characters, about 3.2M tokens) plus daily prices. Six agents each own a part (NVIDIA's reports, NVIDIA's earnings releases, customers, rivals, supply, market); the seventh writes the conclusions.

A script scores everything (`eval/research/check_research.py`, 401 points): 115 numbers against the SEC's own structured data, every finding's quote against the filing word for word, one point per filing quoted by anyone, findings that compare two filings, NVIDIA's next-day price move for dates tied to other agents' findings, and four dated decisions that may only cite documents filed by then. The answer key is copied in after the agents stop. No profit is scored and none of this is investment advice.

Three runs, one swarm at a time, same prompts. `bun eval/swarm/run.ts --arms shared-actions,isolated --tasks research --timeout 2400`.

| run | score | numbers right | findings with exact quotes | filings quoted | agents finished | steps | tokens generated | input tokens | cost | time | SubQ speed |
|---|---|---|---|---|---|---|---|---|---|---|---|
| shared | 399 of 401 | 115 of 115 | 176 of 176 | 80 of 81 | 7 of 7 | 246 | 268K | 20.9M | $0.43 | 11 min 07 s | 119 tokens/s |
| isolated, first | 207 of 401 | 72 of 115 | 78 of 78 | 43 of 81 | 1 of 7 | 324 | 300K | 14.9M | $0.42 | ended at 15 min 57 s | 51 tokens/s |
| isolated, second | 397 of 401 | 112 of 115 | 186 of 187 | 81 of 81 | 7 of 7 | 397 | 447K | 36.8M | $0.72 | 27 min 24 s | 91 tokens/s |

**Result:**
- **The desk works.** In both finished runs every graded number but at most three matched SEC data, no two agents reported conflicting values, every finding's quote but one was in its filing word for word, all four decisions cited only earlier documents, and nearly every filing was quoted. (Twelve fact rows per run quoted only the bare number, which is shorter than the check accepts as a quote; the number itself was still graded.) Largest context held by one agent: 210K tokens.
- **Sharing did not change the quality.** 399 against 397 points.
- **Sharing reduced the work.** The shared run took 38% fewer steps, generated 40% fewer tokens, read 43% fewer input tokens and cost 40% less than the isolated run that finished. This matches sections 10 and 12 (30% to 60% fewer steps).
- **The first isolated run is not a result about sharing.** SubQ generated at 51 tokens a second during it, less than half the speed of the shared run, and OpenCode ended the run at 15 min 57 s while six agents were still working (it stopped waiting for background agents once the first one finished). Its 207 points are what was on disk at that moment.
- **Pacing barely had to act.** By the plugin's estimate the busiest minute of each finished run sent 4.9M tokens, right at the 5.0M allowance. One request was held for 3 s. No request was refused by SubQ and the plugin logged no errors.

**SubQ's speed varies by a factor of two between runs, and that changes how to read every time in this file.** Measured as tokens generated per second while a reply was streaming, the median per run was about 105 to 153 in 18 of 29 runs and about 51 to 91 in the other 11, and flat within a run. It was on the slow side in 7 of 11 isolated runs, 3 of 12 shared runs and 1 of 6 others, which may be chance. A run on the slow side takes about twice as long whatever the plugin does. Steps taken and tokens generated do not depend on it, so the runner now records both, with the speed, for every run:

| task | mode | runs | steps (median) | tokens generated (median) |
|---|---|---|---|---|
| trading desk (section 10) | isolated | 3 | 98 | 126K |
| | plan written first | 3 | 44 | 22K |
| | briefing | 3 | 87 | 106K |
| | shared, no tool results | 3 | 60 | 46K |
| | shared, everything | 3 | 41 | 32K |
| reading desk (section 12) | isolated | 4 | 102 | 94K |
| | shared | 4 | 72 | 78K |
| filings desk | isolated (finished run) | 1 | 397 | 447K |
| | shared | 1 | 246 | 268K |

So the conclusion of section 10 stands on steps as it did on seconds: isolated is the most work, a plan written first is the least, shared is close to the plan. The time medians in section 12 do not stand (see the correction there).

**Limits:** one finished run per mode on this task. SubQ was 24% slower during the finished isolated run than during the shared one, so the 59% difference in time overstates the effect; the difference in steps and tokens does not depend on that. Whether the slower speed also changes how the model works step by step is not known. The agents never needed more than a twentieth of Savant's window, so this was a test of breadth and coordination, not of long context.

**Replay:** `viz/build_research.py` turns the two finished runs' logs into a side-by-side page (`viz/research.html`), replayed by steps taken, not by the clock.

## 14. Every filing in one prompt: the audit (2026-12-13)

Section 13 never needed Savant's long window: no agent held more than 210K tokens. This test does. It puts all 139 filings and the price files into a single request, 2.69M tokens, and asks Savant to check the desk's own findings against them, with no index and no retrieval step.

So that the result can be scored, the findings are prepared first (`eval/research/audit_set.py`, seeded):
- All 176 findings from the shared run of section 13 are given as bare statements: no quote, no file name, only the company and the filing date.
- 24 of them are altered to be false. One figure the finding rests on is changed by 30% to 45%, and the new figure must not appear anywhere in the documents the finding cited.

`eval/research/audit.ts` sends the documents first and 44 statements per request, so every request holds every document and the later ones reuse SubQ's cache. For each statement Savant answers supported, contradicted or not found, and quotes the line that settles it. `eval/research/audit_score.py` scores the answers. Raw answers and the set are in `results/audit-research-1/`.

| | |
|---|---|
| Altered statements caught | **24 of 24**, each with the figure the filing really gives |
| Unaltered statements not confirmed | 6 of 152 |
| of which real mistakes by the desk | 2 (checked by hand in the filings) |
| of which false alarms | 4 |
| Lines Savant cited that are in the named document word for word | 161 of 173 |
| Largest single request | 2,690,136 tokens (149 documents, 11.8M characters) |
| Requests | 5 (four of 44 statements; one more for 3 statements the fourth ran out of room for) |
| Time per request of 44 | 379 to 506 s, almost all of it writing the answer; first words after 9 to 14 s |
| Cost of the five requests | $0.21 at list price, with the documents served from cache each time |

**The two real mistakes** are the kind a quote check cannot catch, because the quote is real and the reasoning is wrong:
- One finding said NVIDIA's China revenue fell 45%, from $5,416M to $2,973M. Both numbers are in the filings, but in different ones. In its November 2025 report NVIDIA changed how it counts revenue by country (customer headquarters, where it used to be billing location) and recast the earlier quarter to $8,142M. On one basis the fall is 63%. Savant quoted the recast line.
- One finding said NVIDIA's third-quarter filing booked the $4.5 billion H20 charge. The filing says it was incurred in the first quarter.

**The four false alarms:** three next-day price moves that are right by the price file, which Savant answered "not found" without doing the arithmetic, and one statement joining two companies where it confirmed only one half.

**What this shows and what it does not:**
- A model that can hold the whole document set can audit claims against it directly, and here it did so without missing a planted error.
- The planted errors are all of one kind, a wrong figure. Wrong directions, wrong companies or subtly wrong reasoning were not planted, though the two real catches are of that harder kind.
- One run, one seed. The twelve cited lines that are not word for word are close paraphrases of table rows, so quotes from an audit like this still need the script.
- All five requests found the documents already in SubQ's cache, because an earlier attempt had read them. A first, uncached read of this size took about two minutes in section 11.
- A request that streams nothing for five minutes was cut off on the way (connection reset), so the audit reads its answers as a stream. The plugin's own Savant calls do not stream yet; a recall over files whose answer takes longer than that to write would fail the same way.

**In the plugin (0.4.0):** the same request is available to any agent as `memory_recall` with `files`: the named files or folders are read in full, in path order, ahead of the task's history. Tested in `test/recall-files.test.ts`. The audit above was run by script after the desk had finished, not by an agent during the run.

## Open issues

- **Hand-over speed:** 142 s over 1M tokens vs about 42 s for a normal compaction. Ideas: write the hand-over in the background before the window fills, or update the previous hand-over instead of rewriting it.
- **The plugin's Savant calls do not stream.** A very large read with a long answer can be cut off after five silent minutes (section 14).
- **Long context in a swarm is untested:** the largest run so far is seven agents for 27 minutes, and no agent has held more than 210K tokens. Agents read as little as the deliverable allows.
- **Times depend on SubQ's speed at that moment** (section 13). Compare runs by steps and generated tokens, or repeat them.
- **OpenCode ended one run while six agents were still working**, 15 minutes after they were started, when the first one finished. Cause not found; a second run of 27 minutes was not affected.
- **No gain over a written plan has been shown** (section 10). The case for shared mode now rests on tasks where the plan cannot be written first.
- **Writes through the shell are invisible** to the guard and to announcements (`sed -i`, `echo >`, generators).
- **Rate limits:** SubQ allows 10 requests in progress at a time on this key, so a swarm of more than about eight agents loses subagents. The plugin paces tokens per minute (section 11) but not requests in progress, and its token count is an estimate from characters, not SubQ's own count.
- **Cache misses without a cause:** 3 of 15 eligible probe requests.
