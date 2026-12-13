# opencode-savant-memory

Long-horizon memory for [OpenCode](https://opencode.ai), built on SubQ Savant's 4M-token context.

Coding agents forget. When the context window fills, the harness compacts: it summarizes the session and throws the details away. Rules you set an hour ago, approaches that already failed, and the reasons behind decisions get lost, so the agent repeats or undoes its own work.

This plugin keeps everything instead:

1. **Records** every user message, agent reply, tool call and tool result into an append-only log. Subagents write to their parent's log, so a whole task shares one memory.
2. **Replaces compaction.** When OpenCode's window fills, Savant reads the *complete* raw history (not just what is left in the window) and writes the hand-over note the agent continues from: goal, user rules, done, tried-and-failed, decisions, current state, next steps.
3. **Adds a `memory_recall` tool** that any agent or subagent can call ("was this fix already tried?", "what did the user say about migrations?"). Savant answers from the full history with `[#n]` citations.

### Two modes

- **Single agent:** one agent with complete memory. Compaction no longer loses details, and the agent can ask its past.
- **Swarm (default on):** the main agent and every parallel subagent read from and write into **one shared memory**. When a subagent starts, Savant reads the shared history and briefs it on its task: rules, what other agents did or claimed, what already failed. Agents can post short notes to each other with `memory_post` ("claiming src/auth/*", "lodash upgrade breaks the build"), and ask `memory_recall` about each other's work. Turn it off with `SAVANT_MEMORY_SWARM=false`.

Because the log only grows at the end, the prompt prefix stays the same between calls, so Savant's prompt cache keeps hitting. In the smoke test, recall over 83K tokens of history took 4.2 s with 99.8% of the prompt served from cache.

## Does it need long context? Measured.

25 questions over a 1M-token synthetic coding session, same model (Savant) answering in every arm. Details and caveats are in `EXPERIMENTS.md`.

| | Savant memory (reads everything) | OpenCode compaction | Keyword retrieval (BM25, up to 64K) |
|---|---|---|---|
| Things the user said out loud (18 questions) | 18/18 | 18/18 | 14/18 |
| Things nobody flagged at the time (7 questions) | **7/7** | 2/7 | 4/7 |
| Total | **25/25** | 20/25 | 18/25 |

The gap is on questions like "list every place the docs the agent wrote contradict what its own tool outputs showed". A summary dropped those details; retrieval found the doc edits but had no keyword path to the tool outputs they contradict. Memory found all five, with citations. A recall over 993K tokens took a median of 5.7 s with the prompt fully cached.

Run it yourself:

```sh
bun test                                                     # 42 unit tests, no network
SUBQ_API_KEY=... bun eval/run.ts --suite unflagged --sizes 1m --arms rag,baseline,memory
```

## Install

```sh
mkdir -p .opencode/plugins
git clone <this repo> .opencode/plugins/savant-memory
export SUBQ_API_KEY=...   # from console.subq.ai
```

OpenCode v2 loads plugins in `.opencode/plugins/` automatically.

## Options

Environment variables (or plugin `options` in `opencode.json`):

| Variable | Default | Meaning |
|---|---|---|
| `SUBQ_API_KEY` | — | SubQ API key. Without it, the plugin only records and OpenCode compacts as usual. |
| `SAVANT_MEMORY_MODE` | `memory` | `memory` = full plugin; `record` = log only (benchmark baseline); `off` |
| `SAVANT_MEMORY_MODEL` | `subq-savant-latest` | Memory model |
| `SAVANT_MEMORY_SWARM` | `true` | Brief subagents from the shared memory and add `memory_post` |
| `SAVANT_MEMORY_DIR` | `.opencode/savant-memory` | Where logs (`<session>.jsonl`) and metrics (`<session>.events.jsonl`) go |

## Files

- `src/store.ts`: the append-only log and transcript rendering
- `src/savant.ts`: the Savant client
- `src/index.ts`: the OpenCode plugin (hooks: `context`, `compaction`; tool: `memory_recall`)
