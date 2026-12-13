# Changelog

## 0.4.0

### Added
- **`memory_recall` can read whole files.** Pass `files` (paths or folders of the project) and Savant reads all of
  them in full, in the same request as the history, and answers from them. Files are sent in path order ahead of the
  history so repeated questions reuse SubQ's cache. Never reads outside the project, the plugin's own folder,
  version control, dependencies or dotfiles; secrets are redacted; files that do not fit are named in the answer.
  `maxRecallChars` (default 13,500,000) caps one such request.
- `eval/research/audit.ts`, `audit_set.py`, `audit_score.py`: the whole-corpus audit with planted errors.

## 0.3.1

### Added
- **Pacing** (`tpm`, default 5,000,000): every request to SubQ from every agent of a task, and the plugin's own
  hand-over, briefing and recall calls, waits its turn under one tokens-per-minute allowance instead of being
  refused. SubQ's limit was measured at 5.5M a minute with cached tokens counted in full, which a swarm with large
  contexts reaches quickly. Applies in `record` mode too. `tpm: 0` turns it off.
- `probe/big-context-probe.ts`: time, caching and rate-limit behaviour of requests from 0.4M to 3.2M tokens.
- `eval/research`: a seven-agent research desk over SEC filings with an automatic grader, and the downloader for it.

- The test runner records steps taken, tokens generated and SubQ's generation speed for every run, because the speed
  differs by a factor of two between runs and seconds alone do not compare them.
- `viz/build_research.py`: side-by-side replay of two filings-desk runs, by steps taken.

### Changed
- `feed` defaults to `actions` (everything except the other agents' tool results). In five-agent runs the full feed
  was no faster and cost more, and every token an agent is shown counts against the per-minute limit on each of its
  later requests. `feed: "auto"` keeps the old behaviour.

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
