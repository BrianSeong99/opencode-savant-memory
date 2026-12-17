# opencode-savant-memory

Shared long-term memory for [OpenCode](https://opencode.ai) agents and agent teams, backed by [SubQ Savant](https://subq.ai) and its 4M-token window.

Agents working in parallel normally cannot see each other, and a long session forgets by summarizing itself. This plugin gives every agent of a task one memory: an append-only log on your disk that all of them write to and read from, and that Savant can read in full, together with whole folders of files, when it matters.

It does four things:

1. **Shared memory for agents working in parallel.** Every agent and subagent writes to one log. A subagent starts with what the task already knows, and in shared mode each agent is shown what the others said and did since its own last step. A guard stops one agent from writing over another's newer work. On a seven-agent research task this gave the same score in 38% fewer steps and at 40% less cost.
2. **Recall.** Every agent and subagent gets a `memory_recall` tool that answers questions from the complete log, with citations.
3. **Recall over whole documents.** `memory_recall` can also read files or folders in full, all at once, in the same request as the history: about 3M tokens fit. An agent on any model can ask one question over every document of a project, with no index and no retrieval step.
4. **Hand-overs from the full history.** When an agent's window fills, Savant writes the hand-over note from the complete log, not from the previous summary.

Your agents can run on any model. Savant is only required for the hand-overs, recall and briefings, and for agents that should carry very long shared histories themselves.

## How this uses Savant

Each of these is one request that only works because the model can read millions of tokens at once:

| When | What Savant reads in one request |
|---|---|
| The working agent's window fills | The complete log of the task, to write the hand-over. A summary of a summary never happens. |
| An agent calls `memory_recall` | The complete log, including what every subagent said and did. |
| An agent calls `memory_recall` with `files` | Those files in full plus the log. In the test below that was 139 SEC filings, 2.69M tokens, in a single request. |
| A subagent starts (briefing mode) | The complete log so far, to tell the newcomer what matters for its part. |

The files come first in the request and are sent in path order, so a second question over the same files starts with the same bytes and SubQ serves the read from its cache at a tenth of the price. All of these requests, and the agents' own, wait their turn under SubQ's per-minute token limit.

## Install

Requires OpenCode 2.5 or later and a SubQ API key.

```sh
opencode plugin add 'git+https://github.com/BrianSeong99/opencode-savant-memory.git'
export SUBQ_API_KEY=...
```

That adds the plugin to your global OpenCode config with the defaults. To set options, change the entry in `opencode.json` to the long form:

```jsonc
{
  "plugins": [
    {
      "package": "git+https://github.com/BrianSeong99/opencode-savant-memory.git",
      "options": { "swarm": "shared" }
    }
  ]
}
```

For one project only, copy this repository into `.opencode/plugins/savant-memory/` instead. OpenCode asks you to approve a project plugin before it runs.

## Settings

Every setting can be given as an option or as an environment variable. The environment variable wins.

| Option | Environment variable | Default | What it does |
|---|---|---|---|
| `mode` | `SAVANT_MEMORY_MODE` | `memory` | `memory`: everything below. `record`: only keep the log. `off`: do nothing. |
| `swarm` | `SAVANT_MEMORY_SWARM` | `briefing` | How agents on one task share. `briefing`: a subagent starts with a short briefing written by Savant, and agents can post notes. `shared`: each agent is also shown what the others did since its last step. `off`: nothing is shared. |
| `guard` | `SAVANT_MEMORY_GUARD` | on unless `swarm` is `off` | Refuse a write to a file another agent changed since this agent last read it. |
| `announce` | `SAVANT_MEMORY_ANNOUNCE` | on in `shared` | Put a line with a short preview in the shared log before a file is written. |
| `feed` | `SAVANT_MEMORY_FEED` | `actions` | In shared mode, what an agent is shown of the others' work. `actions`: everything except tool results. `all`: everything. `auto`: `all` when the agent's model reads 900K tokens or more, otherwise `actions`. |
| `maxRecallChars` | | `13500000` | Most characters one `memory_recall` with `files` may send, files and history together (about 3.5M tokens). Files that do not fit are named in the answer. |
| `tpm` | `SAVANT_MEMORY_TPM` | `5000000` | Tokens per minute that all agents of a task together may send to SubQ. Requests wait their turn instead of being refused. `0` turns pacing off. |
| `catchup` | `SAVANT_MEMORY_CATCHUP` | `auto` | In shared mode, how a subagent starts. `full`: the raw log so far. `briefing`: Savant's summary. `none`. `auto`: `full` on a long window, otherwise `briefing`. |
| `apiKey` | `SUBQ_API_KEY` | | Your SubQ key. Without it the plugin still records, guards and shares; hand-overs fall back to OpenCode's own and recall says it is unavailable. |
| `model` | `SAVANT_MEMORY_MODEL` | `subq-savant-latest` | The Savant model used for memory. |
| `baseURL` | `SUBQ_BASE_URL` | `https://api.subq.ai/v1` | |
| `dir` | `SAVANT_MEMORY_DIR` | `.opencode/savant-memory` | Where the log lives. |
| `redact` | `SAVANT_MEMORY_REDACT` | `true` | Strip secrets before anything is logged. |
| `redactPatterns` | | `[]` | Extra regular expressions to strip. |
| `maxHistoryChars` | | `11500000` | Largest history sent to Savant (about 3.3M tokens). Older entries are dropped first. |
| `feedMaxChars`, `catchupMaxChars` | | `2000000`, `6000000` | Upper bounds on one feed block and on a catch-up. The plugin also caps them at 15% and 40% of the agent's window. |
| `clipHead`, `clipTail` | | `2000`, `800` | Characters kept from the start and end of a long tool result. |
| `timeoutMs`, `briefingTimeoutMs` | | `300000`, `90000` | |

A setting the plugin does not understand falls back to its default and is reported in the events file.

## How it works

**The log.** Before every model request the plugin appends any new messages to `<dir>/<session>.jsonl`. Subagents write into their top-level session's log. Long tool results are trimmed to their start and end. Nothing is ever removed.

**Hand-over.** When OpenCode starts a compaction, the plugin sends the full log to Savant and hands OpenCode the note it writes: goal, user rules, done so far, tried and failed, decisions, current state, next steps. If Savant fails or there is no key, OpenCode compacts the usual way.

**Recall.** `memory_recall({ question })` sends the full log and the question to Savant. Because the log only grows at the end, repeated questions are served almost entirely from Savant's prompt cache.

**The guard.** There are no locks. Each read and write of a file by each agent is one line in an ordered journal. A write goes ahead when no other agent has touched the file since this agent last read or wrote it. Otherwise that one tool call fails with a message saying who changed the file and to read it again. After two refusals the write goes through, so an agent can never be stuck. With one agent the guard does nothing.

**Shared mode.** On each request, an agent is given a block with the log entries the other agents added since its last step. Blocks are stored and put back in the same position on every later request, so a request only ever grows at its end and the prompt cache keeps hitting. After a compaction the blocks are dropped, because the hand-over was written from the whole log.

Files in the log folder:

| File | Contents |
|---|---|
| `<session>.jsonl` | the log |
| `<session>.feed.jsonl` | what each agent was shown, and where |
| `<session>.files.jsonl` | the guard's journal of reads and writes |
| `<session>.events.jsonl` | timings, token counts, refusals and errors |

## What leaves your machine

- The log stays on disk. A `.gitignore` is written into the log folder on first use so it cannot be committed by accident.
- The log's text is sent to SubQ when a hand-over, a briefing or a recall is needed. Nothing is sent without an API key.
- Secrets are stripped before anything is written: common key and token formats, private key blocks, passwords in URLs, `.env`-style values, quoted literals assigned to secret-sounding names, and the values of secret-sounding environment variables. This is a filter for well-known shapes, not a guarantee. Add your own with `redactPatterns`.
- In shared mode, what one agent read is shown to the others. A web page or file with hostile text in it reaches every agent, labelled as a record and not as instructions. Use `feed: "actions"` to leave tool results out.

## Limits

- The guard and the announcements only see OpenCode's `edit`, `write` and `patch` tools. A file changed through the shell (`sed -i`, a generator, `git checkout`) is invisible to them.
- Hand-overs over a very long history are slow: 142 s over 1M tokens in my test, against about 42 s for a normal compaction.
- Shared mode has been tested with two, five and seven subagents on tasks of one to eleven minutes. No agent has yet needed more than 210K tokens of context.
- SubQ allows 5.5M tokens a minute on my key, cached tokens included, and 10 requests in progress at a time. The plugin paces tokens per minute across all agents of a task (its count is an estimate from characters). It does not limit requests in progress, so keep a swarm to about eight agents.
- On a task whose interfaces can be written down before the agents start, a written plan did as well as shared mode and cost less (see Results).

## Results

All numbers and methods are in [EXPERIMENTS.md](EXPERIMENTS.md), including what did not work.

**Memory against compaction and retrieval** (synthetic 1M-token task history, 25 questions): memory 25 of 25, OpenCode's compaction 20, keyword retrieval 18. On anything the user said outright, all three tie. The gap is entirely on details nobody flagged as important and on contradictions between two entries.

**Shared against isolated** (ten two-agent tasks in real OpenCode, two rounds, 40 runs):

| | isolated | shared |
|---|---|---|
| passed | 18 of 20 | 19 of 20 |
| median time per run | 78 s | 49.5 s |
| cost | $0.228 | $0.197 |

On a harder five-agent task (one trading desk in five parts, checked to the cent), three runs per mode:

| | fully correct | median steps | tokens generated | median time | cost |
|---|---|---|---|---|---|
| isolated | 2 of 3 | 98 | 126K | 453 s | $0.113 |
| isolated, coordinator writes the interfaces first | 3 of 3 | 44 | 22K | 223 s | $0.041 |
| briefing and notes only | 3 of 3 | 87 | 106K | 321 s | $0.094 |
| shared, without tool results (the default) | 3 of 3 | 60 | 46K | 177 s | $0.054 |
| shared, everything | 3 of 3 | 41 | 32K | 188 s | $0.068 |

Read the steps and tokens before the times: SubQ's generation speed differed by a factor of two from run to run (about 60 or about 130 tokens a second), in every mode, so seconds partly measure the API at that moment.

Shared mode beats isolated agents clearly. It does not beat a plan written up front: those overlap, and the plan is cheaper.

Then every filing went into one prompt. All 139 filings and the price files, 2.69M tokens, were put in a single request and Savant was asked to check the desk's 176 findings against them, 44 per request, with no index and no retrieval. Twenty-four of the findings had been altered to be false:

| | |
|---|---|
| Altered findings caught | 24 of 24 |
| Real mistakes found that nobody planted | 2 |
| False alarms | 4 of 150 true findings |
| Cost of the five requests | $0.21 |

One of the real mistakes: a finding compared NVIDIA's China revenue across a change in how NVIDIA counts it and called a 63% fall a 45% fall. Both numbers were real quotes from two filings a year apart. `memory_recall` with `files` gives any agent this same request.

On the largest task so far, seven agents read 139 SEC filings around NVIDIA (11.6M characters) and reported numbers, quoted findings and dated decisions, all scored by script against SEC data and the filings themselves:

| | score | numbers right | steps | tokens generated | cost | time |
|---|---|---|---|---|---|---|
| shared | 399 of 401 | 115 of 115 | 246 | 268K | $0.43 | 11 min |
| isolated | 397 of 401 | 112 of 115 | 397 | 447K | $0.72 | 27 min |

Same quality; with the shared log the team took 38% fewer steps and cost 40% less. One finished run each, and SubQ was 24% slower during the isolated one, so read the steps, not the minutes.

On a reading task (five agents over four versions of a documentation set, every finding quoted word for word and checked by script, four runs per mode): in two of four isolated runs a reader named its files in a way the others did not, which made all its findings unusable; that did not happen in four shared runs, and one example line in the brief also prevented it. Isolated runs took 89 to 118 steps, shared runs 67 to 76. Four runs is too few to call the difference in output established.

On the two-agent tasks the difference in passes is one run, so it shows nothing. Agents in one folder mostly find each other's files and follow them. What shared mode saves is the time they spend doing that. Where it should matter most is work that cannot be planned first, because what one agent needs is something another finds out halfway through. For now shared mode is opt-in.

## A second experiment: what four medical traditions saw

[`eval/medmap/`](eval/medmap/) uses Savant directly, without the plugin, on a corpus far bigger than its window. It asks which illnesses classical physicians in China, Korea, India and the Greco-Roman world described in the same way, judged only by what they observed.

- **Corpus:** 21 classical medical books, 11.4M tokens by Savant's own count, 2.7 times its 4M window. All public domain; [`fetch_corpus.py`](eval/medmap/fetch_corpus.py) lists every source.
- **Reading:** Savant read the corpus in 680 parts and wrote one card per illness: the observed features in plain English, an exact quote, and any book the passage cites. 13,573 cards survived the checks; 435 were dropped because their quote was not in the book word for word, 113 because they used a modern disease name.
- **Matching:** every matching request held all 13,573 cards (about 0.5M tokens) with the illness names removed, and found partners for 80 cards at a time. A match counts only if each card shares three observations that fewer than 2% of all cards have.
- **Rules first:** [`RULES.md`](eval/medmap/RULES.md) was committed before any run; every later change is listed at its end with the reason.

| | result |
|---|---|
| Descriptions with a match, in a sample of 1,063 | 80 |
| The same, with observations shuffled between cards | 2 |
| Known pairings found with names hidden | 4 of 10 (epilepsy, leprosy, diabetes, dropsy) |
| False alarms on the control (smallpox in the Hippocratic writings) | 0 |
| Korea–China matches where the Korean book cites the Chinese one | 129 of 141 |
| China–Greece matches, no known contact | 43 |
| Cost | about $8 |

Three examples, checked by hand against the books: the Hippocratic writings (c. 400 BC) and Sun Simiao's *Qianjin yaofang* (652 AD) both say the jaw slips out when the mouth is opened too wide and keeps it from closing, and both put it back by taking the chin in the fingers. Aretaeus (c. 150 AD) and the *Qianjin yifang* (682 AD) both describe leprosy destroying the nose and taking fingers. All four traditions describe a falling sickness with foam at the mouth after which the patient comes back to himself.

Limits: one run; the matcher missed six of the ten known pairings (malaria, jaundice, tetanus, the cholera-like illness, goitre, consumption); only 284 of 4,183 non-Chinese cards found a partner; "no known contact" means none we know of, not proof of independence. This is a study of old texts, not medical advice. Results are in [`results/medmap-1/`](results/medmap-1/) and the replay is [`viz/medmap.html`](viz/medmap.html).

## Development

```sh
bun install
bun test            # 127 tests, no network
bun run typecheck
bun eval/run.ts --suite unflagged --sizes 1000000       # needs SUBQ_API_KEY
bun eval/swarm/run.ts --arms isolated,shared            # needs SUBQ_API_KEY and opencode
```

## License

MIT
