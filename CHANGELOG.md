# Changelog

## 0.3.0

Shared mode, a write guard, and hardening for use by other people.

### Added
- **Shared mode** (`swarm: "shared"`): every agent is shown what the other agents on the task said and did since its
  last step. Blocks are stored and put back in the same place on every request, so a request only ever grows at its
  end and the provider's prompt cache keeps hitting.
- **Write guard** (on whenever agents share): a write to a file another agent changed since this agent last read it
  is refused once with the reason. No locks, nothing to release. After two refusals the write goes through.
- **Write announcements** (shared mode): a line with a short preview goes into the shared log before a file is written.
- **Secret stripping**: API keys, tokens, private keys, passwords in URLs and `.env` values are removed before
  anything is written to the log or sent to SubQ. Custom patterns via `redactPatterns`.
- The log folder gets a `.gitignore` on first use.
- Settings are validated. Anything not understood falls back to its default and is reported in the events file.
- Feed and catch-up sizes follow the working model's window (`feed: "auto"`, `catchup: "auto"`).
- `eval/swarm`: ten two-agent tasks run in real OpenCode with automatic checks.

### Changed
- A subagent's briefing now stays in its conversation. It used to be dropped after the first request, which also
  changed the system prompt between requests and broke caching.
- `swarm` takes `"shared"`, `"briefing"` or `"off"`. `true` and `false` still work and mean `"briefing"` and `"off"`.
- A task given to a subagent is labelled `INSTRUCTIONS TO <agent>` in the log instead of `USER`.
- `memory_recall` answers with a plain message when Savant cannot be reached instead of failing the tool call.
- The log is safe for several writers: entries are numbered by their order in the file.
- Every hook catches its own errors and logs them. Only the guard fails a tool call, on purpose.

### Fixed
- An agent that was shown a sibling's task prompt could take it for its own and do the wrong job (found in the
  first live shared-mode runs).

## 0.2.0

- Swarm mode: subagent briefings from the shared memory, `memory_post` notes.
- Retries on rate limits and empty answers. Evaluation harness with compaction and retrieval baselines.

## 0.1.0

- Recorder, compaction hand-over written by Savant from the full history, `memory_recall`.
