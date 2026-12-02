# Plan: reach AI maturity Level 3 (AI Delegated)

Date: 2026-12-02 · Status: Reviewed · Tracking issue: #23

## Why

The Harris AI-DLC maturity framework (`ai-maturity-sdlc.v1`) has four levels: 0 Waterfall/Agile, 1 AI Assisted,
2 AI Directed, 3 AI Delegated. mint-playbook today is a clean **Level 2**: AI drafts the intent, spec, plan and
tasks, and builds and reviews the code, but only under a person's direction at six fixed gates, inside a session that
person keeps open.

Level 3 asks for something different on each of the framework's seven dimensions:

| Dimension | Level 3 descriptor | mint-playbook today | Closed by |
|---|---|---|---|
| How AI is leveraged | A delivery system of agents operating in the background | Runs in an open Claude session | L3-8 runner, L3-12 scheduling |
| Examples / usage | A bug is assigned to AI; it triages, replicates, builds, tests and returns a proposed solution | `maintain` opens an intent and stops | L3-9 queue, L3-10 bug lane |
| Work unit | Full build: tasks, bugs, features, maintenance | Features (with `bugfix` tasks inside) | L3-10 bug lane, L3-13 maintenance items |
| SDLC process | Steps collapse into an asynchronous agent loop | Six human gates in a row | L3-1 to L3-3 policy gates, L3-11 PR loop |
| Timing | Hours (asynchronous) | Hours, but a person must be present at each gate | L3-8, L3-11, L3-12 |
| Value measured | % of tickets deflected away from developers | Nothing measured | L3-4 evidence, L3-14 metrics |
| Impact | 20×+ potential improvement | Not measured | L3-14 baseline and metrics, L3-15 drill |

## Principles

1. **Autonomy is granted by policy, never assumed.** With no policy file, behaviour is exactly today's: every gate
   needs a person. A project opts in with a policy file it commits and reviews like code.
2. **Risk decides how much a person sees, and the agent cannot lower its own risk.** The floor tier is computed
   mechanically from the actual diff. The agent may only raise it.
3. **The agent never writes its own evidence or approvals.** Anything a policy decision rests on is written by the
   CLI or the runner into paths the agent cannot edit.
4. **The controls are never auto-merged.** A diff that touches CI, tests config, hooks, Claude settings, `CLAUDE.md`,
   CODEOWNERS or the policy itself always goes to a person.
5. **Never wait for a person.** A headless run that needs a human, or meets an `ask`, parks the item with a clear
   question and moves on.
6. **Autonomy needs a real boundary.** The hooks guard an honest agent. Headless runs also run sandboxed, fail closed
   and have a cost cap.
7. **Production stays human.** A production release needs a gate a person approved, whatever the policy says.
8. **Measure it against a baseline.** Level 3 is claimed from numbers, not features.

## Dependencies on the existing roadmap (#7)

- **#1 Issue-tracker layer**: needed by L3-9 (queue) and L3-11 (PR loop).
- **#2 TDD support**: hard dependency of L3-10. Its `proof --red` is what proves a bug was reproduced before the fix.
- **#3 Git support**: L3-11 uses #3's merge strategy setting instead of hard-coding one.
- **#4 GitHub support**: L3-9 reuses #4's "start from an issue" entry point and adds only the label queue and the
  claim. L3-11 builds on #4's CI wait and review-comment fix tasks and adds the policy layer, without changing #4.
- **#5 JIRA support**: lists a link from band findings to the tracker; L3-13 must stay consistent with it.

## Work items

Each item goes through the playbook itself (intent → spec → plan → tasks → build → review → release), like #7's.

### Phase 1: foundation (safe autonomy)

**L3-1 (#8) Risk classification from the diff.**
Each feature has a `risk` tier (L0–L3) and a `kind` (`feature`, `bugfix`, `maintenance`). The floor tier is computed
by the CLI from policy path rules over the **actual diff** (`git diff <base>...HEAD`). It is recomputed at the review
gate and again before merge. A built-in, non-overridable rule puts any diff that touches the controls
(`.github/workflows/**`, test and lint config, `hooks/**`, `.claude/**`, `CLAUDE.md`, `CODEOWNERS`, the policy file)
at L2 or above with no auto-merge. The intent-analyst may propose a higher tier, never a lower one. A diff that crosses
into a higher tier than the one approved parks the item for a person. The tier is stored by the CLI in `.playbook/`
state (always-deny for the agent), not in `intent.md`.

**L3-2 (#9) Policy file and engine.**
A committed `playbook-policy.yaml` maps each tier to the gates a person must approve, the gates a policy may approve,
and whether auto-merge is allowed. With no file, every gate is human. The file is a protected path (always-deny for
agents), and a diff that changes it is L2+ (L3-1). `playbook.js policy check` validates the file and prints what each
tier allows. A policy can never let `release` be approved by policy when a deploy MCP server is configured.

**L3-3 (#10) Policy approvals.**
A new CLI verb `playbook.js approve-by-policy <gate>`, called only by the runner. It approves a gate only when the
policy allows it for the feature's computed tier **and** the doc-reviewer's verdict shows no open Critical or
Important finding. The runner captures that verdict from the reviewer's own output, with the document hash, and writes
it to `.playbook/reviews/` (always-deny for agents). The verdict is never read from `docs/playbook/**`. The approval
records `by: 'policy:<file>@<commit>'`. H1 is extended to deny `approve-by-policy` through Bash, as it does for
`approve` today. H7 (`decideRelease`) is changed to require a `by: 'human'` approval of the `release` gate for any
production release.

**L3-4 (#11) Durable, anchored evidence ledger.**
An append-only, hash-chained ledger per feature, written only by the CLI and the runner to an always-deny path, and
exported read-only to `docs/playbook/<slug>/evidence.jsonl` at release. One record per gate request, approval (with
decider and document hash), rejection, tier computation, proof run (command, exit code, output hash), review finding,
merge and release. The runner anchors the chain head outside the agent's reach by posting it as a PR or issue comment
from outside the sandbox. `playbook.js evidence verify` checks the chain against that anchor and fails when a
transition has no record.

**L3-5 (#12) Headless mode: fail closed and kill switch.**
The runner sets a headless marker the agent cannot clear (an environment variable for the `claude -p` process, plus
the runner's own record in `.playbook/`). In headless mode, hooks that fail open interactively fail closed. Any hook
or permission result of `ask` parks the item instead of hanging. A kill-switch file `.playbook/STOP` halts every
runner at its next step.

**L3-6 (#13) Bash write guard.**
A best-effort PreToolUse check on Bash and PowerShell that denies redirects and file-writing commands (`>`, `tee`,
`cp`, `mv`, `sed -i`, `Set-Content` and similar) that target paths outside the task's `owns` and `shared`, or any
always-deny path. It is documented as best effort; the sandbox (L3-7) is the boundary.

**L3-7 (#14) Headless preconditions: sandbox and cost cap.**
`playbook.js run` refuses to start unless a sandbox is on (Claude Code sandbox settings or a container, detected and
recorded) and a per-run and per-stage cost cap is set. The sandbox rules must deny the agent's writes, through any
tool including Bash, to `.playbook/**`, the policy file and every other always-deny path. "Always-deny" in this plan
means enforced by the sandbox, not only by the Edit and Write hooks. The runner checks those rules are in force before
every run, and refuses to run if they are not. The README's managed-settings example gains this headless profile.

### Phase 2: autonomy

**L3-8 (#15) Headless runner.**
`playbook.js run [--once|--loop] [--max-cost <usd>]` drives the state machine with `claude -p`, one fresh session per
stage. This also removes the long-session cost in the README's known limitations. At a gate the policy approves, it
calls `approve-by-policy` and continues. At a gate that needs a person, or when an agent has a question only a person
can answer, it parks the feature (`needs-human`, question in `docs/playbook/<slug>/questions.md` and on the tracker
when one is set) and moves to the next item. It fixes the known "headless approval" limitation. A person answers with
the existing approve, reject and reopen commands, and the next run resumes.

**L3-9 (#16) Label queue and atomic claim.**
Work enters through #4's "start from an issue" entry point. This item adds a queue: issues labelled `agent-ready`,
or `docs/playbook/queue.md` when no tracker is set. A run claims an item atomically (assignee plus `in-progress` label,
re-read to detect a lost race; a lock file locally) so two runners never take the same one. A triage step proposes
kind and tier (which may only raise L3-1's floor). When the item is unclear, it comments the question and labels it
`needs-human` instead of guessing.

**L3-10 (#17) Bug fast lane.** (Needs #2.)
For `kind: bugfix`: triage → reproduce as a failing test with a recorded red proof (#2's `proof --red`), locked by H3
→ fix → green proof → verifier → review → PR. The intent, spec and plan collapse into one `bug.md` (symptom,
reproduction, root cause, fix, risk) with one gate, which the policy may approve for L0–L1. A bug the run cannot
reproduce is parked with what it tried.

### Phase 3: the asynchronous loop

**L3-11 (#18) PR loop and policy auto-merge.** (Needs #3, #4.)
After the PR opens, the runner keeps the item until it is merged or parked. #4 proposes fix tasks from CI failures and
review comments; this item adds the policy rule that accepts those proposals without a person for L0–L1. Only comments
from repository collaborators count, since other comments are untrusted input. Auto-merge uses #3's merge strategy and
is enabled only when: the computed tier allows it, the diff touches no control path, `evidence verify` passes, the
suite baseline is non-empty and CI is green.

Branch protection stance: required human reviews stay. Auto-merge applies only to paths with no required code-owner
review. The runner posts a `playbook/policy` required status check from outside the agent sandbox, so the tier is
enforced by GitHub as well as the CLI. Agents never approve pull requests.

**L3-12 (#19) Background scheduling (GitHub Actions).**
A workflow template `playbook-runner.yml` that runs `playbook.js run --once` on a schedule and when an issue gets
`agent-ready`, using the Claude Code GitHub Action, with the L3-7 sandbox and cost cap. The Claude step gets
read-only repository credentials. Posting the evidence anchor comment and the `playbook/policy` status, pushing, and
enabling auto-merge happen in separate job steps that do not run Claude and hold the write token. The template itself
is a control path (L3-1).

**L3-13 (#20) Maintenance work items.**
`close-the-loop` band findings and an opt-in dependency check (`npm outdated`, `npm audit` or the project's equivalent)
file queue items of `kind: maintenance` instead of opening an intent in the user's session. The policy tiers them
like any other item. A patch-level bump can flow end to end, and a 3-sigma production finding still reaches a person.
Keep it consistent with #5's band-finding link.

### Phase 4: proof

**L3-14 (#21) Baseline and delivery metrics.**
First, record a baseline on a real project before Level 3 features are switched on: lead time per item and human
touches per item, from git and tracker history. Then `playbook.js metrics [--since <date>] [--json]` reports, from the
ledgers and GitHub merge events:

- tickets deflected: items merged with no human code edit and no human approval beyond what the policy requires;
- lead time from claim to PR and to merge;
- human touches per item, against the baseline;
- parked rate and the reasons;
- cost per item;
- escapes: bugs later reopened or traced to an item;
- merges that skipped a policy-required gate, found by reconciling GitHub merge events against the ledgers.

The output is a Markdown report plus JSON, so a team can feed its maturity assessment.

**L3-15 (#22) Level 3 acceptance drill.**
A fixture repository with seeded issues: one bug, one small L0 feature, one maintenance bump, one ambiguous request,
one L2 change, and one change that edits a CI workflow. One headless run must:

- deliver the first three as merged PRs with no person involved;
- park the ambiguous request with a sensible question;
- stop the L2 change at its human gate;
- refuse to auto-merge the CI change;
- leave verified evidence for all six.

It runs on demand, because it costs money, and the result is committed as a report.

## Order and parallel work

```
L3-1 tier ──► L3-2 policy ──► L3-3 policy approvals ──┐
L3-4 evidence ─────────────────────────────────────────┤
L3-5 headless mode ─┬─ L3-6 Bash guard ─────────────────┼─► L3-8 runner ─┬─► L3-10 bug lane (+#2)
L3-7 preconditions ─┘                                   │               ├─► L3-9 queue (+#1, #4) ─► L3-13 maintenance
                                                        │               └─► L3-11 PR loop (+#3, #4, L3-4) ─► L3-12 Actions
L3-4 evidence ─► L3-14 metrics ─────────────────────────────────────────────────────────────► L3-15 drill (needs all)
```

- L3-1, L3-4, L3-5, L3-6 and L3-7 can start now, in parallel.
- L3-2 needs L3-1; L3-3 needs L3-2 and L3-4.
- L3-8 needs L3-3, L3-5 and L3-7.
- L3-9 needs L3-8, #1 and #4. L3-10 needs L3-8 and #2. L3-11 needs L3-8, L3-4, #3 and #4.
- L3-12 needs L3-11. L3-13 needs L3-9.
- L3-14 needs L3-4; record the baseline as early as possible.
- L3-15 needs everything else.

## Exit criteria: when we claim Level 3

The L3-15 drill passes **and**, on a real project over at least 20 eligible items after the baseline:

1. Bugs labelled `agent-ready` reach a merged PR with no person involved when their tier allows it, with a recorded
   red-then-green proof.
2. The runner works in the background (scheduled or on a label) and never waits for a person: it parks instead.
3. Bugs, features and maintenance items all flow through it.
4. At least 50% of eligible (L0–L1) items are deflected, and `evidence verify` passes for every item.
5. Median claim-to-PR time for L0–L1 items is under 4 hours.
6. Zero merges skipped a policy-required gate, reconciled from GitHub merge events against the ledgers.
7. The escape rate is 5% or less of deflected items.
8. Human touches per L0–L1 item are at least 5× lower than the baseline. The report states the measured ratio
   against the framework's 20× ballpark.

## Out of scope

- Production deployment by agents. Production releases stay human (L3-3).
- Multi-repository features (a known limitation; unchanged).
- Local cron and Task Scheduler docs; the Actions template is enough for background running.
- Jira, GitLab and others beyond what #5 and #6 already plan.

## Risks

| Risk | Mitigation |
|---|---|
| The agent lowers its own tier | Floor tier computed from the actual diff by the CLI, recomputed before merge (L3-1) |
| The agent forges review verdicts or evidence | Verdicts and ledger written only by the CLI or runner to always-deny paths; chain head anchored outside the sandbox (L3-3, L3-4) |
| The agent weakens CI, then auto-merges on "green" | Control paths are always L2+ and never auto-merge (L3-1, L3-11) |
| A permissive policy lets risky work merge unseen | Default all-human; policy changes are L2+; L2+ never auto-merges by default |
| Hooks bypassed through Bash in an unattended run | Sandbox required, fail closed, Bash write guard, kill switch (L3-5 to L3-7) |
| Branch protection blocks auto-merge, tempting bot self-approval | Agents never approve PRs; auto-merge only where no human review is required; policy status check (L3-11) |
| Prompt injection through PR comments | Only collaborator comments become fix tasks (L3-11) |
| Runaway cost | Per-stage and per-run caps; fresh session per stage |
| Two runners take the same item | Atomic claim (L3-9) |
| Metrics flatter the tool | Baseline first, merges reconciled from GitHub events, escape-rate ceiling (L3-14) |
