# Execution Mode Details

The execution mode chooses how work is carried out across the phases. Pass `-s/--swarm`, `-h/--hive`, or `-n/--normal` (default).

The SDD/verify modifiers (`-sd`/`--sdd`, `-v`/`--verify` — see `./sdd.md`) are **orthogonal** to execution mode: they change *what stages run* (spec/plan front-half, verify-before-done), not *how work is carried out*. So `--sdd -s` runs the spec→plan→implement→verify cycle with a swarm carrying out the implement/test phases. Note `-sd` (SDD) is a distinct token from `-s` (swarm) — they compose, they don't collide.

## SWARM mode (`-s`, `--swarm`)

> **MANDATORY when `-s` is passed.** Your first Execute-phase action MUST be `mcp__moflo__swarm_init`, followed by `mcp__moflo__agent_spawn` for each role. Spawning subagents via `Agent` (or `Task`) without first registering the swarm is a violation of the swarm-registration contract. The `Agent` PreToolUse gate will BLOCK the call until `swarm_init` runs. Even when you also use `Agent` for parallelism, the moflo swarm IS the registration surface — call it first. See CLAUDE.md "⛔ Protected functionality — swarm + hive-mind".

> **`-s` is the user's request for agents.** An ambient "don't call the Agent
> tool unless the user requested it" is satisfied by the flag — dispatch.
> `swarm_init`/`agent_spawn` are MCP tools, so a suppressed run still registers a
> swarm and passes the registration gate while dispatching nobody. If you cannot spawn
> `Agent`, say so and stop.

Swarm mode coordinates agents through the moflo swarm coordinator, then spawns workers via the `Agent` tool.

Roles:
- `researcher` — analyzes the issue, searches memory, finds patterns
- `coder` — implements changes following the plan
- `tester` — writes and runs tests
- `/flo-simplify` — moflo's adaptive code review skill (sized to diff, parallel agents on big changes)
- `reviewer` — reviews code before PR

Required pattern:
```javascript
// 1. Create the task list first
TaskCreate({ subject: "📋 [Researcher] Research issue", ... })
TaskCreate({ subject: "💻 [Coder] Implement changes", ... })
TaskCreate({ subject: "🧪 [Tester] Test implementation", ... })
TaskCreate({ subject: "🔍 [Reviewer] Run /flo-simplify on changed files", ... })

// 2. Init the swarm — MANDATORY, gate-enforced
mcp__moflo__swarm_init({ topology: "hierarchical", maxAgents: 8, strategy: "specialized" })

// 3. Register each agent with the coordinator — MANDATORY
mcp__moflo__agent_spawn({ agentType: "researcher", ... })
mcp__moflo__agent_spawn({ agentType: "coder", ... })
mcp__moflo__agent_spawn({ agentType: "tester", ... })
mcp__moflo__agent_spawn({ agentType: "reviewer", ... })

// 4. Now safe to dispatch via Agent tool for parallel execution
Agent({ prompt: "...", subagent_type: "researcher", run_in_background: true })
Agent({ prompt: "...", subagent_type: "coder", run_in_background: true })

// 5. Confirm the agents really started
mcp__moflo__swarm_status({})   // read realAgents.startedSinceSwarmInit

// 6. Wait for results, synthesize, continue
```

`agent_spawn` adds a record; only the `Agent` tool starts an agent. Decide from `realAgents.startedSinceSwarmInit`:

| `thisSession` | `otherSessions` | Action |
|---|---|---|
| 1 or more | any | The swarm ran. Continue. |
| 0 | 1 or more | Not confirmed: these agents may belong to another Claude session. Call `swarm_status` with `includeAgents: true` and match the agent types you dispatched. |
| 0 | 0 | No agent was recorded. Tell the user, and never report the swarm as having run. If agents did return results, recording is not working: suggest `flo healer -c agent-tracking`. |

## HIVE-MIND mode (`-h`, `--hive`)

> **MANDATORY when `-h` is passed.** Your first Execute-phase action MUST be `mcp__moflo__hive-mind_init`. The `Agent` PreToolUse gate will BLOCK any subagent spawn until hive-mind init has run. See CLAUDE.md "⛔ Protected functionality — swarm + hive-mind".

> **`-h` is the user's request for agents** — same as SWARM above. One context
> cannot form a consensus; if you cannot spawn `Agent`, say so and stop.

Several independent agents judge the same work. moflo reads each result from the agent's own report, so you cannot answer for them.

| Question | `kind` | How it ends |
|---|---|---|
| Is this plan or change right? | `findings` | Every finding is kept, then proven or disproven |
| Which option is better, when neither can be proven? | `choice` | The judges vote, and every dissent is reported |

Required pattern:
```javascript
// 1. Init the hive — MANDATORY, gate-enforced
mcp__moflo__hive-mind_init({ topology: "mesh" })

// 2. Open a review. Name the material and what it must do, not your own conclusion
mcp__moflo__hive-mind_review({ action: "open", kind: "findings",
  question: "Does the plan in <path> solve the ticket?", requirements: ["..."] })

// 3. Launch one agent per returned judge, in one message, with its prompt UNCHANGED
Agent({ subagent_type: "reviewer", prompt: judges[0].prompt })
Agent({ subagent_type: "reviewer", prompt: judges[1].prompt })
Agent({ subagent_type: "reviewer", prompt: judges[2].prompt })   // and any others

// 4. When all have finished, read the result
mcp__moflo__hive-mind_review({ action: "status", reviewId })

// 5. Prove or disprove each finding with a test or command, then record it
mcp__moflo__hive-mind_review({ action: "resolve", reviewId, findingId: "F1",
  outcome: "confirmed", evidence: "<what you ran and what it showed>" })
```

Three standard judges run by default: `requirements`, `edge-cases` and `disprove`. When the user asks for other roles or more agents, or the ticket needs a specialist, pass `judges` in step 2. The list replaces the standard three, so include those you still want. Launch one agent per judge, and give each a different job:
```javascript
judges: [
  { job: "requirements", instructions: "Check each requirement in turn. Look for one the work does not meet." },
  { job: "edge-cases", instructions: "Look for unusual input, leftover state and other operating systems." },
  { job: "disprove", instructions: "Assume the work is wrong and try to prove it." },
  { job: "security", instructions: "Look for ways an attacker could misuse this." }
]
```

For a `choice`, name the options in step 2 and skip step 5:
```javascript
mcp__moflo__hive-mind_review({ action: "open", kind: "choice", options: ["REST", "GraphQL"],
  question: "Which API style fits the service described in <path>?" })
```

When two findings are the same problem, resolve one with `outcome: "duplicate"`, `duplicateOf: "F1"` and `evidence` saying why.

Act on `verdict`, and follow the `next` field it comes with:

| `verdict` | Action |
|---|---|
| `incomplete` | A judge gave no readable result. Launch a new agent for that job. NEVER treat it as a pass. |
| `needs-proof` | Resolve each open finding. NEVER drop one because only one judge reported it. |
| `fail` | A finding is confirmed. Fix it, then resolve it as `fixed`, with the test that now passes as `evidence`. Open a new review if the fix changed more than the finding needed. |
| `ask-user` | Show the unresolved findings to the user and let them decide. |
| `pass` | Continue. |
| `decided` | Report the choice and every dissent. |
| `no-decision` | Give the user the votes and reasons, and let them choose. |

NEVER cast votes for judges with `hive-mind_consensus`. It counts votes from registered workers, and registering a worker does not start an agent.

## NORMAL mode (default)

Single Claude execution without spawning sub-agents.
- Still uses TaskCreate for tracking
- Still creates tasks for visibility
- Post-task neural learning hooks still fire
- No agent spawning, no swarm/hive init required

## Why these are MANDATORY

Swarm and hive-mind are headline moflo product surface (CLAUDE.md "⛔ Protected functionality"). When the user explicitly opts in via `-s`/`-h`, the protected MCP surface MUST be exercised — falling back to "Claude-native parallelism" via `Agent` tool calls without coordinator registration is the failure mode this rule exists to prevent. The PreToolUse gate enforces this; opt-out is `gates.swarm_invocation_gate: false` in `moflo.yaml`.
