---
name: verify
description: Verify-before-done — exercise the current change end-to-end against its acceptance criteria (the SDD plan's, or the ticket's) and report a per-criterion PASS/FAIL verdict, then record the outcome to memory. This is the concrete action that satisfies moflo's verify-before-done gate (`gates.verify_before_done` / `/flo -v` / `/flo -sd`). Use before `gh pr create` when the change must be proven to work, not just tested in passing. Verifies only — it does not fix; on FAIL it reports the gaps and stops.
arguments: "[issue-number | spec-slug]  (defaults to the current branch's issue/spec)"
---

# /verify — Verify Before Done

Prove the current change **actually does what it was supposed to** before it ships. `/verify` is the end-to-end completion check for moflo's SDD cycle: it takes the change's **acceptance criteria**, exercises the change against each one with concrete evidence, and returns a per-criterion verdict. It is the action that makes the [verify-before-done gate](../../guidance/moflo-sdd.md) mean something — running it is what unblocks `gh pr create` when `gates.verify_before_done` is on.

**Arguments:** $ARGUMENTS

`/verify` **verifies, it does not fix.** If a criterion fails, it reports the gap and stops — the caller (you, or the `/flo` flow) decides what to do. This separation is deliberate: a checker that also patches can rationalise its way to green.

## What satisfies the gate

Invoking this skill (name `verify`) trips the `record-verify-run` hook, which flips the `verifyRun` state. **That alone does not open the gate**: `check-before-done` also requires the recorded verdict to be `PASS`, which reaches it from the `metadata.overall` your Step 5 store writes. It checks that verdict against `metadata.criteria` as well: a PASS with no criteria, or with any criterion that is not `PASS`, is recorded as `UNVERIFIED`. So a run returning FAIL leaves `gh pr create` blocked — as it should, since the change did not meet its criteria — and a run that stores prose without `metadata` counts as *no verdict* and blocks too.

**Only `/verify` satisfies it** — `/ward` and `/quicken` are targeted audits, not an end-to-end verification. A source edit *after* verifying invalidates both the flag and the verdict, so run `/verify` as the last step before the PR.

## Step 0 — Memory first

Search memory before reading files, same as any task (satisfies `memory_first`, surfaces prior verify runs for this area):

```
mcp__moflo__memory_search { query: "verify <feature keywords>", namespace: "verify" }
```

**Search `verify`, never `learnings`.** Verdict records moved out of `learnings` — see Step 5.

## Step 1 — Locate the acceptance criteria

Resolve the criteria to check against, in priority order — **stop at the first that exists**:

| Source | How to find it | When |
|--------|----------------|------|
| SDD **plan** | `flo sdd list` → the slug for this branch → read its `plan.md` "Acceptance Criteria" | `--sdd` runs |
| SDD **spec** | same slug → `spec.md` "Acceptance Criteria" | spec authored, no plan criteria |
| **Ticket** | `gh issue view <n>` → the `## Acceptance Criteria` section | plain `-v` run, no spec |
| **Inferred** | derive 2–4 checkable criteria from what the user asked for, and say so | nothing above exists |

**Never infer criteria from the diff.** Criteria read off the code describe what was built, so they always pass. Write down what the request requires first, then look at the diff. Record where the criteria came from as `criteriaSource` in Step 5.

Never hand-write the spec path — get it from `flo sdd` (the CLI builds paths that work on every OS). If an explicit `<issue-number | spec-slug>` argument was passed, use it directly.

## Step 2 — Map each criterion to a concrete check

For every acceptance criterion, pick the **cheapest evidence that actually proves it**:

| Criterion shape | Verification action |
|-----------------|---------------------|
| Logic / behavior / bug-fix | A passing test that **specifically** exercises it — reuse the suite run already done this session (see below); run only a missing/targeted test |
| Build / types / packaging | The project's build or typecheck command — reuse if already run since the last edit |
| Integration / e2e | The project's e2e or integration runner |
| User-facing / UI / CLI output | Run the real thing — use `/run` to launch the app/CLI and observe the actual output (a screenshot or captured stdout is the evidence) |
| Config / docs / non-code | Inspect the artifact directly and confirm it says what the criterion requires |

**Reuse fresh evidence — do not re-run what this session already ran.** This is the key to avoiding a **double verify**. If the tests/build already ran green this session with no source edit since — which is exactly the case when `/flo` invokes `/verify` right after its Tests phase — that run **is** the evidence: cite it, don't execute it again. `/verify`'s job is the *mapping* (which criterion is proven by which existing result) and *gap-finding* (criteria no check covers), **not** re-running the suite. Only execute a check whose evidence doesn't already exist this session.

**Discover the commands from the project — never assume.** When you *do* need to run something (a criterion nothing covered yet), read `package.json` scripts / `Makefile` / language toolchain and use what the repo already uses (`npm/yarn/pnpm test`, `vitest`, `jest`, `pytest`, `cargo test`, `go test`, …). To stay cross-platform, invoke the project's own scripts, don't shell out to `bash`-only constructs.

## Step 3 — Execute the gaps and gather evidence

Run **only the checks whose evidence doesn't already exist** this session; for everything else, cite the run that already happened. Capture, per criterion, the **specific** evidence: the passing test name, the build exit, the observed output. "The suite passed" is not evidence for a criterion unless a test actually exercises *that* criterion — if none does, that is a **gap**, not a pass (consider `/ward` to fill it, in a separate step). The distinction from a plain test run is the whole point: tests prove the code works; `/verify` proves the change did **what the ticket asked**.

## Step 3.5 — Independent judge (larger changes only)

You may have written this change, so on a larger one an agent that did not write it checks it too. Get the size from the classifier `/flo-simplify` uses:

```bash
node .claude/helpers/simplify-classify.cjs
```

| `tier` | Action |
|--------|--------|
| `TRIVIAL`, `SMALL` | Skip to Step 4. NEVER launch a judge |
| `NORMAL`, `DEEP`, or the classifier cannot run | Run one judge, as below |

**Running this skill is the user's request for that one agent.** If the user asked for no agents, or you cannot launch one, reach moflo's MCP tools, or open the review, add `independent judge` to `notTested` and go to Step 4.

**First, look for an earlier review of this change.** NEVER launch another judge for a fix. Retrieve the newest `verify` record for this issue or slug and read `metadata.reviewId`. If it has one, and only fixes were made since, use that review: skip items 1 and 2, resolve each fixed finding as `fixed` with the test that now passes as `evidence`, and continue from item 3. Open a new review only if there is none, or the change grew beyond the fixes.

1. **Open a review.** Put the Step 1 criteria in `requirements`, plus the project's own standing rules that apply. NEVER include your own verdict or evidence:

```json
{
  "action": "open",
  "kind": "findings",
  "question": "Does the change on this branch do what was asked? See it with `git diff <base>`, and read any source you need. Report only problems it causes, or requirements it leaves unmet, not problems that were there before.",
  "requirements": ["<criterion 1>", "<criterion 2>", "Does not break or degrade other parts of the project"],
  "judges": [{ "job": "independent", "instructions": "Check whether the work meets the requirements, and find every problem you can." }]
}
```

   Pass it to `mcp__moflo__hive-mind_review`. `<base>` is the commit the branch started from: `git merge-base HEAD origin/<default branch>`, or the local default branch when there is no remote. In `question`, also name new files git does not track yet, because `git diff` leaves them out. If the diff has files missing from the classifier's `stats.files`, tell the judge to skip those: moflo installed them.

2. **Launch the judge** in the foreground with the returned prompt UNCHANGED. Always use Sonnet, whatever model the session uses:

```javascript
Agent({ subagent_type: "reviewer", model: "sonnet", description: "Independent judge", prompt: judges[0].prompt })
```

3. **Read the result** with `{ action: "status", reviewId }`. NEVER report a result for the judge yourself.
4. **Prove or disprove every finding** with a test or command, then record it with `{ action: "resolve", reviewId, findingId, outcome, evidence }`. A finding is a claim until you reproduce it. Use `disproven` for one that also happens without this change, and say so in `evidence`. Write any new test file OUTSIDE the repository, such as in the system temp directory: an edit inside it cancels this verification.
5. **Add one row to the Step 4 table**, `No confirmed problem from the independent judge`, and put the `reviewId` in the Step 5 record. A confirmed finding that contradicts a criterion makes that criterion `FAIL` too:

| Review `verdict` | Row verdict |
|------------------|-------------|
| `pass` | `PASS` |
| `fail` | `FAIL` |
| `needs-proof` | None yet. Finish item 4 for every open finding |
| `incomplete` | Launch one new judge with the same prompt. If that also gives no result, `UNVERIFIED`. Tell the user why. If they agree to go without a judge, drop the row and add `independent judge` to `notTested` |
| `ask-user` | `UNVERIFIED`. Show the user each finding you could neither prove nor disprove. If they accept it, `PASS`, with their words as evidence |

## Step 4 — Verdict

Emit a per-criterion table. **PASS only when every criterion has affirmative evidence.** Any criterion with no covering check is `UNVERIFIED`, which counts as **not passing**.

```
| # | Acceptance criterion | Evidence | Verdict |
|---|----------------------|----------|---------|
| 1 | <criterion>          | <test/output/observation> | ✅ PASS / ❌ FAIL / ⚠️ UNVERIFIED |
```

Those three are the only verdicts: a partly met criterion is `FAIL`. Derive the overall verdict from the rows:

| Rows | Overall |
|------|---------|
| Any `FAIL` | `FAIL` |
| No `FAIL`, but any `UNVERIFIED`, or no rows at all | `UNVERIFIED` |
| At least one row, and all `PASS` | `PASS` |

**List what you did not test** — every operating system, runtime version, or environment the change must support that no evidence covers, such as macOS when you ran only on Linux. Put it in `notTested` in Step 5. It does not change the verdict, unless a criterion names that environment; then the criterion is `UNVERIFIED`.

## Step 5 — Record the outcome to memory

Always store the result (feeds learning and the SDD trail). **Store every attempt under its own key, before anything is fixed** — reusing a key overwrites the earlier FAIL, and the record then shows only passes. End the key with the current UTC time, to the second, as in `verify:login-timeout:20260803T220015`. Store it **twice over**: the prose summary in `value`, and the Step 4 table itself — unflattened — in `metadata`.

```
mcp__moflo__memory_store {
  namespace: "verify",
  key: "verify:<slug-or-issue>:<UTC time, YYYYMMDDTHHMMSS>",
  value: "<overall PASS/FAIL/UNVERIFIED> — per-criterion: <criterion → evidence → verdict>; commit <sha>",
  tags: ["verify", "sdd"],
  metadata: {
    type: "verify-record",
    issue: "<slug-or-issue>",
    commit: "<sha>",
    overall: "PASS" | "FAIL" | "UNVERIFIED",
    verifiedAt: "<ISO-8601>",
    criteriaSource: "plan" | "spec" | "ticket" | "inferred",
    notTested: ["<environment no evidence covers>"],   // [] when nothing is missing
    reviewId: "<Step 3.5 review>",   // omit when no judge ran
    criteria: [
      { id: 1, statement: "<criterion>", verdict: "PASS" | "FAIL" | "UNVERIFIED",
        evidence: "<test name / observed output>", freshlyExecuted: true }
    ]
  }
}
```

**Store to `verify`, never `learnings`.** A verdict is audit exhaust — one commit, one issue, criteria that never apply again — and `memory_search` returns a bounded set, so every verdict parked in `learnings` displaced a reusable lesson. The move is free: `record-learnings-stored` matches any `memory_store`, and `record-verify-outcome` keys on the `verify:` **key prefix**, not the namespace. Both gates still fire.

**Why both.** `value` is what gets embedded for semantic search, so it stays prose — a JSON blob there would degrade every future `verify` search. `metadata` is stored verbatim and not embedded, so the structure survives without that cost. `memory_retrieve` returns the parsed `metadata` object for non-chunk entries, which is what makes the record readable rather than write-only.

**`freshlyExecuted` is required on every criterion, not optional.** Step 3 deliberately permits *citing* an earlier green run instead of re-executing. That is a sound cost optimisation, but it means evidence may be a citation rather than a fresh result — set `freshlyExecuted: false` when you cited. Without that flag a later reader silently inherits stale evidence and cannot tell a re-verified criterion from a re-cited one.

**Never record an exit code.** Claude Code's `tool_response` for Bash carries `stdout`/`stderr` but **no exit status**, and PostToolUse does not fire at all when a command exits non-zero. `evidence` is therefore descriptive by necessity; a field named `exitCode` would be agent-narrated fiction, which is the problem this record exists to remove.

`overall` MUST follow the Step 4 table. Record a FAIL as a FAIL; the store is the audit trail, and a verdict that only ever reads PASS is worth nothing.

## Step 6 — Report

One concise summary: overall verdict, the per-criterion table, and — on FAIL/UNVERIFIED — exactly which criteria are unproven and what evidence is missing. Always state when the criteria were inferred, and list everything in `notTested`; the caller MUST carry both into the PR body. Do **not** open the PR or edit code from here; hand the verdict back to the caller.

## See Also

- `.claude/guidance/moflo-sdd.md` — the SDD cycle and the verify-before-done gate this skill satisfies
- `.claude/skills/fl/sdd.md` — how `/flo` invokes `/verify` at the verify step
- `.claude/skills/ward/SKILL.md` — fills coverage gaps `/verify` surfaces (audit, not a completion gate)
- `.claude/skills/run/SKILL.md` — launch the real app/CLI for user-facing criteria
