# opencode-savant-memory

Memory for [OpenCode](https://opencode.ai) that keeps the whole task, backed by [SubQ Savant](https://subq.ai) and its 4M-token window.

OpenCode keeps a session going by summarizing it when the window fills. A summary keeps what looked important at the time. This plugin keeps everything instead, in an append-only log on your disk, and uses Savant to read all of it when it matters.

It does three things:

1. **Hand-overs from the full history.** When the window fills, Savant writes the hand-over note from the complete log, not from the previous summary.
2. **Recall.** Every agent and subagent gets a `memory_recall` tool that answers questions from the complete log, with citations.
3. **A shared log for agents working in parallel.** Subagents start with what the task already knows. A guard stops one agent from writing over another's newer work. In shared mode, each agent also sees what the others did since its last step.

Your agents can run on any model. Savant is only required for the hand-overs, recall and briefings, and for agents that should carry very long shared histories themselves.

## Install

Requires OpenCode 2.5 or later and a SubQ API key.

```sh
opencode plugin add 'git+https://github.com/<owner>/opencode-savant-memory.git'
export SUBQ_API_KEY=...
```

That adds the plugin to your global OpenCode config with the defaults. To set options, change the entry in `opencode.json` to the long form:

```jsonc
{
  "plugins": [
    {
      "package": "git+https://github.com/<owner>/opencode-savant-memory.git",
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
| `feed` | `SAVANT_MEMORY_FEED` | `auto` | In shared mode, what an agent is shown of the others' work. `all`: everything. `actions`: everything except tool results. `auto`: `all` when the agent's model reads 900K tokens or more, otherwise `actions`. |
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
- Shared mode has been tested with two and five subagents on tasks of one to seven minutes, nothing longer.
- SubQ limits tokens per minute and, on my key, allows 10 requests in progress at a time. A swarm with more agents than that loses subagents to rate-limit errors. The plugin retries its own calls with backoff.

## Results

All numbers and methods are in [EXPERIMENTS.md](EXPERIMENTS.md), including what did not work.

**Memory against compaction and retrieval** (synthetic 1M-token task history, 25 questions): memory 25 of 25, OpenCode's compaction 20, keyword retrieval 18. On anything the user said outright, all three tie. The gap is entirely on details nobody flagged as important and on contradictions between two entries.

**Shared against isolated** (ten two-agent tasks in real OpenCode, two rounds, 40 runs):

| | isolated | shared |
|---|---|---|
| passed | 18 of 20 | 19 of 20 |
| median time per run | 78 s | 49.5 s |
| cost | $0.228 | $0.197 |

On a harder five-agent task (one trading desk in five parts, checked to the cent), every run in both modes was fully correct; shared mode took 47% less time and cost 49% less over two runs each.

The difference in passes is one run, so it shows nothing. Agents in one folder mostly find each other's files and follow them. Shared runs did finish first in 15 of 20 pairs. That was not the thing being tested, so treat it as a lead. For now shared mode is opt-in.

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
