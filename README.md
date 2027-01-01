# mint-playbook

A Claude Code plugin that runs an AI-native SDLC on any project, new or existing. From a one-line
idea it drafts `intent.md` → `spec.md` → `plan.md` → `tasks.md` and stops for your approval after
each one. Then it builds the independent tasks in parallel git worktrees, reviews the branch,
writes release notes, and opens a GitHub pull request (or leaves a local branch).

- Every document is a human gate. Only you can approve, reject or reopen one.
- Code is written only by builder agents, each in its own worktree, after the `tasks` gate.
- Nothing is pushed until you approve the `release` gate.

Requirements: Claude Code, git, Node.js 18 or later. `gh` is optional; you need it for the PR.
The plugin has no npm dependencies.

## Install

In Claude Code:

```
/plugin marketplace add D:\mint-playbook
/plugin install mint-playbook@mint-playbook
```

Restart Claude Code afterwards. To try it without installing, start Claude Code
with `claude --plugin-dir D:/mint-playbook`.

The hooks do nothing in a repository that has no `.playbook/state.json`, so you can leave the
plugin on everywhere.

## Claude and Codex

See the [Codex adapter](adapters/codex/README.md) and [supervised two-way handoff](docs/client-handoff.md). A person can start a task with either client and switch once on a recognized usage or context limit.

## Quick start

In the project's folder:

```
/mint-playbook:playbook "a CLI that converts CSV to JSON"
```

The playbook:

1. Runs `git init` and makes an initial commit if the folder is not a repository yet (it asks
   first).
2. Confirms optional WCAG testing (off by default), then creates the playbook state (`.playbook/`, gitignored) and a feature slug such as
   `csv-to-json-cli`.
3. Asks you questions one at a time, drafts `docs/playbook/<slug>/intent.md`, has a fresh
   `doc-reviewer` review it and fixes what it finds, then stops:

```
**intent is ready for your review:** `docs/playbook/csv-to-json-cli/intent.md`
...
To approve, type:  /mint-playbook:approve intent
To reject, type:   /mint-playbook:reject intent "<what to change>"
```

Read the document, then type one of the two commands. After an approval the playbook goes on to
the next step. Run `/mint-playbook:playbook` with no idea at any time to resume where you
stopped. It reads the state, so a new session works too.

### Optional WCAG tests

Confirm once at project initialization. Press Enter at the interactive prompt to confirm off. For non-interactive initialization pass `--wcag off` or `--wcag on` to `init` or the first `queue start`. Without a choice the CLI stops before creating state or claiming an issue. Check the project setting with `playbook.js config get wcagTests` and change it with `playbook.js config set wcagTests on` or `off`. The setting guides new test plans. It does not disable existing checks or certify compliance.

## Stages and gates

| # | Step | Skill | Output (in `docs/playbook/<slug>/`) | Gate |
|---|---|---|---|---|
| 1 | Capture the intent (questions, one at a time) | `capture-intent` | `intent.md` | `intent` |
| 2 | Spec: discovery of existing code, or a stack choice; R1..Rn, design, constraint → control table, areas of concern | `write-spec` | `spec.md` | `spec` |
| 3 | Plan: files, order of work, risks, proof | `plan-mode` | `plan.md` | `plan` |
| 4 | Split into independent tasks and draft bootstrap proposals | `split-tasks`, `claude-md` | `tasks.md`, `bootstrap/` | `tasks` |
| 5 | Build in parallel waves: branch, test baseline, T0 applies the bootstrap, builders, merges, verifier | `run-tasks`, `feedback-loop`, `clean-code` | code and tests on `playbook/<slug>` | none (stops only on questions or failures) |
| 6 | Review: reviewer and security-reviewer in parallel; Important findings become fix tasks | `pr-review` | `review-report.md` | `review` |
| 7 | Release notes; after approval push and `gh pr create`, or leave the local branch | `release-gate` | `release-notes.md`, PR link | `release` |
| 8 | Maintain: control-band findings become `maintenance` items in the work queue; an incident to fix now opens a new feature at the `intent` gate | `close-the-loop` | new feature folder | `intent` |

How a gate works:

- For `intent`, `spec` and `plan`, a fresh read-only `doc-reviewer` agent reviews the draft first
  (template, upstream documents, real paths, requirement coverage). The step fixes every Critical
  and Important finding, asks you anything only you can answer, and re-reviews, up to 3 rounds.
  The result is saved in `docs/playbook/<slug>/reviews/<gate>.md` and shown in the approval pack,
  including any finding still open.
- The step requests the gate. Its status becomes `awaiting-approval` and the document's hash is
  recorded. The playbook shows an approval pack and stops.
- `/mint-playbook:approve <gate>` approves it. The approved document is then hash-locked, so a
  hook denies edits to it.
- `/mint-playbook:reject <gate> "<reason>"` sends the step back for rework with your reason.
  Put the reason in double quotes, and do not use `$` or backticks in it. The command runs
  through shell preprocessing, which would expand them.
- `/mint-playbook:reopen <gate>` unlocks an approved document. Every later gate becomes `stale`
  and must be approved again.

Gate statuses are `pending`, `awaiting-approval`, `approved`, `rejected` and `stale`.

**Risk tier.** Every feature has a risk tier, `L0` (lowest) to `L3`, and a kind (`feature`,
`bugfix` or `maintenance`). Both live in `.playbook/state.json`, never in a document.

- The intent step proposes the kind and, when needed, a higher tier with
  `playbook.js risk propose [<tier>] --kind <kind>`. The kind is fixed once the `intent` gate is
  approved.
- The floor tier is computed from the feature branch's real diff against the commit the feature
  started from (`startSha`, recorded in the state by `init` and `feature new`). Features created
  before that fall back to `branch.playbook/<slug>.playbookBase`, and a base that is the branch
  itself or ahead of it is refused. Once the branch has been seen, or a task is done, a missing
  branch is an error.
- The tier is recomputed when the `review` and `release` gates are requested and again when they
  are approved: if it rose in between, the approval is refused until the gate is requested again.
  `playbook.js risk compute` or `risk check` recompute it at any time.
- A diff that touches a **control path** is at least `L2` and is marked never to auto-merge.
  Control paths are CI workflows, hooks, `.claude/`, any `CLAUDE.md`, `.mcp.json`, `CODEOWNERS`,
  `playbook-policy.yaml`, `release/approved-changes.json` and test or lint configuration. The full
  list is `CONTROL_PATHS` in `lib/risk.js`.
- The tier can be raised but never lowered through the CLI. A floor once computed stays, even if
  the file is later reverted.
- Each approval records the tier it was given at. If the tier later rises above it,
  `risk check` exits with code 3 and the feature is flagged for a person until a person approves
  the next gate at the new tier.

### Evidence ledger

Each feature has an append-only ledger at `.playbook/evidence/<slug>.jsonl`, written only by
`playbook.js` (agents are always denied `.playbook/`). It records:

- feature creation;
- every gate request, approval (decider, tier and document hash), rejection and reopen;
- every risk tier change;
- every proof run (command, exit code, output hash);
- every task merge or failure.

Each record carries the hash of the one before it, and the feature's state keeps the head.

- `playbook.js evidence verify` checks the chain. It replays the records against the state and
  fails when a gate status, approval, done task or risk tier has no record.
- A rewrite that recomputes every hash is caught only against an **anchor** kept outside the
  agent's reach. `evidence head` prints `<count> <hash>`. In GitHub Actions, `publish` posts it as
  a PR comment each time it pushes new commits or opens the PR (see Scheduled runs in GitHub
  Actions); elsewhere, post it yourself. `evidence verify --anchor "<count> <hash>"` checks that
  the anchored record is still in the chain.
- Approving `release` exports a read-only copy to `docs/playbook/<slug>/evidence.jsonl`. Agents
  are always denied that path too. `evidence export` redoes the copy if it failed. `evidence summary` prints the Markdown that the release skill
  adds to the pull request body.
- A feature created before the ledger existed starts with a `snapshot` record of its state.
- Review findings, merges into the base branch and deploys are recorded by the runner (L3-8 to
  L3-11).
### Policy (playbook-policy.yaml)

A committed `playbook-policy.yaml` at the repository root says which gates a policy may approve
at each risk tier, instead of a person. **With no file, every gate is approved by a person and
nothing auto-merges.** An invalid file counts as no file until it is fixed.

```yaml
- tier: L0
  policy: [spec, plan, tasks, review]   # gates a policy may approve at L0
  human: [intent, release]              # optional; any gate not under policy is a person's
  autoMerge: true                       # the runner may merge the PR (see The PR loop)
  fixTasks: true                        # the runner may add the PR's proposed fix tasks
- tier: L1
  policy: [spec, plan]
- path: "migrations/**"                 # path rule: a diff touching it is at least L3
  tier: L3
- safeServers: [docs, github]           # MCP servers that cannot deploy
```

- A tier that is not listed leaves every gate to a person. A gate may not be under both
  `policy` and `human`; unknown gates, tiers and keys are errors.
- Path rules feed the risk floor. They can only raise it.
- A diff that touches a control path never auto-merges, whatever `autoMerge` says.
- `release` is never approved by policy while any MCP server that may deploy is configured: every
  server in `.mcp.json` (of any worktree) or `~/.claude.json` counts unless it is listed under
  `safeServers`, and a name containing `deploy` always counts. An unreadable config file counts
  too. Plugin-provided servers are not seen.
- `autoMerge` and `fixTasks` apply at `L0` and `L1` only. At `L2` and above they are ignored, and
  `policy check` warns when either is set there.
- The file is always denied to agents, and changing it makes the diff `L2` or higher, so a
  person edits and reviews it.
- `node <plugin>/bin/playbook.js policy check` validates the file and prints what each tier
  allows. It exits non-zero when the file is invalid.

**Policy approvals** are made by the runner, never by an agent:

1. The runner saves each reviewer's own report with
   `playbook.js record-verdict <gate> --file <report>`, adding `--sha <commit>` for `review` and
   `release`: the commit the reviewer saw, which must still be the tip of the feature branch.
   - The format is read from the report's first line: `Verdict:` for the doc-reviewer, and
     `Reviewer report:` or `Security report:` for code review. Anything else is refused.
   - The verdict goes to `.playbook/reviews/`, tied to the hash of the document awaiting approval.
     For `review` and `release` it is also tied to the commit at the tip of the feature branch.
   - A verdict that an agent writes under `docs/playbook/` is never read.
2. `playbook.js approve-by-policy <gate>` approves only when all of these hold:
   - the gate is awaiting approval;
   - the policy **on the remote default branch**, read where the feature's recorded start commit
     meets `origin/HEAD` (or `origin/main` or `origin/master`), allows the gate at the feature's
     tier, and so does the policy at the current tip of that branch (a policy tightened
     after the feature started applies at once). A policy committed only locally, on the feature branch or before `feature new`,
     never grants anything. With no remote default branch, every gate is a person's.
     `approve-by-policy` fetches that branch first (hooks off, as the PR loop does), so the
     remote-tracking ref is fresh, and refuses when the fetch fails;
   - every verdict the gate needs is clean, for this exact document and, for code gates, the
     current branch tip:
     - `review` needs both the code reviewer's and the security reviewer's verdicts;
     - every other gate needs the doc-reviewer's;
     - clean means no Critical, Important or Needs user finding, and, for code review, no
       uncovered requirement;
   - no "risk rose" flag is waiting for a person.

The approval records `by: policy:playbook-policy.yaml@<start commit>`. H1 denies both commands
through Bash and PowerShell. A production release still needs the `release` gate approved by a
person (H7).

**Bootstrap proposals.** The `tasks` step drafts project files into `docs/playbook/<slug>/bootstrap/`:
`CLAUDE.md`, `REVIEW.md`, `.gitattributes`, `.gitignore` entries and, only if you ask for them,
evals and CI workflows. It merges with files that already exist and never overwrites them. You
approve them together with `tasks.md`. Task `T0` applies them in the first wave.

**Branch and worktrees.**

- The documents are committed on your current branch.
- When the build starts, the playbook creates the feature branch (`playbook/<slug>` by default, see
  [Git conventions](#git-conventions)) from that branch. The base branch is stored in
  `git config branch.<feature branch>.playbookBase`.
- Each builder works in `.claude/worktrees/agent-*`.
- Finished tasks are merged one at a time with `playbook.js task merge` (by default a `--no-ff`
  merge commit `merge(<slug>): <id> <title>`).
  Files listed as `shared` use git's union merge driver. A project `.gitattributes` that marks
  them `binary` or `-merge` overrides this.
- A merge that adds test failures beyond the baseline is reset.
- Your main branch is never changed.

### Git conventions

The playbook follows your team's git conventions through nine config keys
(see [Configuration](#configuration)). The defaults reproduce the built-in workflow.

- **Branch name.** `branchPrefix` (default `playbook/`) gives `<prefix><slug>`. `branchTemplate`,
  when set, wins: placeholders `{prefix}`, `{slug}` (required) and `{key}`, for example
  `feature/{key}-{slug}`. `{key}` is the tracker issue the work starts from, given as
  `--key PROJ-123` (or `--key 42`) to `init` or `feature new`. Without `--key` it is empty, and an empty `{key}` takes
  the `-` or `_` after it along (`feature/{key}-{slug}` gives `feature/<slug>`). The name is fixed
  when the feature is created (`init`, `feature new`) and stored in the state, so changing the
  config later does not rename an existing feature's branch. `status` prints it.
- **Commit messages.** `commitStyle` is `conventional` (default: `feat(<slug>): <id> <title>`,
  `fix(...)` for `kind: bugfix`) or `plain` (`<id> <title>`). `commitTemplate`, when set, wins:
  placeholders `{type}` (`feat` or `fix`), `{slug}`, `{id}` (required) and `{title}`.
  `playbook.js task message <id>` prints the message; builders commit with it, and `task check`
  fails a task whose commits carry another subject.
- **Integrating tasks.** `mergeStrategy` decides how `task merge` brings a task branch into the
  feature branch: `merge` (default, a `--no-ff` merge commit), `squash` (one commit with the task's
  commit message) or `rebase` (the task's commits replayed on top, linear history). The scope
  check runs before and the suite check after, whatever the strategy. On a conflict the feature
  branch is put back where it was and the task fails.
- **Keeping up with the base.** `playbook.js sync [--base <ref>]` brings the feature branch up to
  date with its stored base: a merge (`merge` and `squash`) or a rebase (`rebase`), then the suite
  check against the baseline. On a conflict, or new failures, it puts the branch back at its
  previous commit with a clean tree and exits 1; nothing is lost and nothing is half-merged.
  Resolve it by hand. Update the local base branch first (`git pull` on it) or pass
  `--base origin/main`. `run-tasks` offers `sync` when it finds that the base moved.
  With `rebase`, `sync` rewrites the feature branch's commits: a feature branch you already
  pushed then needs a force-push (`git push --force-with-lease`), so prefer `merge` for shared
  branches. `sync` refuses to run in a headless stage, like `task merge`: git runs the
  repository's hooks, which the agent could have written.
- **Resume.** `playbook.js task merged <id> --branch <b>` says whether a task branch is already in
  the feature branch (merge: the branch tip is an ancestor; squash and rebase: commits with the
  task's message and the task's owned files match the branch). `run-tasks` uses it after an
  interrupted run so a task is never merged twice.
- **New branch only.** `init` and `feature new` refuse a feature branch name that is the branch you
  are on or an existing branch (for example an empty `branchPrefix` with the slug `main`).
- **Hooks and signing.** Nothing in the playbook skips your git hooks.
  Builders never pass `--no-verify`, and never turn off signing.
  A failing hook or signature fails the task or the command, with its output.
  The commits and tags the CLI makes (`task merge`, `sync`, `release`) are signed exactly as git
  signs your own: set `commit.gpgsign true` (and `tag.gpgsign true` for tags) and git signs them.
  A signing failure is reported with git's error and nothing is retried unsigned; the branch is put
  back where it was. A test fails the build if `lib/`, `bin/` or `hooks/` ever contains
  `--no-verify`, `commit -n`, `--no-gpg-sign` or `gpgsign=false`, which the playbook never uses.
  **How builders sign:** a builder commits in its worktree with plain `git commit`, so it uses the
  repository's signing config (worktrees share it). Set it once in the repository or globally:
  `git config commit.gpgsign true` and `git config user.signingkey <key>` (GPG), or
  `git config gpg.format ssh` with `user.signingkey ~/.ssh/id_ed25519.pub` (SSH). The key must sign
  without a prompt the agent cannot answer: a running `gpg-agent` with the passphrase cached, or an
  SSH agent holding the key. Otherwise every builder commit fails with git's signing error.
- **Remotes and forks.** `remote` (default `origin`) is the repository the playbook reads the
  default branch from (`<remote>/HEAD`, for policy approvals) and opens pull requests against.
  `pushRemote` (default: `remote`) is where the release skill pushes the feature branch. For a fork,
  set `remote upstream` and `pushRemote origin`: the branch goes to your fork and the PR is opened
  with `gh pr create --repo <upstream owner/repo> --head <fork owner>:<branch>`.
  `config get remote` and `config get pushRemote` print the values in effect, defaults included.
  `pr checks` and `pr comments` ask `gh` about gh's default repository, not `remote`: in a fork
  checkout run `gh repo set-default <upstream owner/repo>` once, or they look for the PR in your fork.
- **Release tag and CHANGELOG.** Off by default. With `config set changelog true`,
  `playbook.js release [--version <x.y.z>]` prepends an entry to `CHANGELOG.md` (created with a
  `# Changelog` heading when missing) and commits it as `docs(<slug>): changelog for v<version>`.
  The entry holds the date, the feature title, the `Summary` and `Changes` sections of
  `release-notes.md` and the feature's first-parent commits since its base (the task merge commits,
  or the task commits with `squash` and `rebase`), without the playbook's `docs(<slug>):` commits.
  With `config set releaseTag true` it then creates the annotated tag `v<version>` on the feature
  branch tip. The version is `--version`, else the `version` in the project's `package.json`.
  It runs only after the `release` gate is approved, on the feature branch with a clean tree;
  the release skill runs it just before the push. A second run with the same version changes
  nothing. Tags are never pushed: run `git push <remote> v<version>` when you want to share one.
  With `squash` pull request merges the tagged commit does not end up on the base branch; tag
  after the merge instead if that matters to you.
- **Worktree cleanup.** `playbook.js worktrees prune [--dry-run] [--force]` removes the worktrees
  of tasks that are `done` or `failed`, then git's stale worktree entries (`git worktree prune`).
  Run it with `--dry-run` first: that only reports what it would remove and what it skips.
  Never removed, even with `--force`, and listed as skipped: a worktree with uncommitted changes or
  untracked files, and one whose HEAD (a detached HEAD, or its branch) has commits that no other
  branch holds (after a `squash` or `rebase` merge that includes a task branch: delete the branch
  with `git branch -D` once you are sure, or remove the worktree by hand). The main checkout
  and task paths that are not worktrees of this repository are never touched.
  A worktree with **ignored files** (a `.env`, build output, `node_modules/`) is skipped too, with
  the files listed, because removing the worktree deletes them. `--force` removes such a worktree
  and its ignored files; that is all `--force` does. The playbook's own `.playbook/` folder in a
  worktree does not count as ignored content. The task branches are kept.
- **Large repositories.** Builder worktrees are ordinary `git worktree` checkouts of the same
  repository, so they share its object store and its clone settings:
  - **Partial clone** (`git clone --filter=blob:none`) works as it is: each worktree fetches the
    blobs it checks out on demand from the promisor remote, once, into the shared object store.
    The remote must stay reachable while builders run.
  - **Sparse checkout** is per worktree. A new worktree starts with the full tree unless you turn
    sparse checkout on in it (`git sparse-checkout set <dirs>` inside the worktree), and the
    playbook does not do that for you. A task's `owns`, `shared` and test files, and everything
    the suite needs, must be inside the sparse cone, or the builder cannot write them and the
    suite check runs on missing files. If you use sparse checkout, keep it in the main checkout
    and check the result of `suite check`; the playbook has not been tested with sparse builders.
  - Many parallel builders multiply the checked-out files, not the objects; lower `concurrency`
    if disk space is the limit, and run `worktrees prune` after a build.

**Release.**

- Nothing is pushed until the `release` gate is approved.
- After you approve the gate, run `/mint-playbook:release` again. If `git remote get-url <pushRemote>`
  and `gh auth status` both succeed, it asks you once, then runs `playbook.js release` when
  `changelog` or `releaseTag` is on, pushes `playbook/<slug>` to `pushRemote` (default `origin`)
  and opens a PR with `gh` against the base branch (`branch.<feature branch>.playbookBase`) on
  `remote`.
- Otherwise the work stays on the local branch, ready for you to push.

## Commands

All commands are namespaced `/mint-playbook:<name>`. You can also type `/<name>` when no other
plugin uses that name.

| Command | What it does |
|---|---|
| `/mint-playbook:playbook ["idea" \| slug]` | Start a feature from an idea, switch to a feature, or resume. This is a skill. There is deliberately no `commands/playbook.md`, because a command with the same name would hide the skill. |
| `/mint-playbook:intent`, `:spec`, `:plan`, `:tasks` | Write or revise one document directly. |
| `/mint-playbook:bootstrap` | Draft CLAUDE.md, REVIEW.md and related bootstrap proposals. |
| `/mint-playbook:build [slug]` | Run the approved tasks in parallel worktree waves. |
| `/mint-playbook:verify [all]` | Run the verifier on the last merged wave, or on the whole branch. |
| `/mint-playbook:review [slug]` | Review the branch, write `review-report.md` and request the `review` gate. |
| `/mint-playbook:release [slug]` | Write release notes, request the `release` gate, then push and open the PR. |
| `/mint-playbook:maintain [finding \| incident]` | Turn a band finding into a `maintenance` item in the work queue, or an incident to fix now into a new feature that stops at `intent`. |
| `/mint-playbook:status [slug]` | Show where the feature stands and what comes next. |
| `/mint-playbook:statusline` | Offer to add the playbook status line to `~/.claude/settings.json`. It shows the setting and asks before writing. |
| `/mint-playbook:approve <gate>` | **Human only.** Approve a gate. |
| `/mint-playbook:reject <gate> "<reason>"` | **Human only.** Reject a gate with a reason. |
| `/mint-playbook:reopen <gate>` | **Human only.** Unlock an approved gate. Later gates become stale. |

Gates are `intent`, `spec`, `plan`, `tasks`, `review` and `release`.

The three human-only commands have `disable-model-invocation: true`. They run the CLI through
`!` preprocessing, which happens when the command expands, not as a tool call. Hook H1 also
blocks the agent from running `playbook.js approve|reject|reopen` through Bash.

### State CLI

`bin/playbook.js` is the only writer of `.playbook/`. Skills call it, and you can call it too:

```
node <plugin>/bin/playbook.js status | next --json | waves | tasks validate | config get | risk [check] | policy check | evidence verify | sync | release | worktrees prune
```

`node <plugin>/bin/playbook.js` with no arguments prints the full usage.

## Skills

| Skill | Role |
|---|---|
| `playbook` | Orchestrator. Works out the next action, runs that step, stops at every gate. |
| `capture-intent` | Questions and the intent-analyst draft give `intent.md`. |
| `write-spec` | Discovery or stack choice; the spec-architect draft gives `spec.md`. |
| `write-bug` | Bug lane only: reproduces the bug, then writes `bug.md` in place of intent, spec and plan. See [Bug fast lane](#bug-fast-lane). |
| `plan-mode` | The planner draft, then interrogation ("what could break, riskiest step, options not chosen"), gives `plan.md`. |
| `split-tasks` | The task-splitter draft, checked with `tasks validate` until it is clean, gives `tasks.md` plus bootstrap proposals. |
| `claude-md` | Bootstrap proposals; records the `setup`, `test`, `lint` and `format` commands. |
| `run-tasks` | Parallel wave orchestrator: builders, serial merges against the baseline, verifier, retries. |
| `feedback-loop` | The builder's discipline: one target command, a failing test first for bug fixes, proof pasted before "done". |
| `clean-code` | Clean Code and SOLID with judgment. Builders write and tidy their task's code with it (inside `owns`, proof after each step); the reviewer runs a clean-code and SOLID pass on the feature diff. Adapted from the clean-code skill. |
| `pr-review` | Review gate: diff and suite output go to reviewer and security-reviewer. |
| `release-gate` | Release notes, the `release` gate, push and PR. Also covers the deploy hook templates. |
| `close-the-loop` | Control bands (`bands.yaml` and a detector) file `maintenance` items in the work queue (a 3-sigma finding waits for a person); an incident to fix now starts a new intent. |
| `evals` | Headless evals for CLAUDE.md and `.claude` changes, run in temporary worktrees. |
| `policy-skills` | Write a policy skill (security, brand, UX, compliance). Helps decide whether a rule belongs in a skill or in CLAUDE.md. |

## Agents

| Agent | Tools | Role |
|---|---|---|
| `intent-analyst` | Read, Write, Edit | Drafts `intent.md` from the question-and-answer transcript. |
| `spec-architect` | Read, Write, Edit, Glob, Grep, WebSearch | Discovery and `spec.md`, including areas of concern with owners. |
| `planner` | Read, Glob, Grep, Write, Edit | Drafts `plan.md`. |
| `task-splitter` | Read, Write, Edit | Drafts `tasks.md`. The main session runs the validator. |
| `builder` | Read, Write, Edit, Bash, Glob, Grep | Implements exactly one task in its own worktree and reports the commit and the proof output. |
| `verifier` | Bash, Read, Glob, Grep | Checks a merged wave. It never fixes anything, and any change it leaves is discarded. |
| `reviewer` | Read, Grep, Glob | Finds bugs and checks compliance with the spec and plan. Read-only. |
| `security-reviewer` | Read, Grep, Glob | Security pass on the diff. Read-only. |
| `incident-analyst` | Read, Grep, Glob | Diagnoses a band finding or an incident. Read-only. |
| `doc-reviewer` | Read, Grep, Glob | Reviews each intent, spec and plan draft before its gate; reports findings with fixes. Read-only. |

Questions to you are always asked in the main session, because subagents cannot talk to the user.

## Hooks

| ID | Event / matcher | Behaviour |
|---|---|---|
| H0 | SessionStart | Adds the active feature, stage, pending or stale gates and the next step to the session. |
| H1 | PreToolUse `Bash\|PowerShell` | Denies commands that run `node ... playbook.js approve`, `approve-by-policy`, `record-verdict`, `reject`, `reopen` or `resume`, and `config set` of `maxRunUsd`, `maxStageUsd` or `protected`. Mentions of the words (a commit message, a grep pattern) pass. |
| H2 | PreToolUse `Edit\|Write\|MultiEdit\|NotebookEdit` (shared entry, see below) | **Gate and ownership guard.** It always denies `.playbook/state.json`, `config.json` and `approvals/**`, `release/approved-changes.json` (the release manager edits it outside Claude), `playbook-policy.yaml` (a person edits it outside Claude), the configured `protected` paths, and approved (hash-locked) documents. Before the `tasks` gate it allows only `docs/playbook/**`. After it, a builder worktree may write only its task's `owns` and `shared` files, and the main session may write only `docs/playbook/**`. A builder is a subagent (its hook payload carries `agent_id`) working in a linked worktree; your own session in a linked worktree counts as the main session. These gate rules apply only while the active feature is in flight (see below). |
| H3 | PreToolUse, shared entry with H2 | Test lock. For a bug-fix task, once the failing test is committed, it denies edits to that test: "fix the code, not the test". With `tdd` set to `strict`, it also denies edits to the task's other files until `proof --red` records a red run of its named tests. |
| H4 | PreToolUse, shared entry with H2 | Secret guard. It denies content that looks like a key or token, and gives a best-effort deny when reading `.env*` or `secrets/**`. |
| H5 | PostToolUse `Edit\|Write\|MultiEdit` | Runs the configured `lint` on the changed file only (not on files outside the worktree or under `docs/playbook/`). If lint fails, Claude gets the output and fixes it. It also records the last edit time for H8. |
| H7 | PreToolUse `mcp__.*deploy.*__release` | Release gate. Dev is allowed. Test and staging require a [current threat check](skills/release-gate/threat-check.md) before asking you. Prod is denied unless the `review` and `release` gates are approved, the last `release` approval was made by a person (not a policy), and `release/approved-changes.json` lists a ticket that matches the version. With `tracker.changeStatuses` set, the ticket must also be a JIRA issue in one of those statuses (fails closed). |
| H8 | SubagentStop | A builder cannot stop until a passing proof run (`playbook.js proof`) is recorded after its last edit. |
| H9 | PreToolUse `Bash\|PowerShell` | **Shell write guard.** It applies H2's always-deny set, H3's test lock and H2's gate and ownership rules to the files a shell command writes. It covers redirects (`>`, `>>`, `&>`, `>&`), `tee`, `cp`, `mv`, `rm`, `touch`, `truncate`, `sed -i`, `perl -i`, `dd of=`, `find -delete`, the PowerShell `Set-Content`, `Add-Content`, `Out-File`, `New-Item`, `Remove-Item`, `Copy-Item`, `Move-Item` and `Rename-Item` cmdlets and their aliases, and `[IO.File]::Write*`/`Append*`. Text in quotes, PowerShell here-strings, comments and heredoc bodies is not a command, so commit messages pass. Git Bash paths (`/d/repo/...`) are read as Windows paths. Paths outside the repository and under `.git/` pass, and creating a directory is not checked. It is **best effort**: a path in a variable or a substitution is not resolved (only a command that names `.playbook` is then denied), and writes made through `xargs`, `eval`, interpreters (`node -e`, `python -c`) or `git` itself are not seen. The sandbox is the boundary. |
| H10 | PreToolUse `*` | **Headless stop.** Does nothing interactively. In a headless run it applies the kill switch and fail-closed rules to every tool, including those no other hook matches (see Headless runs). |

H2, H3 and H4 share one PreToolUse entry in `hooks/hooks.json`. Its matcher is
`Edit|Write|MultiEdit|NotebookEdit|Read`, and it runs one script, `hooks/pre-write.js`. In the design, H6 recorded proofs from
Bash output. Instead, the builder runs `playbook.js proof`, which runs the proof command and
records the result.

### After a feature is done

The gate and ownership rules of H2 apply only while the active feature is **in flight**: some
gate is not approved, or some task is not done. When every gate is approved and every task is
done, the main session can edit the project normally again. To leave a feature without finishing
it, run `node <plugin>/bin/playbook.js feature use --none`: with no active feature there are no
gate rules. `feature use <slug>` or `feature new <slug>` turns them back on. In every case the
always-deny set (`.playbook/`, `release/approved-changes.json`, `playbook-policy.yaml`, exported `evidence.jsonl`, `protected` paths, approved
documents), the secret guard (H4) and the test lock (H3) stay on.

### The headless runner

`node <plugin>/bin/playbook.js run [--once|--loop] [--max-cost <usd>] [--settings <file>] [--no-publish]` runs
the playbook with no person in the session. It never waits for input:

- **Preflight.** It refuses to start unless `preflight` passes: the sandbox, the deny rules and
  the cost caps.
- **One step at a time.** It takes the first feature in flight that is not parked, and runs its
  next step as one fresh `claude -p` session.
  - Each session's `--max-budget-usd` is `maxStageUsd`, or what is left of `maxRunUsd` if that is
    less.
  - When the run cap is used up, the run stops.
  - `--max-cost` can lower the run cap for one run, never raise it.
- **Gates.** At a gate awaiting approval, it calls `approve-by-policy`. If the policy does not
  allow the gate, the feature is parked.
- **Parking.** A feature is also parked when a stage:
  - ends with `QUESTION: <text>`;
  - hits a hook that would ask a person;
  - fails;
  - changes nothing in the playbook state.

  Parking records the reason in the state and in `docs/playbook/<slug>/questions.md`, and
  `status` shows it.
- **Resuming.** A person answers with `approve`, `reject` or `reopen` on the gate, or with
  `playbook.js resume [--feature <slug>] <answer>`. The answer goes into `questions.md`, and the
  next stage is told to read it. Agents are denied `resume`. For a feature parked in the PR loop,
  `resume --done <why>` ends it instead (see [The PR loop](#the-pr-loop)).
- **Without flags,** it runs one step; `--once` says so explicitly. With `--loop`, it keeps going
  until every feature is done or parked, the cost cap is reached, or `.playbook/STOP` is set.

**The state relay.** Inside a stage, the sandbox denies `.playbook/`, so `playbook.js` cannot
write state itself.

- It drops each command in `.playbook-relay/` (git-ignored) and waits for an answer.
- The runner, outside the sandbox, executes the command and answers.
- The skills work unchanged.
- The runner refuses these commands from a stage:
  - `approve`, `approve-by-policy`, `reject`, `reopen`, `record-verdict`, `resume`, `run`,
    `preflight`, `tracker`, `queue`, `deps`, `pr` and `publish`;
  - every `config` change;
  - `sync` and `task merge`, because git runs hooks the agent can write, outside the sandbox;
  - any command whose cwd is outside the repository.

  A refused command parks the feature with the refusal as the reason. `suite` and `proof` run
  inside `srt` (see "Tests and proofs in a headless stage" under Headless runs).
- **A hung stage** is killed after an hour, and the feature parks.

**The work queue.** When no feature is in flight, the runner takes the next item from the queue:

- **Where items come from.** With `tracker github`, the queue is the open issues labelled
  `agent-ready`, oldest first. With `tracker jira`, it is the issues of a JQL search (see JIRA
  under Issue trackers). With no tracker, it is `docs/playbook/queue.md`, where each
  `## <key>: <title>` heading is an item and the text under it is the item's description.
- **Claiming.** Two runners never take the same item.
  - On GitHub, the runner adds itself as assignee, adds the `in-progress` label and posts a claim
    comment. It then reads the issue again; the first claim still standing wins. A loser, or a
    runner whose claim fails, posts `<!-- playbook-release:<runner> -->` at once, which withdraws
    its own claim only, and drops the label and assignee only when no claim is left standing. So
    does a runner whose own marker does not count (a bot token that gh reports as a user), so the
    item is not left stuck. A plain `<!-- playbook-release -->` frees every claim. The comments
    are read with `gh api --paginate --slurp`, which needs gh 2.48 or later.
  - On JIRA, the same with a visible `[playbook-claim:<runner>]` comment (JIRA shows HTML
    comments as text) and the `in-progress` label; the winner moves the issue to `inProgress`.
    A loser, or a runner whose claim fails, posts `[playbook-release:<runner>]` at once, which
    withdraws its own claim only. It drops the label only when no claim is left standing, so the
    winner keeps it. A plain `[playbook-release]` (a question, or a person) frees every claim.
  - Locally, a claim is a file created in `.playbook/queue/`, which only one runner can create.
  - **Whose markers count.** On GitHub, a claim or release marker counts only when its author is
    the runner's own gh login (`gh api user`, or the GraphQL viewer for an app or Actions token)
    with the same account type, so a person whose login equals an app's slug (`my-app` against
    `my-app[bot]`) is not the runner; the owner, a member or a collaborator, or the `github-actions` bot: the same rule as the preset
    marker. On JIRA, it counts only from the runner's own account (`GET /myself`) or an account in
    `tracker.trustedFilers`. Anyone else's marker is ignored, so a stranger cannot block an item
    with a fake claim or free a claim with a fake release. Runners signed in as different people
    must each pass that rule (on JIRA: list their accounts in `tracker.trustedFilers`), or they
    cannot see each other's claims and two could take one item.
- **Epic.** A feature started from a tracker issue maps that issue as its epic in
  `.playbook/tracker.json`, so `tracker sync` puts the requirements and tasks under it and creates
  no second epic.
- **Finished items.** When the PR loop sees the feature's PR merged, or a person ends it with
  `resume --done`, the next run releases the item's claim. On GitHub it removes `in-progress`
  and closes the issue if the PR's `Closes #n` has not; on JIRA it posts `[playbook-release]`,
  drops `in-progress` and moves the issue to `done`. A release that fails is tried again by the
  next run, and one that already happened changes nothing. With `--no-publish` the release goes
  into the plan and `publish` makes it; every run plans it again until a read of the tracker shows
  the item released (no `in-progress`, and the issue closed or Done), so a failed `publish` is retried.
  The retry stops, with a note in the feature's `questions.md`, when a planned release has left
  no claim but the issue open (a person reopened it, or the JIRA workflow has no transition to
  Done; the runner leaves it as it is), or after `queue.finishRetries` plans (default 5;
  `config set queue.finishRetries <n>`), when a person releases and closes the item.
- **A failure after the feature is created** (writing `request.md`, the state, or `risk propose`)
  parks the feature and puts the item to a person, which releases the claim; `queue start` parks
  it and withdraws its claim.
- **Triage.** One `claude -p` session reads the item and answers with its kind (`feature`,
  `bugfix` or `maintenance`) and risk tier. The runner starts feature `issue-<n>` (or `q-<key>`)
  with that kind and proposed tier, and writes the item to `docs/playbook/<slug>/request.md`.
  A `bugfix` item starts in the bug fast lane (below).
  The proposal can only raise the tier: the floor from the diff still applies.
- **Unclear items.** If triage asks a question, or gives no kind and tier, the item is not
  started. On GitHub, the question is posted as a comment, `needs-human` replaces `in-progress`,
  and a person removes `needs-human` to put the item back. Locally, `queue` shows the question,
  and a person deletes the item's file in `.playbook/queue/` to put it back.
- **`playbook.js queue`** lists the ready items and, locally, the claimed and parked ones.
- **Preset kind and tier.** An item may say what it is (L3-13). In `queue.md`, put `kind:`,
  `tier:` and `human:` lines right under the heading. Lines that start with these words directly
  under a heading are always read as the preset, not as the description. On GitHub, put a marker
  in the issue body: `<!-- playbook-item kind:maintenance tier:L1 human -->`. The runner honours a
  marker only when the issue's author is the owner, a member or a collaborator, or the
  `github-actions[bot]` of the bands workflow. Anyone else's marker is ignored, and triage runs.
  On JIRA, the preset is the issue property `playbook-item` (`{"kind":"maintenance","tier":"L1"}`),
  which `queue add` sets; see JIRA under Issue trackers for whose presets count.
  - Presets fail closed. If several lines or markers are given, `human` from any of them stays set,
    and the highest tier wins. Two different kinds, an unknown value, or a marker that does not
    close park the item.
  - A preset kind is used as it is. A preset tier is a minimum: triage may raise it, never lower
    it. With both preset, there is no triage stage.
  - `human` means only a person may start the item, for example a 3-sigma production finding.
    The runner parks it with `needs-human` and never starts it. To let the runner take it, remove
    the flag and put the item back.
  - A preset value the runner does not understand parks the item, so a mistyped `human` is never
    dropped.
- **Filing items: `playbook.js queue add --title <t> --kind <kind> [--tier L0-L3] [--human]
  [--body-file <f>]`.** With no tracker it appends `## Q<n>: <title>` and the preset lines to
  `queue.md`; with `tracker github` it opens an issue labelled `agent-ready` with the marker; with
  `tracker jira` it opens a Bug (`tracker.queueType` to change the type) labelled `agent-ready`,
  with the finding as its description and the preset as its `playbook-item` property. An open
  item with the same title is not filed twice: the command prints `already queued` and its key. It
  is for a person or a CI job. The relay refuses it from a stage, and the approval guard denies
  `queue add` and `deps --queue` to an agent's shell. An agent shows the user the command to type
  with `!` instead.
- **Maintenance items** are filed by `close-the-loop` band findings (see Maintain) and by the
  dependency check below. The policy treats them like any other item: there is no special path. A
  patch bump filed at `L0` can go from the queue to a reviewed PR with no person involved when
  `playbook-policy.yaml` puts every gate of `L0` under `policy`. The floor from the diff still
  applies, so a bump that touches a path rule or a control path rises. `package.json` and the
  lockfiles are not control paths. Add a path rule if your project wants them at a higher tier. The merge with no person
  needs `autoMerge` at the tier (see The PR loop).
- **Dependency check: `playbook.js deps [--queue]`** (opt-in; it never runs by itself). In a
  project with `package.json`, it reads `npm outdated --json` and `npm audit --json`. Without
  `--queue` it lists what it found; with `--queue` it files one `maintenance` item per finding:

  | Finding | Minimum tier |
  |---|---|
  | patch update (`1.2.3` to `1.2.4`) | `L0` |
  | minor update, or a patch below `1.0` | `L1` |
  | major update, or a minor below `1.0` | `L2` |
  | `npm audit` high | `L2` |
  | `npm audit` critical | `L3` |

  A prerelease, a version npm does not give as `x.y.z`, or a `latest` below `current` is `L2`.
  Lower audit severities are not filed. If `npm outdated` fails, the command fails. If `npm audit`
  fails, it says that vulnerabilities were not checked and exits 1. Run it from a person's shell
  or a scheduled job.
- **Limits.** Only `tracker github`, `tracker jira` and the local file have a queue.
  Locally, an item stays in `queue.md` until a person removes it, so `queue add` will not file the
  same title again until then. On JIRA, a runner that
  cannot post its withdrawal leaves its marker standing; a person frees the item by commenting
  `[playbook-release]` and removing `in-progress`.

### Bug fast lane

A bug does not need an intent, a spec and a plan. Create its feature in the bug lane with
`init <slug> --title <t> --bug` or `feature new <slug> --title <t> --bug`:

- **Gates.** `bug → tasks → review → release`. The first document is `docs/playbook/<slug>/bug.md`
  (Symptom, Reproduction, Root cause, Fix, Risk), written by the `write-bug` skill. A policy may
  name `bug` in its gate lists like any other gate, so it can approve it at L0–L1 once a clean
  doc review is recorded. Release stays as the policy and the deploy servers say.
- **Red, then green.** Every task except `T0` is a bug fix, whatever `tdd` says: it must name its
  test files in `tests`, its locked tests are guarded by H3, and it needs a `proof --red` run
  before a green run of the same tests. Without that, `task check` fails and `task set <id> done`
  is refused. Both runs go into the evidence ledger, so every bug PR from this lane carries a
  red-then-green proof.
- **Cannot reproduce.** A headless stage that cannot reproduce the bug as a failing test ends with
  `QUESTION: Could not reproduce: <what was tried>`, and the runner parks the feature with it.
- **Limits.** A person picks the lane with `--bug`; the queue picks it for items triaged as
  `bugfix`. `task set done` reads the last 10 proof runs kept in the state, so a red run older
  than that has to be repeated. A feature cannot switch lanes.

### Headless runs

A runner (L3-8) starts an unattended `claude -p` run with these environment variables, which
hooks inherit from Claude Code and the agent cannot clear:

- `PLAYBOOK_HEADLESS=1`;
- `PLAYBOOK_HEADLESS_ROOT=<main repository root>`.

Only the environment makes a run headless, so a person's own session in the same repository is
never affected. The runner's record in `.playbook/headless.json` is shown by `status` and changes
nothing else. In a headless run every PreToolUse hook follows these rules:

- **Fail closed.** These deny the action, where an interactive session would allow it:
  - a hook error;
  - unreadable hook input;
  - an unreadable playbook state or `config.json`;
  - a headless run without `PLAYBOOK_HEADLESS_ROOT`; the hook's cwd is never used to find the
    repository.

  An approval command (H1) is denied whatever the state.
- **Park, don't ask.** A hook result of `ask` (for example H7 for a staging release) becomes a
  denial. The item is recorded in `.playbook/parked.jsonl` (session, cwd, tool and input) for the
  runner to park.
- **Kill switch.** While `.playbook/STOP` exists, every tool call of a headless run is denied,
  whatever the tool and whatever the cwd. A catch-all hook (H10) covers tools that no other hook
  matches.
  - `node <plugin>/bin/playbook.js stop [reason]` sets it, and anyone may.
  - Only a person removes it, because agents are denied `.playbook/`.

`status` shows the runner, a STOP and the number of parked items. Claude Code's own permission
prompts are the runner's to configure (L3-7).

### Enforcement strength

The hooks guard an **honest agent**. They stop Claude from approving its own gates, writing code
before the plan is approved, editing outside its task, changing a locked test, writing secrets,
or releasing to prod without approval. If a hook fails internally, it allows the action and logs
to stderr, so a broken hook never blocks your work. Three are exceptions and deny instead: the
approval guard (H1, only when the command matches), the state-file protection in H2, and the
release gate (H7), which also denies when `.playbook/state.json` is unreadable, because a
production release should fail closed.

The hooks are **not a security boundary**. A user, or an agent with an unrestricted shell, can
still change files through Bash in ways H9 does not recognise, or edit `.playbook/` by hand. For hard enforcement, use both of
these:

- **Managed settings**, deployed by an administrator through MDM or the admin console. Start from
  [`skills/claude-md/templates/managed-settings.example.json`](skills/claude-md/templates/managed-settings.example.json).
  It contains permission denies, a sandbox, `allowManagedHooksOnly` and
  `disableBypassPermissionsMode`. **Warning:** `allowManagedHooksOnly: true` disables every user,
  project and plugin hook, including this plugin's H0 to H8, so the gates are no longer
  enforced. The example sets it to `false`; set it to `true` only if you also deploy the plugin's
  hooks as managed hooks.
- **The headless profile**, for unattended runs. The hooks are best effort against Bash, so a
  headless run depends on the sandbox instead. `node <plugin>/bin/playbook.js preflight` refuses a
  run (exit 1) unless all of these hold:
  - the effective settings turn the sandbox on with no way out, and `excludedCommands` is empty;
  - `denyWrite` covers `.playbook/`, the policy file, `release/approved-changes.json`, the
    evidence exports, the project's `.claude/settings.json` and `.claude/settings.local.json`,
    the work queue `docs/playbook/queue.md`, and every `protected` glob;
  - `maxRunUsd` and `maxStageUsd` are set.

  **Where the settings come from.**
  - It reads these settings, highest precedence first: managed, the runner's `--settings <file>`,
    project local, project, and user (under `CLAUDE_CONFIG_DIR` when it is set).
  - It combines `denyWrite` across all of them.
  - Relative paths count only in the project's own files. In managed or user settings, use
    absolute paths.
  - It records what it found in `.playbook/preflight.json`.

  Put this in the project's `.claude/settings.json`:

  ```json
  "sandbox": {
    "enabled": true,
    "allowUnsandboxedCommands": false,
    "failIfUnavailable": true,
    "filesystem": {
      "denyWrite": [".playbook/**", "playbook-policy.yaml", "release/approved-changes.json",
                    "docs/playbook/*/evidence.jsonl", ".claude/settings.json",
                    ".claude/settings.local.json", "docs/playbook/queue.md"]
    }
  }
  ```

  **Tests and proofs in a headless stage.** The runner runs `suite baseline|check` and `proof`
  for the stage and records the result itself, so the agent cannot forge it. The test or proof
  command runs inside Claude Code's sandbox runtime, `srt`
  (`npm install -g @anthropic-ai/sandbox-runtime`, Apache-2.0; on Linux it needs `bubblewrap`,
  `socat` and `ripgrep`). There the command:
  - may write only the worktree and the temp directory;
  - cannot write `.playbook/`, the policy file, `release/approved-changes.json`,
    `docs/playbook/`, the project's Claude settings or a `protected` path, in the main checkout
    or the worktree;
  - has no network, so a suite that needs the network fails there;
  - gets the runner's environment without its credentials: `ANTHROPIC_API_KEY`, `GH_TOKEN`,
    `GITHUB_TOKEN` and every variable ending in `TOKEN`, `KEY`, `SECRET`, `PASSWORD` or
    `CREDENTIALS` are removed. A suite that needs one of them fails there.

  Without `srt`, a stage that runs the suite or a proof fails and parks.

  **Limits.**
  - The sandbox covers Bash only. Edit, Write and MCP tools stay with the hooks and permission
    rules.
  - Under bubblewrap, a `protected` glob with no literal leading folder (such as `**/*.pem`) is
    not applied to tests and proofs. srt applies it on macOS only.
  - Inside the sandbox, the agent's own `playbook.js` calls cannot write `.playbook/` either, so
    the runner (L3-8) makes those calls outside Claude.
  - **Not read by `preflight`:**
    - managed `managed-settings.d/` drop-ins;
    - server-managed or registry policy;
    - settings given on the command line in any way other than `--settings`.
  - Whether the Linux sandbox enforces a glob entry such as `docs/playbook/*/evidence.jsonl` is
    not verified. A directory entry is the safe choice where it fits.
  - Claude Code runs commands unsandboxed on native Windows, so headless runs need WSL2, Linux or
    macOS.
- **Branch protection and code-owner review** on the pull request, so nothing reaches the main
  branch without a human review.

## Delivery metrics

`node <plugin>/bin/playbook.js metrics [--since <date>] [--json]` reports whether delegated work is
real. It reads the evidence ledgers, the state, the parks in `docs/playbook/<slug>/questions.md`
and GitHub's merged pull requests (`gh pr list`). It prints a Markdown table, or JSON with
`--json` for a maturity assessment:

- **Deflected:** merged items with no human code edit and no human approval beyond what the
  policy requires. A human code edit is a commit with no `claude` author.
- **Lead time,** from claim to PR and to merge.
- **Human touches per item:** human approvals, rejects, reopens and human commits, against the
  baseline.
- **Parked rate** and the park reasons.
- **Cost per item.**
- **Escapes:** gates reopened after the release approval.
- **Merges that skipped the release gate,** and merged PRs that no playbook feature tracks.

A figure that is not recorded shows as "not recorded", never as zero. Without `gh`, the
PR-based figures are not recorded. Cost per item is not recorded yet, because the runner does
not keep stage costs.

**The baseline.** Record it before switching Level 3 on, with
`metrics baseline [--since <date>]`.

- It writes `docs/playbook/metrics-baseline.json` from the merged PRs: lead time from opening to
  merge, and human touches (human commits plus reviews) per PR.
- Commit the file, so later reports compare against it.

## Issue trackers

Skills never talk to a tracker. The CLI calls one small adapter, and other trackers plug in
behind it: GitHub (#4), JIRA (#5), GitLab (#60), Azure DevOps Boards (#62), Linear (#64) and more (#6).

- **Choosing a tracker.** `config set tracker <name>` picks the adapter. The default is `none`, where every call
  is a no-op, so a project without a tracker behaves exactly as before. The adapters are `none`,
  `github`, `jira`, `gitlab`, `azure` and `linear`; `config set` refuses names that do not exist yet. Adapter options are keys such as
  `config set tracker.repo owner/name` or `tracker.project KEY`.
- **GitHub** (`config set tracker github`, optional `tracker.repo owner/name`; otherwise the
  checkout's own repository). It works through the `gh` CLI and its login (`gh auth login`):
  - the feature becomes a parent issue labelled `playbook`, with `intent.md` as its body;
  - each requirement and each task becomes an issue labelled `playbook` plus `req` or `task`.
    Its body says `Part of #<parent>`, and it is added to the parent as a sub-issue;
  - gate requests, approvals, rejections, reopens and the release are commented on the parent
    issue, and a task that is done gets a comment and is closed;
  - a task's issue shows its progress as a label, so the issue list shows what is being built:

    | Label | When |
    |---|---|
    | `in progress` | the task is dispatched or started |
    | `in review` | `task check` passed and the task is not merged yet |
    | `blocked` | the task failed or is blocked; a comment says why |
    | none | nobody is working on it, or it is done |

    `task set <id> blocked <reason...>` gives the reason for the comment. Without one, it names the
    tasks it waits for. Comments are as public as the repository. Rename the labels with
    `tracker.inProgress`, `tracker.inReview` and `tracker.blocked`. A task that goes back from
    done is reopened.
  - **Issues you already have.** `tracker adopt <n>` takes issue `<n>` as the feature's parent issue
    and maps each of its sub-issues whose title starts with a task id (`T1 ...` or `T1: ...`) to that
    task, so `tracker sync` does not create them again. Run it before the first `tracker sync`, with
    `--dry-run` to look first. It changes nothing on GitHub. Two issues that fit one task are skipped.
    `tracker sync` creates no issue for a task that is already done.
  - `config set tracker.requirements false` creates issues for the feature and its tasks only.
    This works for every tracker.

  If `gh` is missing or logged out, every call fails with a clear message and goes to
  `tracker pending`. The playbook carries on.
- **JIRA** (`config set tracker jira` and `config set tracker.project PROJ`). It uses the JIRA
  REST API v2. Credentials come only from the environment, never from config:
  - **Cloud:** `JIRA_BASE_URL=https://<site>.atlassian.net`, `JIRA_EMAIL` and `JIRA_API_TOKEN`
    (an API token from id.atlassian.com, sent as basic auth);
  - **Data Center:** `JIRA_BASE_URL=https://jira.example.com` (with any context path) and
    `JIRA_PAT` (a personal access token, sent as a bearer token). Set `tracker.epicLink` to the
    Epic Link field (for example `customfield_10008`) so Stories join their Epic, and
    `tracker.epicName` to the Epic Name field if your Epics require it.

  `JIRA_BASE_URL` must use https (plain http only for `localhost` or `127.0.0.1`).

  The feature becomes an Epic, each requirement a Story under it, and each task a Sub-task under
  the Story of the first requirement it covers. A task waits for the next sync while a requirement
  it covers has no Story yet. A task that covers none becomes a Story under the Epic, because JIRA
  refuses a Sub-task under an Epic. Every item is labelled `playbook`. Options:
  `tracker.epicType`, `tracker.requirementType`, `tracker.taskType` (defaults `Epic`, `Story`,
  `Sub-task`), `tracker.labels` and `tracker.components` (comma-separated), and the status names
  `tracker.inProgress` (default `In Progress`) and `tracker.done` (default `Done`).
  `tracker.acceptanceField` (for example `customfield_10050`) also puts each requirement's text,
  its acceptance criterion, in that field of its Story. The playbook has no story points, so none are sent.
  - Gate requests, approvals, rejections (with the reason), reopens and the release are commented
    on the Epic, and so is the pull request link (`tracker pr <url>`, which the `release-gate`
    skill runs after `gh pr create`).
  - **Keys in git.** Task commits carry `Refs PROJ-4` (the task's key); `pr title` puts the Epic's
    key before the feature title, and `pr body` adds a `Refs` line for the Epic and each Story, so
    JIRA's development panel links the PR. Give `--key PROJ-123` to `init` or `feature new` to
    put a key in the branch name through `branchTemplate`'s `{key}`.
  - **Change tickets at the release gate (optional).** `config set tracker.changeStatuses
    "Approved,Scheduled"` makes hook H7 also ask JIRA for the status of the production release's
    `ticket` (from `release/approved-changes.json`) and deny unless it is one of those statuses.
    It fails closed: with the option set, a production release is denied when JIRA does not answer
    or the tracker is not `jira`. Unset (the default), the ticket is matched against the file only.
  - Approving the tasks gate moves the Epic and its Sub-tasks to `inProgress`; a done task gets a
    comment and moves to `done`; the release moves the Epic and Stories to `done`. Transitions are
    found by name (the transition's or its target status's). A name the workflow does not offer
    warns and leaves the issue as it is.
  - Before each create, a JQL search finds an issue made earlier (by parent, or by summary for the
    Epic, then an exact summary match), so a lost answer never makes a duplicate. If JIRA is unreachable, calls go to
    `tracker pending` and the playbook carries on. Tokens never appear in messages.
  - **Start from an issue.** `/mint-playbook:playbook PROJ-123` shows you `! node <plugin>/bin/playbook.js
    queue start PROJ-123` to type (the approval guard denies `queue start` to an agent's shell,
    since it claims a tracker issue). It claims the issue (as a runner would), starts feature `issue-proj-123` with the
    issue's summary as its title and the key in its branch (`branchTemplate`'s `{key}`), writes
    the description and the `tracker.acceptanceField` text to `docs/playbook/issue-proj-123/request.md`
    as the idea, and records the issue as the feature's source. If the feature cannot start, the
    claim is released.
  - **The source issue is the feature's Epic**, whatever its type. When the feature starts from a
    Bug or a Task, `tracker sync` still creates the requirement Stories under it, which a
    company-managed project may refuse; the refused creates are recorded in `tracker pending`.
    Gate events (requests, approvals, the release) are also commented on that issue and
    transition it, so the person who filed it sees the feature's progress there.
  - **Work queue.** The runner's queue is the issues of `tracker.queueJql`, by default
    `project = "<tracker.project>" AND labels = "agent-ready" AND statusCategory != Done ORDER BY
    created ASC` (the first 100). Issues labelled `in-progress` or `needs-human` are skipped. An
    item's description is the issue's description plus its acceptance criteria. A question posts a
    comment and swaps `in-progress` for `needs-human`; remove `needs-human` to put the item back.
    With `run --no-publish`, claims and questions go to the publish plan like GitHub's.
  - **Trusted presets.** A preset is read only from the `playbook-item` issue property, never from
    the description, and its kind and tier count only when the issue's creator is listed in
    `tracker.trustedFilers` (comma-separated Cloud account ids or Data Center user names, for
    example the account of the CI job that runs `queue add`). Anyone who can create an issue can
    set a property on it, so unset, kind and tier are ignored and triage runs. `human` is honoured
    from anyone, since it only holds the item for a person. Properties have no author: anyone
    with edit permission on the issue can change the preset on a trusted filer's issue.
  - **Maintain loop.** `queue add` files a band finding as a Bug (`tracker.queueType`, for example
    `Incident`) labelled `agent-ready`; the feature started from it records its key as `source`.
- **GitLab** (`config set tracker gitlab` and `config set tracker.project group/project`, a path
  or a numeric id; a path with `..` or a leading `-` is refused). It uses the GitLab REST API v4:
  - **With glab:** install the GitLab CLI and run `glab auth login` (for a self-managed instance,
    `glab auth login --hostname gitlab.example.com`). When `glab` is on the PATH and logged in, every
    call goes through `glab api` and its login.
  - **With a token:** otherwise set `GITLAB_TOKEN` (a personal, project or group access token with
    the `api` scope) and, for a self-managed instance, `GITLAB_HOST=gitlab.example.com` (default
    `gitlab.com`). `GITLAB_HOST` must use https (plain http only for `localhost` or `127.0.0.1`).
    Credentials come only from the environment, never from config, and never appear in messages.
    Redirects are refused, so the token goes only to `GITLAB_HOST`; point it at the final address.

  The feature becomes an issue labelled `playbook::feature`, with `intent.md` as its description.
  Each requirement and task becomes an issue labelled `playbook::requirement` or `playbook::task`
  whose description says `Part of #<feature>`, and it is linked to the feature as a related issue.
  If GitLab refuses the link, the feature's description gets a `- [ ] #<iid>` line instead.
  `tracker.labels` (comma-separated) adds labels to every item. GitLab creates missing labels.
  - Gate requests, approvals, rejections, reopens, the release and a pull request's link are
    commented on the feature.
  - Approving the tasks gate adds the label `doing` (`tracker.doing` to rename it) to the feature
    and its tasks; a done task gets a comment and is closed; the release closes the feature.
    Any other event warns and changes nothing.
  - Before each requirement or task is created, a search finds one made earlier (exact title, its
    kind's label and `Part of #<feature>`), so a lost answer never makes a duplicate.

  Not supported yet: GitLab Epics (a Premium feature) for the feature and merge requests through
  `glab` (#6). The CI templates are in [GitLab CI](#gitlab-ci).
- **Azure DevOps Boards** (`config set tracker azure`, `config set tracker.org
  https://dev.azure.com/<org>` and `config set tracker.project "<project name>"`). It uses the
  Azure DevOps REST API 7.1:
  - **Credentials:** a personal access token in `AZURE_DEVOPS_PAT`, or `AZURE_DEVOPS_EXT_PAT` (the
    variable the `az` CLI reads), sent as basic auth with an empty user. Give it the scope
    **Work Items (Read & write)** and nothing more, for the one organization. It comes only from the
    environment, never from config, and never appears in messages.
  - **Organization:** `tracker.org` must be `https://dev.azure.com/<org>` or
    `https://<org>.visualstudio.com`. For Azure DevOps Server, also set `tracker.server` to its host
    (for example `tfs.example.com`) and `tracker.org` to the collection URL
    (`https://tfs.example.com/tfs/DefaultCollection`); any other host is refused, so a mistyped
    URL never receives the token. https only (plain http only for `localhost` or `127.0.0.1` named
    in `tracker.server`). Redirects are refused; point `tracker.org` at the final address.
  - **Project:** the project name (letters, digits, spaces, `_ . -`, up to 64 characters).

  The feature becomes an Epic with `intent.md` as its description, each requirement a User Story
  under it, and each task a Task under the User Story of the first requirement it covers (under the
  Epic if it covers none). The parent is set as a `System.LinkTypes.Hierarchy-Reverse` relation in
  the same create. Every item is tagged `playbook`. Options: `tracker.epicType`,
  `tracker.requirementType`, `tracker.taskType` (defaults `Epic`, `User Story`, `Task`, the Agile
  process; Scrum would use `Product Backlog Item`) and the state names `tracker.newState`,
  `tracker.activeState`, `tracker.resolvedState`, `tracker.closedState` (defaults `New`, `Active`,
  `Resolved`, `Closed`).
  - Gate requests, approvals, rejections, reopens, the release and a pull request's link are added
    to the Epic's discussion.
  - Approving the tasks gate moves the Epic and its Tasks to `activeState`; a done task gets a
    comment and moves to `closedState`; the release moves the Epic to `closedState`. A state the
    process refuses warns and leaves the item as it is. Any other event warns and changes nothing.
  - Before each User Story or Task is created, a WIQL query finds one made earlier (exact title, its
    type, the `playbook` tag and the same parent), so a lost answer never makes a duplicate.

  Not supported yet: pull requests through `az repos`, `azure-pipelines.yml` templates (#6), the
  `az boards` CLI as a transport, and Microsoft Entra tokens instead of a PAT.
- **Linear** (`config set tracker linear` and `config set tracker.team ENG`, the team's key in
  uppercase letters and digits). It uses the Linear GraphQL API at `https://api.linear.app/graphql`:
  - **Credentials:** a personal API key (Linear: Settings > Account > Security & access) in
    `LINEAR_API_KEY`, sent as the `Authorization` header without `Bearer`. An OAuth access token
    (`lin_oauth_…`) in the same variable is sent as a Bearer token. Give the key read and write
    access, limited to the team where Linear lets you. It comes only from the environment, never
    from config, and never appears in messages.
  - **Host:** always `api.linear.app`, https only, with no override. Redirects are refused.
  - Every value is sent as a GraphQL variable, never written into the query text.

  The feature becomes an issue labelled `playbook-feature`, with `intent.md` as its description.
  Each requirement and task becomes a sub-issue of it labelled `playbook-requirement` or
  `playbook-task`. The feature is an issue, not a Linear Project, because a project has no labels or
  workflow states and takes project updates instead of comments. A label is taken from the
  workspace or the team, or created in the team. Options: `tracker.featureLabel`,
  `tracker.requirementLabel`, `tracker.taskLabel`, and the workflow state names `tracker.doing`
  and `tracker.done` (defaults `In Progress`, `Done`), looked up by name in the team.
  - Keys are issue identifiers (`ENG-123`), so `pr title` and `pr body` carry them and Linear's
    GitHub integration links the pull request.
  - Gate requests, approvals, rejections, reopens, the release and a pull request's link are
    commented on the feature.
  - Approving the tasks gate moves the feature and its tasks to `doing`; a done task gets a
    comment and moves to `done`; the release moves the feature to `done`. A state name the team's
    workflow lacks warns and leaves the issue as it is. Any other event warns and changes nothing.
  - Before each requirement or task is created, a search finds one made earlier (exact title, its
    kind's label and the same parent), so a lost answer never makes a duplicate.

  Not supported yet: the Linear MCP server as a transport, Linear Projects, cycles and estimates,
  and the OAuth sign-in flow itself (bring your own token).
- **Interface.** Every adapter call returns `{ key, url }`. The calls are `createEpic`,
  `createItem`, `link`, `transition`, `comment` and `find`. An optional `onEvent(name, data)`
  decides what a playbook event means to that tracker.
- **`tracker sync [--dry-run] [--feature <slug>]`.** It creates what is missing for a feature:
  - an epic, from the title and `intent.md`;
  - an item for each `- **R<n>**` requirement in `spec.md`;
  - an item for each task, linked to the epic.

  The keys are kept in `.playbook/tracker.json`, so running it again never creates a duplicate.
  `--dry-run` prints the plan and sends nothing.
- **Events.** `request`, `approve`, `reject` and `reopen` on a gate, `task-done` (a task merged
  into the feature branch), `release` and `pr` (`tracker pr <url>`) are sent to `onEvent` after the state is saved. Each
  event carries the feature's tracker keys.
- **Failure policy.** A tracker failure never blocks the playbook. The command warns, records a
  pending entry in `.playbook/tracker.json` (`tracker pending` lists them), and continues. The
  next `tracker sync` creates only what is still missing.
- **Credentials** come only from the environment or the adapter's own login (`gh auth`, an
  Atlassian MCP). They are never written to the repository or to `.playbook/`.

### GitHub pull requests

After the release gate, the `release-gate` skill opens the pull request and follows it up with
these commands. They use the `gh` CLI and its login.

- **`pr body`** prints `release-notes.md`, then a `Closes #n` line for each requirement issue
  in `.playbook/tracker.json` and for the queue issue the feature came from. Merging the PR closes
  them. Task issues are closed as each task is done. With JIRA it prints a `Refs <KEY>` line for
  the Epic and each Story instead. **`pr title`** prints the PR title (the Epic's JIRA key, then
  the feature title).
- **Task commits** carry a `Refs #n` body line when the task has an issue (`task message` prints
  it; squash merges add it too). The subject is unchanged.
- **`pr checks [--wait <min>]`** reads the PR's checks and polls until none is pending, for at
  most the given minutes (capped at 120). Each failing or cancelled check is proposed as a fix task
  `F<n>`, and the command exits 1, also when other checks are still running: the release is not
  finished while CI fails. Exit 2 means checks are still running at the deadline and none has
  failed yet; exit 0 means CI passed or reported no checks.
- **`pr comments`** reads the PR's unresolved review threads (GraphQL `reviewThreads`). Only
  comments whose author is the repository's OWNER or a COLLABORATOR count. An organisation MEMBER
  does not, since a member may have no write access to the repository. Every other
  comment is printed as `untrusted, skipped` and never used, since it is untrusted input. Resolved
  threads are skipped. Each counted thread is proposed as a fix task that owns the commented file.
- **Proposals are only printed.** A person adds them with `--add`, which needs `--proof <cmd>`
  (or `config test`), and `--owns <files>` where the proposal names none. Proposals that are
  already open fix tasks are not added again. `--json` prints the result for scripts.
- Fix tasks added after the release send `next` back to `build`; when they are done, the release
  goes on to push and CI again.
- **Without gh.** If `gh` is missing or logged out, `pr checks` and `pr comments` print a warning
  and exit 0. The feature still finishes on its local branch.
- A headless agent cannot run `pr`: the runner refuses it, since it would use the person's `gh`
  login outside the sandbox.

### The PR loop

After the release, `run` keeps each feature it worked on until its pull request is merged or the
feature is parked (L3-11). Each run reads every such PR once, in the runner process; no agent
stage takes part. A step:

1. Reads the PR (`gh pr view`). Every gh call of the PR loop and of `publish` is pinned to the
   GitHub repository of the configured `remote` (`GH_REPO`, read from the remote's https, ssh or
   scp URL, and `GH_HOST` for a host other than github.com), not to gh's own default repository,
   so the PR, its checks and the policy come from one repository. A remote URL that is none of
   those forms parks the feature, and so does a PR whose URL is in another repository. So does a
   host gh has no login for, such as an ssh alias (`git@work-github:o/r`): put the real host in
   the remote URL, or run `gh auth login --hostname <host>` for GitHub Enterprise. `pr checks`,
   `pr comments`, `metrics` and the `github` tracker (without `tracker.repo`) are pinned the same
   way; when the remote's URL cannot be read they warn and use gh's default repository. With
   `tracker.repo` unset, the `github` tracker now uses the remote's repository, so in a fork whose
   `origin` is the fork the queue and issues live on the fork; set `tracker.repo` to use another
   repository. The PR must come from this repository (not a fork) and target the
   remote default branch, the branch the policy is read from; otherwise the feature parks. Merged:
   the feature is done, but only when the merged head is the feature branch's tip, so an old PR
   from a reused branch name does not count. This also clears a park, so a PR a person merged
   ends the loop. Closed without a merge, or no PR: the feature parks. A PR a person merged
   somewhere else (another base branch, for example) leaves the feature parked; a person ends it
   with `resume --feature <slug> --done <why...>`. It works only on a feature parked in the PR
   loop, records who (git `user.name` and `user.email`) and why in the evidence ledger (a `done`
   record) and in `questions.md`, and, like `resume`, is refused through the relay and denied to
   agents by H1.
2. Parks when the PR head is not the local feature branch. The runner neither pushes nor pulls,
   so fix commits built after the release are pushed by a person (`git push`), who then resumes.
3. Reads CI (`pr checks`, no wait). Still running: it moves on and checks again next run, for up
   to `prPendingHours` (default 24) from when it first saw that head without a result; then the
   feature parks with the reason and a `playbook/policy` failure; `resume` starts the limit again
   (it clears the first-seen time of any feature parked in the PR loop). No checks reported: it waits 10
   minutes from when it first saw that head, then counts it as not green. A check with an unknown
   result is never green.
4. Reads review threads (`pr comments`, GraphQL on the PR's own host, GitHub Enterprise too).
   Only OWNER and COLLABORATOR comments count. More than
   100 threads, or 50 comments in a thread, cannot all be read, so the feature parks.
5. Recomputes the risk tier from the local diff and the PR's own file list (`gh pr diff`).
6. Failing checks and collaborators' threads become fix tasks when the policy sets `fixTasks` at
   the tier (L0 or L1 only), with no control path in the diff: the feature goes back to build.
   Otherwise the feature parks with the proposals, and a person adds them with `--add`.
   **These fix tasks change code after the review and release gates were approved, and no gate
   runs again.** Only a rise in the risk tier (or a control path) stops them. Leave `fixTasks`
   off where every change must pass review.
7. Merges only when **all** of these hold, and parks with every failed reason otherwise:
   - (a) the policy sets `autoMerge` at the tier recomputed in step 5, both where the feature
     started and at the tip of the remote default branch, read as `approve-by-policy` reads it.
     A policy only in the working tree or in a local commit grants nothing;
   - (b) the tier is `L0` or `L1` (`L2` and above never auto-merge);
   - (c) the diff touches no control path. `package.json` scripts, a `Makefile` and `.npmrc`
     are not control paths, though they decide what CI runs: add path rules for them if an
     agent must not change them unreviewed;
   - (d) `evidence verify` passes;
   - (e) the suite baseline is recorded;
   - (f) CI is green: checks reported, all passing, none pending;
   - (g) no unresolved review thread from a collaborator;
   - (h) the PR head is the commit that was checked;
   - the PR is not a draft, and its review decision is none or `APPROVED`;
   - `mergeStrategy` is valid.

   The runner first posts a `playbook/policy` commit status on the PR head (`success` only when
   all hold, `failure` otherwise), then runs `gh pr merge <n> --<mergeStrategy>
   --match-head-commit <sha>`, so nothing pushed after the check is merged. It never uses
   `--admin` or `--auto`. If the merge fails, it posts `failure` on that head with the reason.

**Branch protection is yours to set.** The runner does not configure it. On the base branch:

- make `playbook/policy` a **required status check**, so a PR the policy has not cleared cannot
  merge without a person who may bypass the check. Leave it optional if people merge `L2` work
  without bypass rights: the runner posts `failure` on every PR it does not merge;
- keep required human reviews and code-owner review where you want them. The runner never
  approves a PR and never bypasses review: while review is required and not approved, it parks.

Agents never approve PRs: no code path calls `gh pr review --approve`, and a test checks it.

### Scheduled runs in GitHub Actions

`skills/playbook/templates/workflows/playbook-runner.yml` (L3-12) runs the runner in the
background. The bootstrap offers it (`claude-md` skill, choice (d)), so it reaches
`.github/workflows/` through a reviewed task. That path is a control path, so the PR that adds
or changes the workflow is at least `L2` and never auto-merges. It works with `tracker github`.

**When it runs.** Hourly (`cron`), when an issue gets the `agent-ready` label, and by hand
(`workflow_dispatch`). A `concurrency` group keeps two runs of it from overlapping in one
repository. Each run takes one step: `run --once`.

**Two jobs, so Claude never holds a write token.**

- `runner` has `contents`, `issues`, `pull-requests`, `checks` and `statuses` set to `read`. It
  installs the sandbox (`bubblewrap`, `socat`, `ripgrep`, `srt`) and Claude Code, which loads the
  plugin with `--plugin-dir`, and runs `playbook.js run --once --no-publish`. With
  `--no-publish`, the runner makes no GitHub write:
  - queue claims and questions are not sent;
  - the PR loop posts no `playbook/policy` status and merges nothing;
  - nothing is pushed: the checkout keeps no token (`persist-credentials: false`), and the
    runner drops `GH_TOKEN` and `GITHUB_TOKEN` from each Claude stage's environment.

  It writes what it would have done to `.playbook/publish.json`: the claims and questions, each
  status with the PR head it was checked at, and each merge the policy allows, with its sha.
- `publish` (`needs: runner`) has `contents`, `pull-requests`, `issues` and `statuses` set to
  `write`, and never installs or runs Claude. It starts from a fresh checkout that keeps no token
  in `.git/config` (git gets it through `gh auth setup-git`), so no git config or hook from the
  runner job runs with the write token. It fetches the runner's branches from a git bundle in the
  job's artifact, then runs `playbook.js publish --state <archive>`. publish reads the archive
  itself (no `tar`): only plain files and directories under `.playbook/` and `docs/playbook/`
  pass, and a link, an absolute path, a `..` part or any other path refuses the whole archive
  before anything is written. Then it:
  - makes the queue claims, asks the questions and releases finished items, through the tracker.
    A claim another runner won in between is reported, and the job fails. The claim's author is
    the write token's login (`github-actions[bot]`, or the owner of `PLAYBOOK_PUBLISH_TOKEN`),
    which is the login publish compares markers against, so the runner job needs none;
  - for each released feature the runner worked on, pushes its branch (never forced, hooks off),
    opens its PR when there is none (title and `pr body`), and posts the evidence anchor
    (`evidence head`, checked to be `<count> sha256:<hash>`) as a PR comment when it pushed
    something or opened the PR. A PR that is merged or closed is left alone, so a deleted branch
    is not pushed again. It refuses, and parks the feature, when the branch's diff against the
    remote default branch touches a control path (a workflow pushed with the write token could
    take it) or adds text matching H4's secret patterns. Such a branch is pushed by a person; an
    open PR for it gets a `playbook/policy` failure with the reason, and the runner's next PR
    loop step parks the feature with the same check instead of waiting for the push. A branch
    name that is the base, only digits or not a plain ref name is refused too;
  - posts questions with `<!--`, `-->` and `@` mentions removed;
  - posts the planned `failure` statuses, which can only block. A planned `success` is never
    posted from the plan;
  - for each planned merge, checks that the feature branch is still at the planned sha, then runs
    the PR loop step again with fresh reads (policy, tier, evidence, CI, threads, review). It
    merges only if every condition still holds, with `--match-head-commit`, as `run` does.
    Otherwise nothing is merged and the job fails.

  `publish` is refused through the relay, like `run`.

So the Claude process in the workflow cannot post the anchor or the status, push, or merge by
itself: its job has only a read token, and the job with the write token has no Claude.

**State between runs.** The runner's checkout, with `.playbook/`, the feature and task branches,
worktrees and git config, is packed into the Actions cache at the end of each `runner` job and
restored at the start of the next. The cache is the simplest store that keeps everything a
feature in flight needs. A state branch would put the playbook state in git history, and
rebuilding from the tracker would lose work in progress. The limits:

- **Cache eviction can lose unfinished work.** Inactivity or storage pressure can evict state. A
  lost cache starts from a fresh checkout and an empty state. Pushed branches and PRs survive, but
  a feature still in flight can be lost with its queue item still marked `in-progress`. Check the
  issue owner, active runs, branches and PRs before requeueing. Recover pushed work first and
  repeat missing approvals. A failed claim stops publication but work may already have started.
- `.playbook/STOP`, `resume` and gate decisions live in that cache, out of a person's reach. To
  answer a parked feature, run the workflow by hand with the `feature` and `answer` inputs: the
  run starts with `resume --feature <slug> <answer>`. A gate the policy does not approve parks
  for good in Actions. Run that tier on a person's machine, or widen the policy.
- On a restored checkout, the default branch is fast-forwarded to the remote's before the run.

**Setup.**

1. Commit the sandbox settings that `preflight` needs (L3-7) in `.claude/settings.json`: the
   sandbox on, `allowUnsandboxedCommands: false`, `failIfUnavailable: true` and `denyWrite`
   covering the always-deny set. `preflight` fails the run otherwise.
2. Add the secret `ANTHROPIC_API_KEY`. `GITHUB_TOKEN` is implicit.
3. Add the repository variables `PLAYBOOK_MAX_RUN_USD` and `PLAYBOOK_MAX_STAGE_USD`. They set
   `maxRunUsd` and `maxStageUsd` at the start of every run. Unset, the run fails. Each stage's
   `--max-budget-usd` and the run's stop follow from them as in a local run.
4. Recommended: add the secret `PLAYBOOK_PUBLISH_TOKEN`, a GitHub App token or fine-grained
   token with contents, pull requests, issues and commit statuses write. Pushes, PRs and merges
   made with `GITHUB_TOKEN` start no other workflow, so CI would not run on the runner's PRs and
   the PR loop would never see green checks. **Never give it the `workflows` permission**:
   publish pushes agent-written branches with it, and a workflow file pushed that way would run
   with the repository's secrets. publish refuses control paths as well, but the token is the
   boundary.
   **Same-repository PRs can expose secrets even without workflow edits.** A publish token can
   trigger existing PR workflows that run agent-written tests, build scripts or install hooks.
   Keep those jobs read-only and free of secrets. Put privileged jobs behind a GitHub environment
   with required reviewers and keep its credentials there. Review the exact commit before approval.
5. From the playbook checkout run
   `node skills/claude-md/scripts/install-runner.js <target-repository> <reviewed-full-commit-SHA>`.
   For an existing workflow, set `PLUGIN_REF` manually to that quoted SHA. The publish job runs
   that plugin code with the write token, so `master` means trusting every future commit.
6. Add any other config the project needs (`test`, `setup`, `protected`, ...) in the
   "Prepare the checkout" step, where the first run creates the state. It also sets
   `tracker github` and `tracker.assign false`: an Actions token cannot be an issue assignee,
   so claims add only the label and the comment.
7. Set branch protection as in The PR loop: make `playbook/policy` a required status check, and
   keep required human reviews where you want them.

**Stopping it.** `.playbook/STOP` is in the cache, so it is not the switch here. Instead:

- set the repository variable `PLAYBOOK_STOP` to any value. The `runner` job's `if:` skips the
  run, and `publish` with it. Delete the variable to start again;
- or disable the workflow (`gh workflow disable playbook-runner.yml`, or Actions > the workflow
  > Disable workflow);
- cancel a run in progress from the Actions page.

The template uses the Claude Code CLI, not `anthropics/claude-code-action`. The runner starts one
`claude -p` per stage itself and answers the relay while each stage runs; the action runs one
session of its own and cannot be started by the runner.

## Configuration

Set with `node <plugin>/bin/playbook.js config set <key> <value>`. The values are stored in
`.playbook/config.json`. The `claude-md` skill fills in the commands for you.

| Key | Default | Meaning |
|---|---|---|
| `concurrency` | `3` | Most builders that run at the same time in one wave. Must be an integer of 1 or more. |
| `setup` | `null` | Install command that runs in each worktree, for example `npm ci`. `null` means none. |
| `test` | `null` | Command for the whole suite. It must exit non-zero on failure. It is used for the baseline and after each merge. |
| `lint` | `null` | Per-file lint command for H5. `{file}` is replaced by the worktree-relative path in double quotes; without it, the path is added at the end. A path with shell-special characters is never put in the command (lint is skipped with a note). The absolute path is always in the `PLAYBOOK_FILE` environment variable; a command that uses `PLAYBOOK_FILE` and no `{file}` gets nothing appended. |
| `format` | `null` | Formatter that runs once at the end of a task. |
| `testReport` | `null` | Path to a JUnit, TAP or JSON report. Failing test IDs are read from it for the baseline. Without it, the failure count is used. |
| `maxRunUsd` | none | Cost cap for one headless run, in dollars. Required by `preflight`. The runner passes it as `--max-budget-usd`. |
| `maxStageUsd` | none | Cost cap for one stage of a headless run, in dollars. Required by `preflight`; it may not exceed `maxRunUsd`. |
| `protected` | `[]` | Comma-separated globs that no agent may edit, for example `migrations/**,.github/**`. |
| `tdd` | `bugfix` | `strict`, `bugfix` or `off`. See [TDD modes](#tdd-modes). |
| `coverage` | none | Optional coverage command, for example `npx c8 --reporter=text-summary npm test`. When set, `suite check` runs it the way it runs `test` (inside srt in a headless stage) and reads the total percentage. See [Coverage gate](#coverage-gate). `null` clears it. |
| `coverageMin` | `0` | Lowest total coverage, in percent (0 to 100), that `suite check` accepts. `null` clears it. |
| `branchPrefix` | `playbook/` | Prefix of new feature branches: `<prefix><slug>`. Must make a valid branch name. See [Git conventions](#git-conventions). |
| `branchTemplate` | none | Feature branch name with `{prefix}`, `{slug}` (required) and `{key}`, for example `feature/{key}-{slug}`. Wins over `branchPrefix`. `null` clears it. |
| `commitStyle` | `conventional` | `conventional` (`feat(<slug>): <id> <title>`) or `plain` (`<id> <title>`) for builder commits. |
| `commitTemplate` | none | Builder commit message with `{type}`, `{slug}`, `{id}` (required) and `{title}`. Wins over `commitStyle`. `null` clears it. |
| `mergeStrategy` | `merge` | How task branches go into the feature branch: `merge`, `squash` or `rebase`. `sync` rebases with `rebase` and merges otherwise. |
| `remote` | `origin` | The remote whose default branch policy approvals read and that pull requests target. `approve-by-policy` and the PR loop fetch that branch first, and refuse when the fetch fails. The PR loop and `publish` pin gh to its GitHub repository. `null` clears it. |
| `prPendingHours` | `24` | How long the PR loop waits on checks that stay pending on one PR head before it parks the feature. `null` clears it. |
| `queue.finishRetries` | `5` | How many runs with `--no-publish` plan the release of a finished queue item before the runner stops and leaves a note in the feature's `questions.md`. |
| `pushRemote` | `remote` | Where the release skill pushes the feature branch; set it to your fork's remote. `null` clears it. |
| `changelog` | `false` | `true`: `release` prepends a `CHANGELOG.md` entry and commits it. |
| `releaseTag` | `false` | `true`: `release` creates the annotated tag `v<version>` (never pushed). |

### TDD modes

- **`bugfix`** (the default) is the earlier behaviour: only `kind: bugfix` tasks lock a failing
  test first (`task lock-tests`, hook H3).
- **`off`** behaves the same as `bugfix` for now.
- **`strict`** makes every task go red, then green:
  - `tasks validate` requires each task, except the bootstrap task, to name its test files in a
    `tests:` list. The entries must be file paths, not globs, and must be covered by `owns`.
  - `proof --red` runs the task's proof and records a red run. A run counts as red only when it
    fails and its output names one of the test files. A run that is killed, a command that could
    not run (exit 126 or 127), or output that never names the test counts as a crash, and nothing
    is recorded.
  - Hook H3 holds the builder to tests first: until `proof --red` has recorded a red run, it
    denies writes to the task's `owns` and `shared` files other than the named tests. The tests
    may be written freely.
  - `task check` and the builder's stop hook pass only when a red run came before the last green
    run and the named test files are byte for byte the same in both runs. Weakening a test after
    the red run therefore fails the task. After green the builder may refactor; the last proof
    must still pass after the last edit.
  - `tasks coverage` exits 1 when a requirement in `spec.md` has no test (see below).
  - The mode is fixed when `task start` runs, in `.playbook/active-task.json`, which the builder
    cannot edit.

In every mode, `tasks coverage [--json]` maps each requirement (`R1`, `R2`, ... in `spec.md`) to
the tasks that cover it and the files in their `tests:` lists, and names the requirements no test
covers. A requirement covered only by the bootstrap task `T0`, which names no tests, is untested.
Only `strict` treats an untested requirement as an error. The verifier runs it after each
wave and reports the untested requirements. `progress` writes the time of each task's first red
run and last green run into `progress.md` (`-` when there is none).

### Coverage gate

Optional, in any TDD mode. Set `coverage` to a command that prints a coverage summary and
`coverageMin` to the lowest total you accept:

```bash
node <plugin>/bin/playbook.js config set coverage "npx c8 --reporter=text-summary npm test"
node <plugin>/bin/playbook.js config set coverageMin 80
```

After the suite passes its baseline check, `suite check` runs the coverage command and fails when
no total is found, the total is below `coverageMin`, or the command was killed or could not run
(exit 126 or 127). Other non-zero exits are ignored, since tests that already failed at the
baseline make many coverage tools exit non-zero. The total comes from the first output line that
is one of these rows, each starting the line after optional `#`, spaces, `|` or `-`:

- `All files | 85.5 | ...` (any case): the first cell after it. This is the istanbul, nyc, c8 and
  jest table and `node --test --experimental-test-coverage` (`# all files | 92.31 | ...`).
- `TOTAL ... 92%`: the percentage at the end of the line (coverage.py).
- `Statements : 85.5% ...`: the istanbul text summary.

The value must be 0 to 100. A label inside a test name or a file name never counts, and a number
with no `%` counts only in the `All files` cell. For other tools, wrap the command so it prints
such a row.

## Templates

Shipped under `skills/*/templates/`. The bootstrap proposes them, and each one is opt-in:

- `capture-intent`, `write-spec`, `plan-mode`, `split-tasks`: document templates.
- `claude-md`: `CLAUDE.md`, `REVIEW.md`, `.gitattributes` (`* text=auto`) and
  `managed-settings.example.json`.
- `evals`: `evals/example-eval.json`, `evals/run-evals.js`, `evals/check.js` and a workflow that
  runs on changes to CLAUDE.md, `.claude` or `evals`, and nightly.
- `pr-review`: `claude-review.yml` (claude-code-action PR review) and `policy-check.yml` (a
  required PR check).
- `release-gate`: a `.mcp.json` deploy-server example (dev, staging, prod) and
  `approved-changes.json` (for `release/approved-changes.json`, used by H7).
- `close-the-loop`: `bands.yaml`, `detect-bands.js` and a scheduled `bands.yml` workflow.
- `policy-skills`: a policy `SKILL.md` skeleton.
- `playbook`: `playbook-runner.yml`, the scheduled runner in GitHub Actions (see Scheduled runs
  in GitHub Actions).
- GitLab CI: `gitlab/` folders in `claude-md`, `evals` and `pr-review` (see GitLab CI).
- Bitbucket Pipelines: `claude-md/templates/bitbucket/bitbucket-pipelines.yml` (see Bitbucket
  Pipelines).

### GitLab CI

When the repository's remote is on GitLab, or the tracker is `gitlab`, the bootstrap asks whether
CI runs on GitLab and then offers GitLab CI files instead of the GitHub workflows. Each job is
its own file under `.gitlab/ci/`, and a root `.gitlab-ci.yml` pulls in the ones you chose with
`include: local:`. If the project already has a `.gitlab-ci.yml`, the bootstrap adds the `stages`
and `include` lines to it. Both paths are control paths, so the change is at least `L2`.

| File | Template | What it does |
|---|---|---|
| `.gitlab-ci.yml` | `claude-md/templates/gitlab/.gitlab-ci.yml` | stages `test` and `review`, MR pipelines without duplicate branch pipelines, the includes |
| `.gitlab/ci/tests.yml` | `claude-md/templates/gitlab/tests.yml` | the project's setup and test commands on MRs and the default branch |
| `.gitlab/ci/policy-check.yml` | `pr-review/templates/gitlab/policy-check.yml` | `scripts/policy/*.sh` and `.claude/skills/*/check.sh` on MRs |
| `.gitlab/ci/claude-review.yml` | `pr-review/templates/gitlab/claude-review.yml` | a Claude review of the MR diff, posted as an MR comment |
| `.gitlab/ci/evals.yml` | `evals/templates/gitlab/evals.yml` | `node evals/run-evals.js` on changes to `CLAUDE.md`, `.claude/` or `evals/`, and on a schedule |

**Setup.** Copy the files (the bootstrap does it through `T0`), then add the CI/CD variables
(Settings > CI/CD > Variables). For the nightly evals, add a pipeline schedule. To make the
tests and the policy check required, turn on "Pipelines must succeed" for merge requests.

| Variable | Used by | How to set it |
|---|---|---|
| `ANTHROPIC_API_KEY` | `claude-review`, `evals` | Masked. Not protected: MR pipelines run on unprotected branches and do not get protected variables. |
| `GITLAB_REVIEW_TOKEN` | `claude-review-post` | Masked. A project access token, Reporter role, `api` scope. Environment scope `claude-review`. |
| `CLAUDE_REVIEW_MAX_USD` | `claude-review` | Optional. The cost cap of one review in US dollars (`--max-budget-usd`), default 2. |

**Security.** The jobs follow the GitHub versions:

- Least privilege. GitLab has no `permissions:` block. No job gets a write token except the
  review's post job: the others have `CI_JOB_TOKEN`, which is read-only by default (and evals
  and the review also have `ANTHROPIC_API_KEY`). The review is split in two jobs: Claude
  runs with only the Read, Grep and Glob tools and writes `review.md`; a second job, with no
  Claude and no checkout, posts it with `GITLAB_REVIEW_TOKEN`. The token's environment scope
  keeps it out of the Claude job, and the Claude job fails if it can see the token, or if
  `review.md` contains the API key. Anyone who can push a branch can write a job that names
  the `claude-review` environment, so make it a protected environment. Protected environments
  are not available on GitLab Free: there, every Developer can get `GITLAB_REVIEW_TOKEN`.
- The post job adds a new comment to the merge request on every push; it does not edit the
  previous one.
- No merge request text in a command. No template uses the MR title, description, labels or
  source branch name. The diff reaches Claude through a file (`mr.diff`, from
  `$CI_MERGE_REQUEST_DIFF_BASE_SHA`) and the review leaves through a file.
- Forks. **Never run a parent-project pipeline for an untrusted fork's merge request.** By
  default a fork's MR pipeline runs in the fork, with the fork's variables. When a maintainer
  runs it in the parent project instead, it runs the fork's own `.gitlab-ci.yml`, and every job
  in it can read `ANTHROPIC_API_KEY`, which is unprotected by design. The rule that runs the
  review and the evals only for MRs from this project
  (`$CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID`) is defence in depth, not a boundary.
- Cost. The review has `--max-budget-usd`, `--max-turns 30` and a 30-minute job `timeout`, as
  Anthropic's [GitLab CI/CD guide](https://code.claude.com/docs/en/gitlab-ci-cd) recommends.

**Not supported.**

- The scheduled runner (`playbook-runner.yml`). Its runner and publish split relies on
  GitHub Actions jobs, permissions and artifacts, and has to be redesigned for GitLab.
- `@claude` replies in MR comments (the GitHub `respond` job). GitLab starts no pipeline for a
  comment; it needs a webhook listener, as the GitLab CI/CD guide describes.
- The `playbook/policy` commit status. The PR loop posts it, and the PR loop runs on GitHub only.
- The templates have not been run on a real GitLab instance yet.

### Bitbucket Pipelines

When the repository's remote is on `bitbucket.org`, the bootstrap asks whether CI runs on
Bitbucket Pipelines and then offers Bitbucket steps instead of the GitHub workflows. Bitbucket
reads one root file, so the template `claude-md/templates/bitbucket/bitbucket-pipelines.yml`
holds every step as a `definitions: steps:` anchor, and the pipelines refer to them. The
bootstrap keeps only the steps you chose. If the project already has a `bitbucket-pipelines.yml`,
it merges into it: the project's `image:` is kept, the steps join the existing `definitions:`,
the references are appended to every `pull-requests:` pattern, and a step whose name is already
taken is skipped and reported. `bitbucket-pipelines.yml` is a control path, so the change is at
least `L2`.

| Step | Runs on | What it does |
|---|---|---|
| `tests` | every pull request, and the default branch | the project's setup and test commands |
| `policy-check` | every pull request | `scripts/policy/*.sh` and `.claude/skills/*/check.sh` |
| `evals` | pull requests that change `CLAUDE.md`, `.claude/` or `evals/`; the `evals-nightly` custom pipeline | `node evals/run-evals.js` |
| `claude-review` | every pull request | a Claude review of the PR diff, written to `review.md` |
| `claude-review-post` | after `claude-review` | posts `review.md` as a PR comment |

**Setup.** Copy the file (the bootstrap does it through `T0`) and set the branch under
`branches:` to the default branch. Then:

1. Repository settings > Pipelines > Repository variables: add `ANTHROPIC_API_KEY`, Secured.
2. For the nightly evals, add a schedule (Pipelines > Schedules) that runs `evals-nightly`.
3. To make the tests and the policy check required, add a merge check that needs passing
   builds (Repository settings > Merge checks).

The review comment needs no token of yours: the post step uses the token Bitbucket gives it.

| Variable | Kind | Used by |
|---|---|---|
| `ANTHROPIC_API_KEY` | repository variable, Secured | `claude-review`, `evals` |
| `CLAUDE_REVIEW_MAX_USD` | repository variable, optional | `claude-review` (`--max-budget-usd`, default 2) |

**Security.** The steps follow the GitHub and GitLab versions:

- Least privilege. Bitbucket gives every step a short-lived token in `$BITBUCKET_OAUTH_TOKEN`.
  [Atlassian's announcement](https://www.atlassian.com/blog/bitbucket/more-control-over-permissions-in-bitbucket-pipelines-new-features-and-upcoming-changes)
  says a step with no `auth:` block gets `read:repository`, `write:repository`, `read:pipeline`
  and `write:pipeline` until 2027-04-30, and that a step with one gets the scopes it lists, plus
  `read:git:bitbucket` when it clones. So every template step lists its scopes in
  `auth: system: scopes:`. `tests`, `policy-check`, `claude-review` and `evals` have only
  `read:repository:bitbucket`. `claude-review-post` has only `read:pullrequest:bitbucket` and
  `write:pullrequest:bitbucket`, which is what adding a comment needs, and it clones nothing.
  A read-only scope is listed rather than an empty list, because Atlassian does not document
  what an empty list does.
- The `auth` keyword and its shape (`auth: system: scopes:`, a list of unique strings) were
  checked against Atlassian's published schema,
  [`api.bitbucket.org/schemas/pipelines-configuration`](https://api.bitbucket.org/schemas/pipelines-configuration)
  (the one SchemaStore lists); the template validates against it. The scope names come from the
  announcement above and Atlassian's step options page. Neither was tried on a live workspace.
- The review is split in two steps. `claude-review` runs Claude with only the Read, Grep and
  Glob tools, `--max-turns 30`, `--max-budget-usd` and `max-time: 30`, and writes `review.md`.
  It fails, without printing either, if `review.md` contains `ANTHROPIC_API_KEY` or the step's
  own `BITBUCKET_OAUTH_TOKEN` (an empty value is not checked, so it cannot match every file).
  `claude-review-post` runs no Claude and clones nothing. A short `node` script reads
  `review.md`, encodes it with `JSON.stringify` and posts it to the Bitbucket API with
  `$BITBUCKET_OAUTH_TOKEN`, so the review text never passes through the shell.
- Before 2027-04-30, a step that clones and has no `auth:` block can also
  [push back to the repository](https://support.atlassian.com/bitbucket-cloud/docs/push-back-to-your-repository/)
  through the git origin Bitbucket sets up. The template steps list no `write:git` scope.
- No pull request text in a command. The steps use only `$BITBUCKET_PR_ID`,
  `$BITBUCKET_PR_DESTINATION_COMMIT`, `$BITBUCKET_WORKSPACE` and `$BITBUCKET_REPO_SLUG`, never
  the PR title, description or branch name. The diff reaches Claude through `pr.diff`.
- Write access is the boundary. Anyone who can push a branch runs their own copy of
  `bitbucket-pipelines.yml` with every repository variable, and Atlassian notes that users with
  write access can retrieve secured variables. They can also give a step of their branch any
  scope in `auth:`.
- Forks. Atlassian's
  [Pipeline start conditions](https://support.atlassian.com/bitbucket-cloud/docs/pipeline-start-conditions/)
  page says "Pull requests from a forked repository don't trigger the pipeline." So a fork's pull
  request does not run these steps in this repository, and gets none of its variables. A fork
  with Pipelines turned on runs its own file in the fork, with the fork's variables. This was
  read from Atlassian's documentation, not tested on a live workspace.
- No step uses a deployment environment. Bitbucket halts a later pipeline that deploys to an
  environment already in use, so a deployment-scoped token would stall the second of two
  reviews that finish together. Each push adds a new comment; the previous one is not edited.
- Anthropic has no Bitbucket Pipelines guide. The Claude step follows its
  [GitLab CI/CD guide](https://code.claude.com/docs/en/gitlab-ci-cd), and every flag is in the
  [CLI reference](https://code.claude.com/docs/en/cli-reference).

**Not supported.**

- Bitbucket pull requests and a Bitbucket tracker adapter (#6). The PR loop and the work queue
  run on GitHub only.
- The scheduled runner (`playbook-runner.yml`).
- `@claude` replies in PR comments, and the `playbook/policy` commit status.
- The template has not been run on a real Bitbucket workspace yet.

## Status line

`/mint-playbook:statusline` shows a line like
`▶ csv-to-json-cli · build · gate:review(pending) · tasks 4/9` in the status line. Outside a
playbook project it shows nothing. Plugins cannot set the status line themselves, so the command
shows the `statusLine` setting and writes it to `~/.claude/settings.json` only after you say yes.
It never replaces an existing status line without asking.

## Windows notes

- Paths are compared case-insensitively, so `d:\proj\src\a.js` is inside `D:\proj`. They are
  normalised to forward slashes. Use forward slashes in config globs.
- When the playbook has to `git init` a folder, it also sets `git config core.longpaths true`,
  because worktree paths under `.claude/worktrees/` can get long. Set it yourself in an existing
  repository.
- If removing a worktree fails because a file is locked, it is retried once.
- `evals/run-evals.js` finds `claude.exe` itself and runs it without a shell (the npm `claude`
  shim is a `.cmd` file).
- Node 18 or later is required. CI runs the plugin's tests on `windows-latest` and
  `ubuntu-latest` with Node 18 and 20.
- Git warns about LF → CRLF until the bootstrap `.gitattributes` (`* text=auto`) is applied.

## Development

```
npm test                               # node --test, no dependencies
claude plugin validate D:/mint-playbook
```

## Known limitations

- **Cost of one long session.** Running every document step in one session makes the context
  grow. In the smoke test, each later document step cost $1.3 to $1.8. Start a new session
  between stages and run `/mint-playbook:playbook` to resume; the state carries over. The
  headless runner (`playbook.js run`) does this for you: one fresh session per stage. The build
  is the expensive stage. For a five-task CSV CLI, `/mint-playbook:build` plus the review that
  followed it cost about $8.8: 6 builders, 4 verifier runs, two rounds of review and one fix
  task. The session goes straight from build into review, so expect that cost to include the
  review.
- **Approving inside `claude -p`.** If a person types `/mint-playbook:approve <gate>` in a
  `claude -p` run, the model then tries to continue the playbook in the same run. With a low
  `--max-turns` that run can end with `error_max_turns`, after the approval is recorded. For
  unattended work, use `playbook.js run` instead. It never approves a gate inside a stage, and it
  ends each stage on its own.
- **Hook denials are labelled "hook error".** Claude Code shows a PreToolUse deny as
  `PreToolUse:Write hook error: <reason>`. This is a deliberate deny, not a crash.
- **The hooks are not a security boundary.** See [Enforcement strength](#enforcement-strength).
  H9 checks the common shell writes (`echo > src/x.js`) on a best-effort basis, but not writes
  through variables, interpreters or `git`.
- **Single repository.** The feature branch, worktrees and state all live in one git
  repository. Monorepos work, but a feature cannot span several repositories.
- **The design's H6 hook is replaced by `playbook.js proof`.** Proof runs done any other way are
  not recorded, so H8 asks the builder to run `playbook.js proof`.
