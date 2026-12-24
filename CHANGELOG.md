# Changelog

All notable changes to MoFlo are documented here. Pre-2026-03 entries below describe Claude Flow → Ruflo releases from before MoFlo forked off; they're preserved for historical context.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed — each session used over a gigabyte of memory

- **A Claude Code session's moflo server now needs under 100 MB** while the daemon is running. With 25,000 entries,
  two sessions and the daemon together went from 3.8 GB to 0.7 GB, and later searches took 0.2 seconds, not 0.6.
- **Texts are embedded one at a time, without padding.** The model runtime keeps the largest buffer it ever needed,
  so one batch of long texts left up to 2 GB behind. Embedding is also about twice as fast, and the vectors are the
  same, so nothing is indexed again.
- **A search or store waits for a daemon that is busy.** It gave up after 0.1 seconds and loaded its own copy of the
  model and the index. If the daemon is not running, moflo still does the work itself at once.
- **The model is loaded once per process**, and unloaded after five minutes without use.
- **An import no longer loses entries.** moflo stores at most 50 entries a second and refused the rest, which
  `flo memory import` hit when the file already had vectors. A store now waits its turn.

### Fixed — `flo memory refresh` left things out

- **It now also indexes tests, patterns and library docs**, as its help text said. Turn any of them off under
  `auto_index` in `moflo.yaml`.
- **It finds entries that another session replaced while it was running.** It used to report "Failed: 0" and leave them
  without vectors. If any are still missing at the end, it says so and fails.
- **Entries you saved in the `tests` or `reference` namespace are kept** when moflo indexes again, here and at session
  start. They were deleted.
- **The vector count in the status line is updated** by `flo memory refresh` and `flo memory rebuild-index`.
- **Indexing at session start computes vectors in one process**, not up to three at once.

### Fixed — the healer accepted Node versions moflo does not support

- **moflo now requires Node 22.13**, the first version with SQLite on by default. `package.json` allowed any
  Node 22, but earlier ones could not run a single command. If `npm install` warns about this, update Node.
- **On an older Node, every `flo` command says which version it needs** instead of stopping with
  `No such built-in module: node:sqlite`.
- **`flo healer` checks for the same version.** It passed Node 20 and 21, and suggested installing 20.
- **`flo github ci` writes workflows that use Node 22** instead of 20. Workflows you already have are not changed.
- **The Docker sandbox image runs Node 22** instead of 20. Run `docker pull ghcr.io/eric-cielo/moflo-sandbox:latest`
  to replace a copy you already have.
- **Sandboxed steps use the embedding model built into that image.** moflo treated it as an unfinished download and
  fetched it again, which failed in steps without network access.
- **The README and guidance describe the current version**: background jobs use your own model, what the
  `patterns` namespace holds, and which hooks run. The guidance no longer names a command that does not exist.
- **`tar` is updated to 8.2.** moflo uses it to unpack the backup copy of the embedding model.

### Fixed — moflo no longer picks the model for you

- **Auto-meditate runs on the model you chose in Claude Code.** It was fixed to an old version of Haiku.
- **So do the background workers** (`ultralearn`, `refactor`, `deepdive` and `flo headless`), which were fixed to Opus
  or Sonnet. The reviewers that `/flo-simplify` and `/verify` launch still choose their own.
- **Auto-meditate no longer drops lessons it could not save.** If Claude was not allowed to use the memory tools,
  the lessons were marked as done. They now wait for the next session.

### Fixed — no more "Upgrading moflo memory" at every session start

- **moflo re-indexed its own run records at every start**, showed the upgrade notice again, and then removed them
  from search. It now skips them.
- **Session start now adds a hook's script if the project has none.** With `auto_update.helpers: false` and
  install scripts blocked, every subagent start and stop showed an error. A helper you changed is never
  overwritten.

### Upgrading — if your package manager blocks install scripts

If yours does (npm runs them by default), run
`node node_modules/moflo/scripts/post-install-bootstrap.mjs` after upgrading and before you open Claude. Otherwise the
previous version's session start runs once more, and it can delete `.claude/settings.json` if you had used
`flo init upgrade`. Versions from this one on never delete it.

### Fixed — saved lessons reach Claude

- **A memory search that names no namespace now adds up to 4 lessons to its results.** Guidance and code entries
  outranked them, so a lesson that would have prevented a mistake was often not shown. In a test on one past
  mistake, Claude avoided it in 6 of 6 sessions that got the extra lessons, and in 1 of 6 without them.
- **Only lessons that Claude was shown count as used.** A search also counted the ones it left out, so
  `flo memory audit-learnings` could rarely call a lesson unused. The counts
  stored so far are wrong, so they restart once at the first session start after an upgrade. No lesson changes.

### Added — a reminder to review saved lessons

- **`flo healer` suggests `/optimize-learnings`** once 300 lessons were added since the last review. In tests,
  relevant lessons started to drop out of search results at about that size.
  `flo memory audit-learnings --reviewed` records a finished review; the skill runs it at the end.
- **The audit also flags possible general advice**: lessons that name no file, command or identifier. As before,
  a flag never removes anything by itself.
- **The audit judges with your own model.** It always used a small one, which gave a different answer on each run:
  on the same 50 lessons it once wanted to retire 14 useful ones and once none.
- **"Unused" waits 90 days from the restart of the counts**, so old lessons are not all flagged at once.

### Changed — auto-meditate saves less

- **When a lesson is borderline, auto-meditate now saves nothing.** It told Claude to save when in doubt, which
  contradicted its own rule. It also skips general advice that any capable developer already follows.

### Fixed — patterns you save are no longer deleted

- **Reindexing deleted anything saved in the `patterns` namespace.** The indexer removed every entry it had not
  written itself, so a pattern that you or Claude saved was lost the next time a source file changed. It now
  removes only its own entries. Patterns already lost cannot be recovered.

### Changed — the `patterns` namespace is useful

- **It now holds two things**: helpers that three or more files share, with what they do and an example, and
  files that usually change together, from git history. It used to list the names in each file, which `code-map`
  already does. The old generated entries are cleared the first time the indexer runs after an upgrade.
- **`flo hooks pretrain` only reports.** It stored rows such as `Module "{" imported 27 times`, after waiting
  almost five seconds on steps that did nothing. It no longer stores anything or runs in the background, and
  `--skip-cache`, `--with-embeddings` and `--embedding-model`, which had no effect, are gone.
- **`flo healer` reports a learning component that returns nothing.** Any saved pattern used to hide it.

### Security — hono updated

- **`hono` is 4.13.28 here**, which fixes a low-severity advisory in its AWS Lambda adapter. moflo does not use
  that adapter. Your project gets the fixed version on its next fresh install or `npm audit fix`.
- **The MCP SDK, `js-yaml`, `lru-cache` and `tar`** are at their latest minor or patch versions.

### Changed — memory search is faster and finds more

- **Searches no longer reread the whole database.** The vector index was built and saved, but no search used
  it: each one read and decoded every entry. Search now keeps an index in memory and reads only what changed.
- **Names are matched whole and by their parts**, in any case, so `daemon lock` and `daemonlock` find `daemonLock`.
- **`memory_search` returns enough text to act on**: up to 700 characters for the three best hits and 160 for
  the rest, instead of 60.
- **`memory_search` accepts `namespaces`**, to search several in one call. `/fl` uses it, and now also searches
  `code-map`, which names the files to change.
- **New healer check, `Memory Search Index`**, runs a search twice and fails if the second reads the database
  again. The old check only read a fixed label that said "HNSW".
- **`backend` in memory tool results** is now `node:sqlite + in-memory index`.
- **`flo performance benchmark`** no longer shows a search speedup it had not measured.

### Changed — memory finds files by their code, and more of your docs

- **`code-map` searches the code inside each file**, not only the names it declares. Tested on 70 changes
  made after the indexed code, a right file was in the top 8 for 73%, up from 54%.
- **More tests are linked to the files they cover**: re-exports, mocks, imports for effect, and scripts a test
  runs by path now count.
- **Each piece of a document starts with the document's title and section.**

### Fixed — parts of your docs were missing from memory

- **Documents with the same file name in different folders** overwrote each other.
- **Sections under 50 characters** were dropped.
- **A `##` inside a code block** started a new section.
- **Subsections could be attached to the wrong section.**
- **`flo memory index-guidance` could delete other documents' entries.** It had its own older indexer. It now
  runs the same one as session start, so it also covers every folder in `guidance.directories`. `--overlap`
  has no effect.
- **The healer's Writers Audit** blamed indexers that belong to other projects.

Your docs are indexed again once after the upgrade.

### Added — an independent check in `/verify`

- **One agent that did not write the change checks it** when `/flo-simplify` rates the change `NORMAL` or
  `DEEP`. It gets the acceptance criteria and the diff, not the author's conclusion. Smaller changes launch
  no agent, as before.
- **It always runs on Sonnet**, whatever model you use, and adds about a minute.
- **Each finding is proven or disproven.** A confirmed one fails the verification, which blocks
  `gh pr create` until it is fixed.
- **`hive-mind_review` has a `fixed` outcome** for a confirmed finding, so a fix no longer needs a whole
  new review.

### Fixed — moflo's own files made small changes look large

Session start refreshes moflo's files after an upgrade. In a project that commits `.claude/`,
`/flo-simplify` counted them as your change, so a two-line fix could start four reviewers. It now skips
files moflo wrote, unless you edited them. The `gh pr create` gate does the same.

It also now adds up the committed and uncommitted changes to a file. Before, only the uncommitted ones
counted, so a large commit could look small.

### Removed — the model selector and the agent selector

moflo guessed a model and an agent type from words in the task. The guesses were often wrong, and could
override the model you chose in Claude Code. Claude already picks agents from their descriptions, so both
selectors are gone.

- **`agent_spawn` no longer returns a model** unless you pass one. It still registers the agent with the swarm.
- **`/flo-simplify` still chooses the model for its reviewers**, by the size and kind of the change.
- **Old names explain themselves** instead of failing: the MCP tools `hooks_route`, `hooks_explain`,
  `hooks_model-route`, `hooks_model-outcome`, `hooks_model-stats`, `moflodb_route` and
  `moflodb_semantic-route`, plus `flo route` and `flo hooks route`, `route-task`, `explain`, `model-route`,
  `model-outcome` and `model-stats`.
- **`models:`, `model_routing:` and `hooks.route` in `moflo.yaml` are ignored.** Existing files still work,
  nothing is edited for you, and `flo healer` lists the settings you can delete.
- **Agent descriptions now say when to use each agent**, because that is what Claude chooses by.
- **`post-task` no longer reports a new pattern it did not save.**

### Added — hive-mind reviews by real agents

- **`hive-mind_review`** has three independent agents judge the same work, each with a different job.
  moflo reads each result from the agent's own report, so the main session cannot answer for them.
- **Every finding is kept** until it is proven or disproven, even if one judge reported it. A missing or
  unreadable result makes the review incomplete, never a pass.
- **`kind: "choice"`** lets the judges vote between options that cannot be proven, and reports each dissent.
- **`/fl -h` uses it**, instead of the main session casting every vote. Ask for more judges or other roles
  in plain words, such as "also have judges for security".
- **`npm run test:real-agent`** now runs real agents through swarm and hive-mind, including `/fl -s` and
  `/fl -h` in fresh and upgraded installs, and checks that a run where no agent works does not count as success.

### Changed — hive-mind votes are checked

- **Only registered workers can vote.** Any name was accepted before, and one vote passed a proposal when
  no hive existed. Both are now errors.
- **Voting rules work:** `majority`, `two-thirds` and `unanimous`. `byzantine`, `raft`, `gossip`, `crdt` and
  `quorum` are still accepted and apply `majority`, which is all they ever did. A proposal that can no
  longer meet its rule ends as `no-decision`.

### Changed — moflo no longer turns on Claude Code's agent teams

Agent teams are experimental, off by default in Claude Code, and not used by any moflo feature. While
they are on, any agent Claude gives a name becomes a teammate, without asking.

- **New projects** no longer get `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS`, or the `moflo.agentTeams`
  block, which nothing read.
- **Existing projects** have teams turned off automatically when you upgrade, with a message: at the
  next session start, or when you run `flo init` or `flo init upgrade`. Teams are off from the session
  after that. This includes a setting you added to `.claude/settings.json` yourself, which moflo
  cannot tell apart from its own.
- **It happens once.** To use agent teams, set `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` to `"1"` under
  `env` in `.claude/settings.local.json`. moflo never changes that file.

Messages and docs that named `flo init --upgrade` now give the real command, `flo init upgrade`.

### Fixed — upgrades could lose settings and files

- **The file is no longer deleted.** Running `flo init upgrade` after installing a new version, before
  starting a session, listed `.claude/settings.json` as a file moflo installed. The next session start
  then deleted it as retired, along with your own permissions and hooks. moflo no longer lists it, and
  session start no longer deletes it when an older version did.
- **Turning off script or helper updates no longer deletes them.** With `auto_update.scripts` or
  `auto_update.helpers` set to `false`, the next upgrade removed moflo's scripts or helpers as retired.
  A file that failed to copy could be removed the same way.
- **Choices under the old `claudeFlow` name are kept** when `moflo` settings exist too.
- **`flo init upgrade` no longer ends in "Upgrade failed"** in a project that has already had a session.

### Fixed — `daemon.autoStart: false` is kept after upgrading

Upgrades move settings from `claudeFlow` to `moflo` in `.claude/settings.json`, but session start still
read this one only from the old name, so the background daemon started anyway. Both names now work.

### Added — `swarm_status` shows the agents Claude Code really runs

- **Real agents are recorded.** Hooks record each agent as it starts and finishes. `swarm_status`
  reports them as `realAgents`, separate from the agents registered with `agent_spawn`, which never
  starts one. `flo swarm status` shows them too; its agent counts were always 0.
- **`/flo -s` checks that agents started** before reporting that a swarm ran.
- **The healer says what it proved.** Its swarm, hive-mind and subagent checks test records and
  message routing, not agents, and now say so. The subagent check no longer passes when shutdown
  fails. A new `Agent Tracking` check tests the recording.

Existing projects get the new hooks at the next session start after upgrading.

### Changed — a `/verify` PASS must be backed by its own criteria

- **The PR gate checks the verdict against its criteria.** It read only the overall result, so a PASS
  listing no criteria, or one that had not passed, still opened the gate. Both now count as
  `UNVERIFIED`, and the block message names what is missing.
- **Every attempt is kept.** Records are keyed per attempt, so a rerun no longer overwrites an
  earlier FAIL. The newest 200 are kept, up from 100. Existing records are untouched.
- **Records say where the criteria came from** (`criteriaSource`) **and what was not tested**
  (`notTested`). Inferred criteria now come from the request, never from the diff.

The gate and the skill update together at the first session start after upgrading.

### Added — `/flo-simplify` looks for correctness bugs on larger diffs

The NORMAL and DEEP tiers now run four reviewers instead of three. The fourth looks only for bugs the
diff introduces or exposes, and must name the input that triggers each one. A confirmed bug is fixed
with a test, or reported as unresolved. The no-agent and single-agent tiers are
unchanged, so small diffs cost the same as before.

### Fixed — hook wiring now follows Claude Code's hook contract

Existing projects migrate on their first session after upgrading; no `flo init` is needed. Only
commands that are entirely moflo's are changed. A project's own hooks, including any that chain
extra commands onto a moflo hook, are left as they are.

- **Hook timeouts are written in seconds.** moflo wrote milliseconds, so `3000` meant 50 minutes and
  a hung hook was never cut off by Claude Code. Most hooks now get 10s; the session-start launcher
  gets 300s because upgrade sessions migrate and re-embed inline.
- **`session-end` runs on `SessionEnd` instead of `Stop`.** `Stop` fires after every reply, so
  moflo's background indexing was being killed mid-session.
- **`init upgrade` keeps a project's own `TeammateIdle` and `TaskCompleted` hooks.** Both are valid
  events; only the commands early moflo versions wrote are removed. It also no longer adds a second
  auto-memory sync.
- **`gate-hook.mjs` allows gates 8s instead of 5s**, so a slow machine is less likely to lose a
  recorded test or simplify run and be stuck at the PR gate.
- **`flo doctor` reports un-migrated hooks and `flo healer --fix` repairs them.**
- The `/flo -s` examples pass `agentType` to `agent_spawn`, and the subagent guidance no longer
  claims `.claude/guidance/*.md` loads automatically.

**Teams that commit `.claude/settings.json`:** upgrade together. A teammate still on an older moflo
will write the old values back until they upgrade.

### Fixed — the local HNSW path no longer silently drops search results

Three defects in the approximate-nearest-neighbor path combined into non-deterministic recall
(#1468). All three bite when the AgentDB bridge is unavailable, which is why they went unnoticed:
`bridgeSearchHNSW` is a brute-force cosine scan that already carried the #1201 recency-cap fix, and
`searchHNSWIndex` tries it first.

- **The metadata map was capped at 10,000 rows with no `ORDER BY`.** `getHNSWIndex` populates the
  map every hit is resolved through; which rows survived truncation was b-tree order under
  `idx_memory_status` — arbitrary with respect to both recency and namespace. That is #1201
  recurring in a sibling path: `entries-read.ts` and `memory-bridge.ts` were both fixed, the HNSW
  loader was missed. It now uses the same recency-ordered `searchCandidateCap()`.
- **A complete graph could be paired with a truncated map.** The binary sidecar is built over every
  embedded row with no `LIMIT`, so past the cap a sidecar-loaded index held vectors with no metadata
  row — and `searchHNSWIndex` skips a hit it cannot resolve. On a store measured at 13,825 vectors,
  3,825 of them consumed graph space and ANN slots while being unreturnable, taking 28% of that
  project's `learnings` out of reach of the fast path. The loader now drops any vector the metadata
  load did not cover, so the two structures agree.
- **One in-index hit suppressed the complete fallback.** `searchEntries` returned early on
  `hnswResults.length > 0`, so a query that found a single ANN hit skipped the full brute-force
  scan while a query that found none got correct and complete results — both reporting
  `success: true` with no way to tell them apart. The fast path is now trusted only when it filled
  the request; short of that the scan runs and the two result sets are merged by score.
- **The namespace filter starved the ANN.** `searchHNSWIndex` retrieves `k * 2` neighbours from one
  shared graph and filters by namespace *afterwards*, so a namespace holding a small share of the
  store routinely lost every candidate to rows in other namespaces and answered empty — entries that
  plainly exist. It now widens the retrieval to cover the graph when that happens, which is a cosine
  pass over vectors already in memory rather than the SQL scan the shortfall would otherwise trigger.
- **`deleteEntry` maintained no index.** The store path has always called `addToHNSWIndex`; the
  delete path had no counterpart, and no removal function existed to call — though
  `HnswLite.remove()` did. Because `entries` is an in-process map, the consequence was worse than an
  orphaned vector: a deleted entry's metadata outlived its row and the local HNSW path kept
  **returning deleted content** until the process restarted. `removeFromHNSWIndex(namespace, key)`
  now runs on every successful delete, archived durable rows included.

**Consumer impact.** Search recall improves and no state migration is needed, but the in-memory
metadata map may now hold up to 25,000 rows where it previously held 10,000 — roughly 2.5× the
per-process footprint for that map on a store large enough to reach the old cap. Stores below
10,000 embedded rows are unaffected. `MOFLO_SEARCH_CANDIDATE_CAP` sets the bound for both this map
and the brute-force scan, so a memory-constrained environment can lower it. Because the daemon and
MCP server run from `node_modules/moflo/`, this takes effect after publish + reinstall + a Claude
Code restart.

The report this came from also flagged team-artifact first-write-wins as blocking corrections and
deletions; that was #1463 and is already fixed. No action was needed.

### Fixed — `npm test` no longer exits 0 on a run vitest failed

The test-runner wrapper read vitest's JSON results and ignored its exit code. That is right for
*test* failures — vitest exits non-zero when a worker fork dies of OOM even with everything green,
which is why the exit code alone was never trusted — but the results file cannot express every way
a run goes wrong. An unhandled rejection escaping a test makes vitest exit 1 and print the error
while the JSON reports `numFailedTests: 0`, `numFailedTestSuites: 0` and `success: true`. The
wrapper announced "✓ All tests passed" and exited 0, so CI went green on a failed run.

Both signals now have to agree. A non-zero exit that names no failing test is reported as its own
outcome — a runner fault, naming which pass and its exit code — and fails the run;
`MOFLO_TEST_TOLERATE_RUNNER_EXIT=1` downgrades it to a warning for anyone genuinely chasing the OOM
case. Failing by default is a deliberate policy change with owner sign-off: an OOM'd fork is a real
problem and should be visible rather than silently green. A pass whose results file could not be
read is a fault for the same reason even when vitest exited 0 — the wrapper verified nothing, and
that case previously read as a clean run with zero tests passed. Alongside that: the failure count
now matches the list printed under it (it summed
`numFailedTests + numFailedTestSuites`, and vitest counts the file *and* each enclosing `describe`
as suites, so one failing test read "Total failed: 3"); the results file is cleared before each run
as well as after, so a run interrupted at the terminal cannot leave stale green results for a later
crash to be judged against; and `main()` is no longer invoked bare, so a throw outside a test — a
malformed `vitest.config.ts`, say — surfaces as the runner's own failure.

Contributors only: `scripts/` is not in the published `files` list, so no consumer ships or runs
this.

### Fixed — memory writes refuse captured tool-call markup

A `memory_store` call whose `value` arrived carrying the harness' own parameter markup — the value
cut off, with a `<parameter name="tags">` opener or a stray `</value>` appended to the text — was
persisted verbatim, embedded, and shared to the team artifact, under a cheerful
`{success: true, stored: true}`. One consumer store held 68 such entries in `learnings` alone,
across three machines, at an accelerating rate. The junk sits inside the field that gets embedded,
so it degrades the vector for that entry and every search that would have matched it, and the tags
the fragment was carrying never reach the `tags` column at all.

moflo does not cause this — the markup exists only in the model/harness layer — but it is the last
component that can catch it, and today it writes it to disk.

- **Writes are now rejected, not repaired.** `storeEntry` is the chokepoint every write path reaches
  (`flo memory store`, the MCP `memory_store` tool, the daemon's RPC handler), and the check runs
  before daemon routing and before any embedding, so a rejected value never produces a vector. The
  error names the namespace, the key, and the offending text so the caller can re-send the write —
  which is exactly what the silent success prevented 68 times.
- **Already-stored corruption stops propagating.** `flo memory team-export` skips a corrupt local
  row (without publishing a tombstone for it) and `flo memory team-import` skips a corrupt artifact
  line, each reporting the count. A consumer whose artifact is already polluted is helped without
  running a cleanup pass first.
- **A value that merely discusses the markup is still stored.** The detector fires only on markup
  that is both unbalanced and trailing, so the lesson documenting this bug — and every guidance doc
  that quotes the shape — stores normally. The naive marker match rejects all of them.

**Consumer impact.** A write that previously succeeded with a corrupt trailing fragment now fails:
the CLI exits non-zero, MCP returns `success: false`. That is the intent — the value was being
stored broken. Nothing about existing `.moflo/` state changes, and no migration is needed; existing
corrupt rows stay readable and are simply no longer shared. `MOFLO_ALLOW_TOOL_CALL_MARKUP=1` stores
a flagged value anyway for the case where a value is genuinely shaped like the corruption. (#1467)

### Fixed — ten `--no-*` flags were silent no-ops

The parser treats `--no-<x>` as boolean negation: it writes `flags[camelCase(x)] = false` and never
produces a `noX` key. Ten flags were read as `flags.noX` anyway, so they parsed fine, set nothing the
handler looked at, and did nothing at all. Eight were also *declared* as `no-<x>`, which put their
declared default under a key nothing reads either.

**These flags begin taking effect on upgrade.** If a script or CI job passes one, its behaviour
changes — in every case to the thing the flag has always claimed to do:

| Flag | Was | Now |
|---|---|---|
| `flo daemon start --no-dashboard` | dashboard HTTP server started anyway | no dashboard |
| `flo memory index-guidance --no-embeddings` | embeddings generated anyway | generation skipped |
| `flo memory code-map --no-embeddings` | embeddings generated anyway | generation skipped |
| `flo hooks coverage-route --no-movector` | native backend used anyway | movector integration off |
| `flo hooks statusline --no-color` | ANSI colours emitted anyway | plain output |
| `flo spell schedule --no-autostart` | daemon registered as a login service anyway | registration skipped |
| `flo hive-mind spawn --no-auto-permissions` | permissions handled automatically anyway | Claude prompts per action |
| `flo epic run <n> --no-merge` | ran the auto-merge strategy | forces `single-branch` |
| `--no-color` (global) | coloured output anyway | colour disabled |
| `--no-update` (global) | startup update check ran anyway | check suppressed |

`flo epic --no-merge` is the one worth reading twice: it is documented as an alias for
`--strategy single-branch`, and while it was a no-op an epic asked for single-branch silently ran
auto-merge instead. Anyone who relied on `--no-merge` was not getting it.

Two guards keep this from returning. The first forbids any option — command-level or global — from
being declared `no-*`. The second forbids any source read of `flags.no<Something>`: with the first
guard in force the parser can never emit such a key, so every one of those reads is a permanent
`undefined`. The second guard is the load-bearing one — renaming a declaration changes no parsed key,
so a test over parser output passes equally before and after the fix. It found two of the ten on its
first run.

Note for anyone adding a flag: a command-level `default` is only applied when the option shadows a
global one, so an unset flag arrives as `undefined`, not its declared default. Read `!== false` for
"is it on" and `=== false` for "was it turned off" rather than testing truthiness.

**Consumer impact:** behavioural. No migration and no state change, but a consumer whose automation
passes any flag above gets the documented behaviour where it previously got none.

### Added — `flo memory audit-learnings`, a curation pass for durable learnings

Durable learnings accumulate and go stale — decisions get reversed, vocabulary gets renamed, a rule
gets promoted into a machine gate — and until now moflo shipped no surface for evaluating them. The
only purge available was `flo memory cleanup`, which ranks by age; #1464 correctly exempted durable
namespaces from it, which left `learnings` with no evaluation surface at all. A consumer store
reached 1,582 entries with no way to tell which of them were still true.

`flo memory audit-learnings` runs mechanical filters first and a model last, which is what makes it
affordable at that size rather than a full-store LLM sweep. Three cheap passes nominate: near-
duplicate clustering over the embeddings already on the row (the default path performs no
re-embedding), a least-used-and-old ranking built on #1464's usage signal, and a retired-vocabulary
match. Only the nominated entries — typically a few dozen out of a few thousand — are sent to a
bounded headless Haiku for a KEEP / RETIRE / COMPRESS / MERGE verdict, reusing the decision table
moflo already documents for auto-memory files rather than inventing a second vocabulary for the same
judgement. The number sent is always reported.

The run is dry by default. `--apply` **archives** rather than deletes, and it does so by going
through the same `deleteEntry` chokepoint `flo memory delete` uses rather than opening its own handle
on the store — the command runs in the foreground while the user's daemon is very likely holding
`.moflo/moflo.db`, and a raw cross-process write there is the single-writer violation epic #1054
exists to prevent. Routing means the archive semantics are inherited rather than restated: a delete
in a durable namespace already archives, so the removal carries a tombstone #1463's reconciler can
propagate instead of the entry being re-imported from the team artifact at the next session start.
Archived rows are already invisible to `memory_search`, `flo memory list`, `memory_stats` and the
HNSW index build.

**Only RETIRE removes anything.** MERGE and COMPRESS both describe work that preserves content —
fold this into that one, rewrite this shorter — and the audit performs neither, so archiving on them
would delete the signal the verdict just said to keep. MERGE is the sharper edge: "restates another
entry listed here" is honestly true of *both* members of a pair, so a model answering it twice would
take the rule with it. Both are reported for an author to act on. For the same reason a cluster's
surviving statement is never archived even when a different pass nominates it independently.

Verdicts are recorded in a local `.moflo/learnings-audit.json`, keyed by content hash, so an
immediate re-run is quiet and a rewritten entry is judged again; `--recheck` forces a fresh look
without discarding the verdicts it bypasses. Thresholds are tunable —
`--duplicate-threshold`, `--unused-min-age-days`, `--unused-limit`, `--judge-limit` — and when the
unused cap holds entries back, the run says how many it matched rather than reporting the cap as
full coverage.

The retired-vocabulary table **ships empty**, and a guard test keeps it that way. A rename belongs to
the one project that made it: shipping a row would flag innocent entries in every other consumer's
store, and the row itself would carry that project's internal vocabulary into a public repository.

**Consumer impact:** additive and opt-in. A new `flo memory` subcommand and one new module; no
migration, no change to existing `.moflo/` state, and nothing runs unless the command is invoked.
Consumers on the previous version see no behaviour change until they call it. The model step needs
the `claude` CLI on PATH; without it the audit still reports its mechanical nominations and archives
nothing.

### Fixed — concurrent first-open of a database no longer dies on `journal_mode = WAL`

`openDaemonDatabase` sets `PRAGMA busy_timeout = 15000` *before* `PRAGMA journal_mode = WAL`
specifically so concurrent openers survive the brief EXCLUSIVE lock the conversion takes. That
ordering is correct but insufficient: SQLite does not invoke the busy handler for a journal-mode
change, so the retry budget never applied to the one statement it was put there for. Whichever
processes lost a first-open race threw `SQLITE_BUSY` immediately and died — and the daemon, the MCP
server and a foreground `flo` command opening the same `.moflo/moflo.db` at session start is the
ordinary consumer configuration, not a test contrivance. On a fresh install that open *is* the
conversion.

The journal-mode pragma now retries on contention under its own bounded budget (exponential backoff
to a 15s ceiling, matching `busy_timeout`), treats "another process already converted it" as the
success it is, and on exhaustion throws an error naming the database, the wait, and the mode it is
stuck in. `busy_timeout` is unchanged and still correct for every other statement. Both hand-
maintained factory twins are fixed — `src/cli/memory/daemon-backend.ts` (daemon, MCP server) and
`bin/lib/get-backend.mjs` (hooks, indexer, every `bin/*` entry point) — and a shared test drives
both through the same cases so a one-sided fix fails in CI.

A database already in WAL pays nothing: the pragma is a no-op that takes no exclusive lock, so the
first attempt succeeds and the retry loop never runs.

**Consumer impact.** None to opt into — a hard throw becomes a bounded retry. No `.moflo/` state
change, no migration, no hook rewiring. Takes effect after publish + reinstall, since the daemon,
MCP server and hooks all run from `node_modules/moflo/`. (#1471)


### Removed — `moflodb_batch` no longer accepts `delete` or `update`

Both reported `{success: true}` with a non-zero count and changed nothing the caller could address.
The count was the length of the input array, never rows affected, and the tool's `inputSchema` has
no `namespace` property — so the operations targeted the `episodes` store and could not reach a
namespaced `memory_entries` row at all. A maintenance operation that reports success while doing
nothing is worse than an absent one: there is no signal to retry on, which is why the drift in
#1463 went unnoticed for weeks.

`moflodb_batch` now advertises `enum: ['insert']` and rejects the two removed operations at the
tool boundary, naming the tool that does the job — `memory_delete` (with an explicit namespace) for
removal, `memory_store` for overwrite. `insert` is unchanged except that its `count` now reports
rows the store actually wrote. A guard test over the bridge handlers fails any mutation count
derived from input length.

**Consumer impact.** None behavioural — any caller passing `delete`/`update` today is already
getting a silent no-op, so no working behaviour is removed; they now get an actionable error
instead of a false success. No `.moflo/` state migration and no hook rewiring. Takes effect after
publish + reinstall, since the MCP server runs from `node_modules/moflo/`. (#1465)


### Fixed — the no-durable-lesson escape could report success on a write that never landed

`writeState` swallows its own errors so a gate never crashes the hook it runs in. That is right for
an advisory recorder and wrong for the one command that releases a *blocking* gate without doing the
work the gate asks for: `record-no-durable-lesson` printed "Learnings gate satisfied", and if the
write had failed the very next `gh pr create` was blocked again with nothing said about why. #1435
hardened `record-tasks-acknowledged` against exactly this; this is the only other command with the
shape. It now re-reads the state, and on a lost write exits non-zero naming the state file and
`gates: learnings_gate: false`. `record-learnings-stored` shares the case body and stays silent —
it fires automatically on every `memory_store`, where a failed write leaves the ordinary route
through the gate intact.

**Consumer impact.** None on a healthy project; the command behaves as before. On a project whose
`.claude/workflow-state.json` is not writable, a run that would previously have looped between a
false "satisfied" and a blocked PR now says so on the first attempt.

### Fixed — running the test suite reset the developer's own workflow state

A launcher spawn in `tests/bin/launcher-visibility.test.ts` passed a `cwd` but no environment, so it
inherited the `CLAUDE_PROJECT_DIR` that Claude Code sets to the real project root. The launcher's
session-reset then rewrote *that* project's `.claude/workflow-state.json` with its four-field
starting shape — wiping `memorySearched`, `sessionId`, and every earned gate credit out from under
the live session. Two test files were enough. It never showed up in CI, which does not set the
variable: the divergence was the bug. `vitest.setup.ts` now drops the inherited value so local runs
match CI, the spawn carries its own anchor, and a regression test spawns the launcher un-anchored
and asserts the repo's state file is untouched.

Repairing the anchor also exposed a test that had been passing for the wrong reason: with the
launcher pointed at the real repo it never touched its own fixture, so "aborted launcher leaves the
version stamp unchanged" was true no matter what the launcher did. Pointed at the fixture, the abort
has to land before the manifest write the stamp commit is gated on — the test now hangs the
cherry-pick rather than the embeddings migration, and a second test pins the other half of that
contract: an abort *after* the sync keeps the new stamp, so the next session does not re-detect the
upgrade.

**Consumer impact.** None — test and dev-config only, nothing in this entry ships.

### Fixed — task lists shipped stale, and the reminder that was supposed to catch it was invisible (#1435)

A `/flo` run on a consumer project created four tasks, completed all four items of work, verified,
committed, and shipped a green PR with `TaskUpdate` called **zero** times. All four tasks ended the
run at `pending`. #1374 had already added the check that was supposed to catch exactly this.

It was running. It just could not be heard. The open-task count is written to **stdout**, and
`check-before-pr` exits 0 when the other gates pass — and Claude Code surfaces a passing
PreToolUse hook's stdout in transcript mode only. The model never sees it, and the user sees it
only by opening the transcript. It reached anyone at all only when some *other* gate blocked, because
`gate-hook.mjs` re-routes a failed gate's stdout to stderr. So the closing half of #1374 fired
solely on runs that had already been stopped for another reason, and was a no-op on every clean one.

Both halves are fixed:

- **Passing-gate advisories now reach Claude.** `gate-hook.mjs` emits exit-0 stdout on `PreToolUse`
  and `PostToolUse` as `hookSpecificOutput.additionalContext`, the documented channel into the
  model's context. This repairs every advisory on that path, not just this one — the TaskCreate
  reminder, the pre-Agent memory reminder, the namespace hint, and the docs-only / simplify-auto-pass
  notes were all equally unheard. `SessionStart` and `UserPromptSubmit` already inject their stdout
  as context and are deliberately untouched.
- **Open tasks now block the PR.** New `gates.task_status_gate`: `block` (default), `warn` (the old
  report-only behaviour, now actually delivered), or `off`. Deliberate deferrals stay legitimate —
  the block prints `node "<abs path>/.claude/helpers/gate.cjs" record-tasks-acknowledged`, which
  credits the gate without closing anything, so the honest outcome costs one command and no task is
  ever marked `completed` to clear a gate. The gate stays subordinate to `task_create_first`, so a
  project that turned the nag off is not blocked about the other end of it, and it fails **open**:
  a missing, oversized, or unreadable transcript, or a session with no `TaskCreate` at all, blocks
  nothing.

**Consumer impact.** After upgrading, a session that opens tasks and leaves them open will be stopped
at `gh pr create` until they are closed, deleted, or acknowledged. Set `gates: task_status_gate: warn`
to keep report-only behaviour, or `off` to silence it.

### Fixed — the learnings gate manufactured filler instead of lessons (#1434)

`check-before-pr` blocked `gh pr create` until some `memory_store` had run, and credited any write
regardless of namespace or content. That made a memory write mandatory once per `/flo` run whether
or not the run had learned anything. When it hadn't, the run wrote a summary of itself — audit
exhaust: one ticket, one commit, applicable never again. Because `memory_search` returns a bounded
result set, every such entry permanently displaced a reusable lesson from every future search. The
cost was retrieval quality, not disk.

The namespace was the least of it. `/flo` Phase 5.2 was headed *"Store learnings"* and told the
agent to record *"what was learned"*, while its worked example filled the value with
`"<files changed, patterns used, decisions made>"` — a description of the run. The block message
(*"learnings have not been stored (call memory_store)"*) named a mechanism and no quality bar. And
with nothing durable to say, no honest path existed: inventing something was the only route to the
PR. A mandatory write with nothing to say produces filler by construction.

So the mandate is gone rather than re-homed. A run that learned nothing declares it —
`node .claude/helpers/gate.cjs record-no-durable-lesson` credits the gate with no write at all — and
the block message now states the bar (*would this help a future session working on a **different**
task?*), names that escape, and points run narration at the PR body where it belongs. Phase 5.2 and
the shipped agent rules carry the same bar, and Phase 5.2's example is now a real durable lesson
instead of a template describing the run. Note that on a default run `/verify`'s verdict write
already satisfied this gate, so the prescribed second write was redundant besides.

Run records were never the problem and keep their existing home in `flo runs`. Consumers pick this
up on upgrade; no migration, and existing `learnings` entries are left alone.

### Fixed — the post-upgrade badge outlived the upgrade, and `flo status` denied working installs (#1363)

Two unrelated defects, both cases of moflo misreporting its own state.

The statusline kept showing the upgrade badge — often with the `(updating…)`
suffix — for minutes after an upgrade finished. The TTL check itself was correct;
the problem was where completion got recorded. The flip to `completed` ran at the
very end of the launcher's stage 3, past every best-effort stage including the
memory re-index that advertises 30-60 s. The SessionStart hook budget is 5 s, so on
a slow upgrade the launcher was killed before reaching it, the notice stayed
`in-progress`, and the badge advertised work nothing was doing for the full 5-minute
in-progress TTL. Completion now rides with the version-stamp commit — the point
where the upgrade has functionally landed — so a kill during the tail leaves a
truthful terminal badge. A run that dies *before* that point keeps `in-progress` on
purpose, and the statusline now reports it as `upgrade interrupted (run /healer)`
rather than implying progress. `repair` notices are untouched: the bootstrap
sentinel deliberately holds one open to keep the healer prompt visible.

One thing this does not change: the statusline evaluates its TTL only when Claude
Code invokes it, and Claude Code repaints on activity rather than on a timer. A
correct badge still persists on screen through an idle session. What's fixed is
*which* badge gets frozen there.

Separately, `flo status` and `flo start` reported *"MoFlo is not initialized in this
directory"* on installs with a healthy `.moflo/`, a running daemon, and a live MCP
server. Both gated solely on `.moflo/config.yaml`, which `flo init` writes only
under `components.runtime` — so any consumer who initialized with a component subset
was turned away by two commands over an optional file nothing else reads. They now
share one predicate that accepts any genuine init marker.

Consumers pick both up on upgrade. No migration, and `.moflo/` state keeps its shape
— `upgrade-notice.json` is unchanged, only when it is written and how it renders.

### Fixed — the verify and simplify gates invalidated each other before a PR (#1348)

Opening a PR needs both `/flo-simplify` and `/verify` to have run, and satisfying
one could clear the other. Every individual block was correct, so the loop was
invisible from any single message; the reporter escaped only by discovering an
undocumented ordering by trial.

Two mechanisms produced it. `reset-edit-gates` treated **any** `Write`/`Edit` as a
code edit — including a scratch probe under the OS temp dir, which can never reach
the branch diff — so a `/verify` run that jotted one cleared the `/flo-simplify`
stamp it had nothing to do with. And `record-verify-outcome` wrote its verdict
without checking the run was still live, so a store arriving after an edit-reset
produced the self-contradictory `verifyRun: false` beside `verifyOutcome: 'PASS'`,
a state `check-before-done`'s message chain has no branch for.

Now: writes under the OS temp dir and into moflo's own gitignored `.moflo/` state
directory no longer reset a gate (reusing the predicate the memory-first gate
already trusts for these paths, #1294); a verdict for an invalidated run is refused
with a stderr crumb instead of recorded; and both blocking gates print the working
order — tests → `/flo-simplify` → `/verify` → its `memory_store` verdict → PR —
rather than naming only whichever gate happens to be missing. The "ran but recorded
no verdict" branch also states that re-invoking `/verify` clears the prior verdict
(#1332, by design), which is why the obvious recovery used to land back in the same
place.

Consumers pick this up with the gate itself; no migration, and no `.moflo/` state
changes shape.

### Fixed — the TaskCreate reminder claimed to block, and shipped that claim (#1326)

`check-before-agent` printed *"Task tool is blocked until then"* on stdout with no
`process.exit(2)` behind it. Nothing was blocked. The same overstatement reached
every install through the CLAUDE.md block `flo init` injects, which filed the
advisory TaskCreate reminder under a heading reading *"Auto-enforced gates"*.

The correction is not "delete the word blocked": the same handler contains a real
hard block (#952 — an Agent spawn under `/fl -s|-h` before `swarm_init` /
`hive-mind_init` exits 2), and the comment above it still claimed *"agent spawning
is never blocked"*, predating that change. Message, comment, and behaviour
disagreed in three directions at once.

The reminder is now plain (`REMINDER: Use TaskCreate before spawning agents.`)
across all five copies, the comment describes what the handler actually does, and
the injected CLAUDE.md block distinguishes blocking gates from advisory ones in the
same four lines it used before — consumers get the correction automatically via the
#1142 injection-drift refresh, without re-running `flo init`.

A guard test pins the invariant to Claude Code's hook contract rather than to any
sentence: stderr + `exit 2` may claim to block, stdout may not, and any case
emitting blocking language must contain the exit that backs it.

### Fixed — a masked test failure satisfied the testing gate (#1322)

`record-test-run` set `testsRun = true` from the submitted command string alone,
never looking at what the run produced. `gate-hook.mjs` parsed the hook payload's
`tool_response` and then discarded it, so no gate could observe an outcome.

The exposure is narrower than it first appears, and the ticket was rewritten
around a probe rather than the original filing. Claude Code's PostToolUse hook
does not fire at all when a Bash command exits non-zero, so an ordinary red suite
already left the flag false — by accident of the hook lifecycle, not by design.
What did defeat the gate is a **masked** exit: `npm test | tail -20`,
`npm test || true`, `npm test 2>&1 | grep -i fail`. The pipeline exits 0,
PostToolUse fires with a clean-looking response, and a red suite credited the
gate.

`tool_response.stdout` / `.stderr` (tail-kept, bounded to 4 KB / 2 KB so the
Windows ~32 KB environment-block limit is never risked — runners print their
summary last) and `.interrupted` now reach `gate.cjs` as `TOOL_RESPONSE_*`. A
matched test command whose output carries a failure summary is not credited, and
**clears** a `testsRun` an earlier green run had earned.

There is no exit status anywhere in the payload, so this is output inspection,
not exit-code fidelity — a genuinely weaker signal, and the code says so. Only
summary shapes count (`2 failed`, `1 failing`, line-start `FAIL`/`FAILED`,
`--- FAIL:`, `test result: FAILED`, `npm ERR!`); a bare "fail" never does,
because it occurs constantly in ordinary passing test names. An explicit
`0 failed` does not match, and empty output still credits — a quiet green
`npm test > /dev/null` is indistinguishable from a silently-masked red one, so
absent stays unknown.

Also fixes pre-existing drift in the third copy of the bridge: `flo init` wrote
a `gate-hook.mjs` that never received #1332's structured-input forwarding and
still shelled out via `execSync` string concatenation, so consumers ran one
bridge after init and another after the next session start. The generator now
emits `bin/gate-hook.mjs` byte-for-byte, pinned by
`tests/guards/gate-hook-parity-guard.test.ts`.

### Fixed — Windows worker daemon had no CPU backpressure (#1358)

`os.loadavg()` is a Unix concept; Node documents it as always returning
`[0, 0, 0]` on Windows. `WorkerDaemon.canRunWorker()` gated dispatch on
`loadavg()[0] > maxCpuLoad`, and `maxCpuLoad` is validated `> 0`, so on Windows
that branch was unreachable — the daemon dispatched workers regardless of load
while still appearing to throttle, because the memory gate below it kept firing.

**Behaviour change for Windows consumers.** The CPU gate is now explicitly
skipped rather than accidentally satisfied, and the daemon logs one warn line
per run naming the platform and the threshold that is no longer being applied.
Memory backpressure is unchanged and still applies on every platform. Workers
that previously always dispatched may now defer under memory pressure with a
clearer reason attached.

Substituting `os.cpus()` tick deltas was considered and rejected: they measure
utilisation percentage where `maxCpuLoad` is run-queue depth (default
`cores * 0.8`, scaled against cgroup quotas by `getEffectiveCpuCount()`), so
feeding one into the other would silently re-scale every configured value.

Three reporting surfaces stop printing a fabricated `0.00` on Windows and emit
`null` / `not measured` instead — `flo performance metrics` (both text and
`--format json`), and the built-in `performance` and `health` workers.

The worker statusline's `⚡` segment now shows the load average the performance
worker actually measured (`⚡n/a` where there is none). It previously rendered
`⚡1.0x` from a `speedup` field that was the literal `'1.0x'` — nothing ever
computed a speedup. `StatuslineData.performance.speedup: string` is replaced by
`performance.loadAvg: string | null`; the shipped `statusline.cjs` never read
this shape, so consumer statuslines are unaffected.

### Removed — five MCP tools that fabricated their entire output (#1353)

**Breaking for anyone calling these five.** `github_repo_analyze`,
`github_pr_manage`, `github_issue_track`, `github_metrics`, and `neural_train`
are deleted; the advertised registry goes 127 → 122.

#1324/#1325 had labelled them with a synthetic-data notice, which was always a
holding position: a notice is a *description*, so an agent that has already
selected the tool and received `{"merged": true}` may never weight it. None of
these five had an honest half to keep. The four `github_*` tools made no GitHub
API call at all — they wrote local JSON and returned `Math.random()` counts, so
`merged` / `approved` described nothing that had happened — and `neural_train`
slept 100ms and persisted a random accuracy in [0.85, 0.95). `github-tools.ts`
is gone entirely, along with the tools' drift-guard ALLOWLIST entries: an
allowlist is for a tool that works and lacks a caller, not for keeping a
fabricating one registered.

**There is no replacement.** Use the `gh` CLI for GitHub work. If you called one
of these, the result you were given was invented — treat prior output as
unreliable rather than porting it forward.

### Fixed — three MCP tools that mixed real data with invented data (#1354)

Unlike the five above, these had a real half worth keeping, so the invented
fields were removed rather than the tool.

- **`system_health`** now probes. Every status but one was the literal
  `'healthy'` and every latency a `Math.random()` draw, so a failing component
  reported healthy. It calls `checkMemoryInitialization`, `getMCPServerStatus`,
  `getDaemonLockHolder` and `isSwarmCoordinatorInitialized`, times each, and
  reports what it observed. A dormant lazily-started component gets its own
  `not-running` status instead of counting as a failure, and `score` is `null`
  rather than `0` when nothing was judgeable. The `deep` and `fix` parameters —
  both accepted and ignored — are gone.
- **`neural_predict`** keeps the real embedding it always computed and drops
  `predictions`: a fixed label list with random confidences that ignored the
  input entirely.
- **`performance_report`** keeps the measured CPU/memory/heap and drops the
  seeded latency percentiles, the throughput counter that was counting calls to
  this tool, the literal `errors: 0`, and the hardcoded `status: 'healthy'`.

`neural_status.avgAccuracy` and the `accuracy` field on a returned model record
also go — `neural_train` was their only writer, so they could only ever average
the placeholders it had persisted.

### Fixed — 23 CLI subcommands called MCP tools that were never registered (#1352)

The failure was not uniform: 18 errored visibly, two swallowed the error and
reported SUCCESS for work never performed, and three left `flo status` rendering
a fabricated all-zeros fallback on every run.

19 handlers are now registered over infrastructure that already existed — the
wrapper had simply never been written (`coverage-router.ts` even carried a
section headed *"Additional Exports for MCP Tools (coverage-tools.ts)"* for a
file that did not exist): `progress_*`, `hooks_coverage-*`, `analyze_diff`,
`mcp_status`, `memory_export`/`import`/`cleanup`/`compress`/`detailed-stats`,
`session_current`/`export`/`import`, `task_retry`/`summary`, and
`hive-mind_task`. Four surfaces with no backing at all are removed instead:
`flo agent logs`, `flo hive-mind optimize-memory`, `flo hooks task-completed`,
`flo hooks teammate-idle`.

Found while verifying the above, each its own consumer-visible bug:

- `movector/{coverage-router,diff-classifier}.ts` used CommonJS `require()` in an
  ESM build, so every code path through them threw at runtime.
- `task_list` treated the `'all'` sentinel as a literal status, so
  `flo status tasks` reported none while `flo status` reported them.
- `memory_cleanup` deleted on the same call that counted candidates — declining
  *"Delete N entries?"* printed "cancelled" after the rows were already gone.
  Deletion is now opt-in via `apply: true`; the CLI counts, prompts, then
  applies. Its unusable-entry rule also keyed on `embedding IS NULL` with no age
  gate, which matched **every row** on a project whose embedding model never
  loaded; an explicit `--older-than` cutoff is now required.
- `progress_*` would have reported "28/28 commands, 419 files" in consumer
  projects with no `src/` at all, because `V3ProgressService` answers an
  unreadable tree with invented values. The handlers now refuse instead.

### Fixed — `flo config` wrote nothing, and the option parser made 45 flags unusable (#1346)

`flo config` had no filesystem import at all: `init` printed *"Creating
claude-flow.config.json…"*, a settings table, and `[OK] Configuration
initialized`, then returned success without writing anything. The healer's
`Config File` auto-fix took that exit code verbatim, so `--fix` reported
`applied: true` on every run while the warning never cleared.

Config now does real read/write through a new `.moflo/config.json` store shared
with the doctor check, so the two cannot disagree about whether a config exists.
The healer derives its verdict from the file existing rather than from an exit
code.

Verifying that fix surfaced the parser defects underneath it:

- A command option now **shadows** a same-named global instead of stacking with
  it. Stacking made all 45 collisions unsatisfiable — `--format yaml` had to
  satisfy both the command's choices and the global's, so it failed with the
  flag and without it. Unblocks `memory export --format csv`,
  `analyze boundaries --format dot`, `session export --format yaml`, and others.
- A global boolean redefined as value-taking is now parsed as value-taking.
  `plugins install pkg --version 1.2.3` came out as `version: true` with
  `'1.2.3'` stranded in positionals, which tripped the global `--version`
  handler: it printed the moflo version and exited without installing anything.
  Also affected `plugins upgrade` and `deployment deploy`/`rollback`.
- 63 options declared a default contradicting their own type (26 booleans as the
  truthy string `'false'`, 37 numbers as `'100'`). Dormant today, but they would
  flip flags like `--force` ON the moment default-application widens. Guarded.
- `embeddings chunk --file` was documented as the alternative to `--text` and
  carried its own example, but `--text` was `required` so the example died at the
  parser, and the action never read `ctx.flags.file` — it chunked the empty
  string. It now reads the file, normalizing CRLF so a Windows-authored document
  chunks identically to its POSIX twin.

Command defaults are applied **only** where they shadow a global. The general
"apply every command default" pass was deliberately not taken: 455 command
options declare defaults the parser has never applied, and enabling them
wholesale would change behaviour across the CLI.

### Security — three advisories resolved via lockfile refresh (#1350)

`hono` 4.12.27 → 4.13.0 (GHSA-8j4g-w8fx-2239), `brace-expansion` 5.0.8 → 5.0.9
(GHSA-rgw5-rvv9-x895), `postcss` 8.5.20 → 8.5.25. Every patched version already
satisfied its parent's existing range, so none of this needed an `overrides`
pin, a major bump, or an upstream release — the lockfile was simply pinned below
the fix.

`hono` is the only one that reaches consumers, transitively via
`@modelcontextprotocol/sdk`. `brace-expansion` arrives through eslint → minimatch
and `postcss` through vitest → vite, so both are dev-only. `npm audit` goes from
3 vulnerabilities (1 high, 2 moderate) to 0, both with and without `--omit=dev`.
`package.json` is untouched.

### Changed — Verify-before-done is now ON by default (#1294)

`gates.verify_before_done` now defaults to **true** (was opt-in/false). Every
`/flo` run now runs the verify-before-done step, delegating to the new `/verify`
skill, before `gh pr create`. `/flo` reuses its Tests phase rather than
re-running it (no double verify), so the added cost is the acceptance-criteria
mapping, not a second suite run. Docs-only diffs remain exempt, so a pure-docs
PR is never blocked.

- **Opt out** per project with `gates: verify_before_done: false` in
  `moflo.yaml`, or per run with `--no-verify`.
- **Migration (automatic, one-time):** on the first session-start after upgrade,
  moflo carries existing projects onto the new default:
  - No `gates.verify_before_done` key → enforces via the new default.
  - The **auto-written template default** (`verify_before_done: false` still
    carrying its generated `opt-in` comment — from the brief window when `flo
    init` shipped it false) is flipped to `true` **once**, recorded in
    `.moflo/migrations.json`. Erring toward *more* verification is safe; silently
    dropping it is the dangerous direction.
  - A **deliberately hand-set** `false` (bare, or with your own comment) is
    **left untouched** — and because the flip is ledger-gated to run exactly
    once, turning verify off later is never overwritten by a future upgrade.
  - To keep verify off, set `gates: verify_before_done: false`.

### Added — `/verify` skill + configurable SDD spec location (#1294)

- New `/verify` skill exercises a change end-to-end against its acceptance
  criteria (the SDD plan's, else the ticket's) and reports a per-criterion
  PASS/FAIL. It is the concrete action that satisfies the verify-before-done
  gate; `/flo` delegates to it (single source of truth for verify mechanics).
- New `sdd.specs_dir` config (default `.moflo/specs`, local + gitignored). Point
  it at a tracked path (e.g. `docs/specs`) to make spec/plan artifacts reviewable
  in PRs. Resolved cross-platform; the session-start indexer honors it and skips
  a double-index when it sits inside a guidance directory.

### Fixed — Daemon orphan-reap cross-kill across shared installs (#1249)

When a project root's `node_modules/moflo` was a symlink sharing another
root's physical install — a git-worktree / Conductor workspace linking
`node_modules` back to the main checkout, or `npm link moflo` across projects
— starting a daemon in one root reaped (killed) the other root's running
daemon as a bogus "same-project orphan". `acquireDaemonLock`'s pre-acquire
reap SIGTERM/SIGKILL'd it. Normal `npm install` consumers (separate physical
copies) were unaffected.

- `projectCliCandidates` (`src/cli/services/daemon-lock.ts`) realpathed the
  full cli.js candidate path, resolving the `node_modules/moflo` symlink and
  collapsing distinct roots onto one path. Fix: realpath the project-ROOT
  PREFIX only (keeps #1145's macOS `/var`→`/private/var` matching), then
  append the relative CLI path literally — a daemon's identity is its project
  root, not the shareable binary it executes.
- Same-root orphan reaping (#1150) preserved; regression tests added in
  `daemon-lock-orphan.test.ts`.

### Fixed — Session-start mutation pluralization

The launcher's `plural()` helper appended a bare `s`, rendering "durable
entrys" instead of "entries" in #1232 durable-sync session-start mutations.

### Fixed — Daemon port collision (#1145, CRITICAL)

Pre-#1145, moflo's daemon HTTP server defaulted to a fixed port (3117). The server retried 3117→3126 on `EADDRINUSE`; the client always POSTed to 3117. When two moflo-using projects ran daemons concurrently on the same machine, the second project's clients routed to the first project's daemon — silently. `flo memory stats`, `flo memory list`, `memory_search`, MCP `memory_store`, `flo memory store/delete`, swarm persistence, aidefence, and write-through-adapter all crossed projects.

#### What changed

- New shared port resolver `src/cli/services/daemon-port.ts` (JS twin at `bin/lib/daemon-port.mjs`). Both server bind site and client RPC route through `resolveProjectPort(projectRoot)` — deterministic `33000 + sha256(path) % 1000` so every project gets its own port.
- `.moflo/daemon.lock` gained a `port` field. Server stamps the actually-bound port after `listen()`; clients read it to discover the daemon without guessing.
- New `GET /api/health` endpoint on the daemon returns `{status, projectRoot, pid, version, uptimeMs}`. Clients probe it on every reachability check; a confirmed `projectRoot` mismatch downgrades the call to direct-SQL (the path that's been provably correct) and emits ONE stderr warn per mismatched port.
- Daemon now hard-fails if the dashboard can't bind any candidate port — pre-#1145 the daemon stayed alive doing internal-worker-only work while HTTP was dead.
- New healer subcheck: `flo healer --fix -c daemon-identity` (alias `identity`). Detects identity mismatches, kills the local daemon, clears the lock, respawns on the per-project port.
- Regression guard at `tests/system/no-fixed-3117-port.test.ts` rejects any new shipped code that references the legacy literal outside the central resolver.

#### Compatibility

- `MOFLO_DAEMON_PORT` env override still wins. Consumers pinning the env keep the pre-#1145 behavior.
- Clients running against pre-#1145 daemons (no `/api/health`, no lock-file `port`) fall through to `LEGACY_DEFAULT_PORT` (3117) — no breakage during the upgrade window.
- Daemons running against pre-#1145 clients keep working; the new port is just announced through the lock file the old client will ignore.

#### Data-integrity advisory

moflo versions ≤4.10.7 had a daemon-routing bug (#1145) where two moflo-using projects on the same machine could silently cross-write each other's databases during any overlap window. If you ran `flo memory store`, MCP `memory_store`, or `flo swarm` across multiple projects concurrently, audit `.moflo/moflo.db` in each project for foreign entries (especially in the `learnings`, `default`, `swarm-*`, and `tasklist` namespaces — indexer-populated namespaces like `guidance`, `code-map`, `tests`, `patterns` are safe because they bypass HTTP). See `docs/internal/1145-daemon-port-collision-analysis.md` §10.2 for the manual reconciliation procedure.

## [3.5.0] - 2026-02-27

### Ruflo v3.5 — First Major Stable Release

This release marks the official rebranding from **Claude Flow** to **Ruflo** and represents the first major stable release after 5,800+ commits, 55 alpha iterations, and 10 months of development.

### Highlights

- **Rebranding**: Claude Flow → Ruflo across all packages (`@moflo/cli`, `claude-flow`, `ruflo`)
- **agentic-flow v3.0.0-alpha.1 Integration**: Full deep integration with 10 subpath exports (ReasoningBank, Router, Orchestration, Agent Booster, SDK, Security, QUIC transport)
- **AgentDB v3.0.0-alpha.9**: 8 new controllers (HierarchicalMemory, MemoryConsolidation, SemanticRouter, GNNService, RVFOptimizer, MutationGuard, AttestationLog, GuardedVectorBackend) + 6 MCP tools
- **215 MCP Tools**: Full Model Context Protocol server with vector memory, neural training, swarm coordination
- **Security Hardening**: Command injection fix, TOCTOU race fix, eliminated hardcoded HMAC keys, timing attack fixes
- **Doctor Health Check**: New `agentic-flow` diagnostic (filesystem-based, ESM-compatible)
- **0 Production Vulnerabilities**: Clean `npm audit` across all packages

### Added

- `agentic-flow-bridge.ts` — Unified lazy-loading bridge for all agentic-flow v3 modules
- Tiered embedding resolution: ReasoningBank WASM (Tier 1) → @moflo/embeddings (Tier 2) → mock fallback (Tier 3)
- Agent Booster local import with npx fallback
- `checkAgenticFlow()` doctor health check
- 7 TypeScript module declarations for agentic-flow subpath exports
- ADR-056: agentic-flow v3 Integration Architecture

### Fixed

- Command injection vulnerability in enhanced-model-router.ts (SAFE_LANGUAGES whitelist)
- TOCTOU race condition in bridge singleton initialization (Promise-based caching)
- 22 agent/skill files updated from stale v1.5.11/v2.0.0-alpha to v3.0.0-alpha.1
- ESM compatibility for doctor checks (filesystem-based instead of `require.resolve`)
- (since removed) @ruvector/gnn pinned to 0.1.25 to fix fatal process crash (issue #216)

### Changed

- All 3 packages bumped from `3.1.0-alpha.55` to `3.5.0`
- Publish tags changed from `alpha`/`v3alpha` to `latest`
- agentic-flow minimum version: `0.1.0` → `3.0.0-alpha.1`
- agentdb minimum version: `2.0.0-alpha.3.4` → `3.0.0-alpha.10`

---

## [3.1.0-alpha.55] - 2026-02-27

### AgentDB 3.0.0-alpha.9 Integration (ADR-053/ADR-055)

- Activated 8 AgentDB v3 controllers with MutationGuard proof engine
- Added 6 new MCP tools: `agentdb_hierarchical_*`, `agentdb_consolidation_*`, `agentdb_semantic_*`
- Fixed controller registry activation bugs (ADR-055)
- Statusline fixes for real-time controller status
- (since removed) Pinned @ruvector/gnn@0.1.25 to fix fatal process crash

## [3.1.0-alpha.43] - 2026-02-15

### Ruflo Branding Fix

- Fixed CLI branding: show 'ruflo' instead of 'claude-flow' when run via `npx ruflo`
- Fixed Windows ESM import crash with `pathToFileURL`
- Fixed init hook prompt overflow and description field

## [3.1.0-alpha.36] - 2026-02-10

### Stability & Compatibility

- Fixed hooks backward compatibility: `--success` and `--file` made optional
- Fixed Windows npm install crash (404 optional dependencies)
- Bumped agentdb to 2.0.0-alpha.3.6
- Fixed V3 build errors (missing helmet, VERSION type, vitest spy)

## [3.1.0-alpha.29] - 2026-02-01

### Security & Agent Teams

- Security fixes, backward compatibility, and Agent Teams hooks
- Added `--settings` flag to upgrade command for Agent Teams
- Fixed npm 11 install crash by pinning agentdb

---

## v3.0.0-alpha Series (2025-10 to 2026-02)

### v3.0.0-alpha.184 — CLI Help & Categorization (2025-12)

- Fixed CLI help categorization across 26 commands
- Published install optimizations
- curl-style installer script
- SEO-optimized npm packages for discovery

### v3.0.0-alpha.170 — Plugins & Marketplace (2025-12)

- **Plugin Marketplace**: 8 official plugins + IPFS registry via Pinata
- **Gas Town Bridge Plugin**: WASM-accelerated orchestrator integration
- **10 RuVector WASM Plugins**: 50 MCP tools for neural computation
- **@moflo/teammate-plugin**: MCP tools for Agent Teams coordination

### v3.0.0-alpha.150 — SONA & SemanticRouter (2025-11)

- **SemanticRouter**: SONA WASM integration with verified benchmarks
- Fixed phantom Claude popups on Windows
- Fixed statusline safe multi-line output for Claude Desktop
- Fixed MCP tool naming (`/` → `_`) for Claude Desktop compatibility
- Memory namespace support in delete command

### v3.0.0-alpha.100 — @moflo/guidance (2025-11)

- **@moflo/guidance Control Plane**: Governance, compliance, and policy enforcement
- Wave 1: Proof, gateway, memory-gate, coherence, hooks, persistence primitives
- Wave 2: Conformance kit, capability algebra, evolution pipeline, artifact ledger
- Wave 3: Civilization-grade primitives (trust, truth, uncertainty, time, authority)
- **Rust WASM Policy Kernel**: SIMD128-accelerated policy evaluation
- **ContinueGate**: Safety gate for agent continuation decisions
- 22-benchmark suite with before/after performance reporting
- CLAUDE.md generators, analyzer, and auto-optimizer
- Content-aware executor with statistical validation (Spearman ρ, Cohen's d)

### v3.0.0-alpha.50 — Core V3 Implementation (2025-10)

- Complete V3 implementation across all ADRs
- ADR-003: Coordinator consolidation + security tests
- Complete hooks system with AgentDB, HNSW, tests
- ReasoningBank guidance system with CLI
- V2→V3 migration documentation
- MCP memory tools upgraded to sql.js + HNSW backend
- Claims-based authorization (ADR-016)
- Node.js worker daemon system
- Auto-update system for @claude-flow packages (ADR-025)
- Replaced all mock implementations with real functionality

### v3.0.0-alpha.1 — Foundation (2025-10)

- Complete V3 monorepo structure (`@moflo/cli`, `shared`, `memory`, `hooks`, `security`)
- 26 CLI commands with 140+ subcommands
- 215 MCP tools via FastMCP 3.x
- RuVector intelligence system (SONA, MoE, HNSW, EWC++, Flash Attention)
- Hive-Mind consensus (Byzantine, Raft, Gossip, CRDT, Quorum)
- 17 hooks + 12 background workers
- 60+ specialized agent types
- Cross-platform helper system

---

## v2.7.x Series (2025-08 to 2025-10)

### v2.7.34 — PostgreSQL & Neural Persistence

- PostgreSQL Bridge with attention, GNN, hyperbolic embeddings
- Neural pattern persistence to disk
- Hive-mind `--claude` flag for spawn command
- Real statusline data, hive-mind shutdown fixes, daemon persistence
- Multi-platform builds (Linux, macOS, Windows) in CI/CD

### v2.7.0 — agentic-flow Integration

- Deep integration with agentic-flow coordination engine
- SDK architecture analysis and hooks & learning integration
- Modular installation strategy
- Optimized v3 migration plan

---

## v2.0.0-alpha Series (2025-05 to 2025-08)

### v2.0.0-alpha.128 — Maturity

- Comprehensive hive-mind optimization
- Database schema robustness (missing columns, optimization errors)
- Auto-rebuild better-sqlite3 on NODE_MODULE_VERSION mismatch
- InMemoryStore interval cleanup for clean process exit

### v2.0.0-alpha.53 — Hook Safety

- Critical hook safety system
- Hive-mind optimization command
- Safety & security features documentation
- Neural Link System with safety protocols

### v2.0.0-alpha.33 — Windows & WSL

- Windows/WSL compatibility fixes
- Module import error resolution
- README restructure for v2.0.0 features
- Comprehensive test suite

---

## v1.x Series (2025-01 to 2025-05)

### v1.0.71 — Final v1 Release

- npm publishing compatibility
- Full CLI command functionality
- SPARC integration with full prompt loading
- Cross-platform support

### v1.0.50 — Swarm & SPARC

- Parallel execution for swarm tasks
- Background task management
- Swarm command with improved error handling
- Claude Code slash commands integration

### v1.0.28 — Project Management

- CLI project management commands
- System monitoring and SPARC commands
- Orchestration templates (monitoring, optimization, security review)

### v1.0.1 — Initial Release (2025-01-01)

- Complete Claude-Flow AI Agent Orchestration System
- Configuration guide and comprehensive tests
- Initial commit

---

## Milestone Summary

| Milestone | Version | Date | Key Feature |
|-----------|---------|------|-------------|
| Initial Release | v1.0.1 | 2025-01 | AI agent orchestration system |
| SPARC Integration | v1.0.50 | 2025-03 | Swarm + SPARC methodology |
| Alpha Foundation | v2.0.0-alpha.33 | 2025-05 | V2 alpha with hook safety |
| agentic-flow | v2.7.0 | 2025-08 | agentic-flow coordination engine |
| V3 Foundation | v3.0.0-alpha.1 | 2025-10 | V3 monorepo, 215 MCP tools |
| Plugin Marketplace | v3.0.0-alpha.170 | 2025-12 | 8 plugins + IPFS registry |
| Guidance Control Plane | v3.0.0-alpha.100 | 2026-01 | WASM policy kernel, ContinueGate |
| AgentDB v3 | v3.1.0-alpha.55 | 2026-02 | 8 controllers, MutationGuard |
| **Ruflo v3.5** | **v3.5.0** | **2026-02-27** | **First stable release, rebranding** |
