---
name: playbook
description: Drives one feature through the mint-playbook gates (intent, spec, plan, tasks, build, review, release), running the right step and stopping at every human approval gate. Use when the user wants to start a feature from a small idea, continue or resume a playbook, asks what's next, or runs /playbook.
---

# Playbook

You move one feature through the gates `intent → spec → plan → tasks → review → release`. The CLI owns the state. Ask it what to do next, do that one step, and stop at every gate.

**Bug fast lane.** When the work is fixing a bug (a defect report, a failing behaviour, an issue labelled bug), create the feature with `--bug` added to `init` or `feature new`. Its gates are `bug → tasks → review → release`: one `bug.md` (symptom, reproduction, root cause, fix, risk) replaces intent, spec and plan, and every task must record a failing test (`proof --red`) before its green proof. Wherever a later step reads `intent.md`, `spec.md` or `plan.md`, it reads `bug.md` instead.

## The CLI

This skill's base directory is shown when it loads. Run the CLI as:

```
node "<skill base dir>/../../bin/playbook.js" <args>
```

Below, `playbook.js <args>` means that command. Run it from the project root.

## Rules for the whole run

- **One question per message.** Wait for the answer before asking the next. Prefer a multiple-choice question with your recommendation marked.
- **The human approves.** Gates pass only when the user types `/mint-playbook:approve <gate>` or `/mint-playbook:reject <gate> "<reason>"`. Approving, rejecting and reopening are human-only commands; a hook blocks you from running them, so give the user the command to type.
- **Approved documents are locked.** A hook denies edits to them. To change one, the user types `/mint-playbook:reopen <gate>`; later gates then become stale and need approval again.
- **Documents first.** Until the `tasks` gate is approved, a hook allows writes only under `docs/playbook/`. Source code waits for the build. Once a feature is done (every gate approved, every task done), or after `playbook.js feature use --none`, the hook stops gating writes; the state files, protected paths, approved documents and secrets stay guarded.
- **Branch later.** The documents are committed on the current branch. The feature branch `playbook/<slug>` (or the name the `branchPrefix` / `branchTemplate` config gives it; `branch` in `playbook.js status --json`) is created when the build starts, after the `tasks` gate. Where a step below says `playbook/<slug>`, use that `branch`.

### One-time project theme approval

Immediately after the initial spec is approved, before frontend planning, screen mockups or implementation, check the project's design register for the owner's explicit approval of a UX theme. Skip this step for backend-only projects. If a frontend is introduced later, apply it at the first approved spec that includes a frontend.

- If missing, present a standalone theme preview with colours, typography, spacing, controls, focus and error states. Ask the owner to approve that theme revision and wait. Spec approval alone does not approve a theme. Headless runs must pause with a QUESTION.
- Record the owner's decision, date, preview revision and evidence link once in the project design register. Use an existing register when available. Otherwise use the initial feature's design.md under docs/playbook and link to it from future plans. Never duplicate the decision per feature or edit locked documents.
- Reuse the approved theme across screens, features, worktrees and retries without asking again. Only an explicit change to the project theme needs a replacement decision. If a screen conflicts with the theme, revise the screen or raise the conflict.
- Theme approval does not approve individual mockups. Check both records before UX implementation. If the same preview covers both, the owner must explicitly approve both scopes.

### Mandatory manual mockup approval

For every new or changed user experience, including bug fixes, copy, navigation, styling, responsive layouts, interaction states and shared components, obtain the project owner's explicit manual approval before dispatching or starting UX implementation. This applies to both clients, delegated builders, retries and unattended runs.

1. Before approval, only clarify requirements and prepare, present or revise standalone mockups for review. Show affected screens, flows and relevant states. Do not edit application code or implementation tests.
2. Ask the owner to approve the exact revision shown. Silence, a general request to build, a previous screen, plan or task approval, automated policy and passing tests never count. A prior explicit approval applies only to the same revision and scope.
3. Use the project's design register or a durable link to the owner's decision. Include the mockup path or URL, revision, approved scope, approver and date in the handoff. Never infer or self-record approval without evidence. Respect locked documents.
4. If evidence is missing, ambiguous or rejected, pause the affected work. In headless mode return a QUESTION for the owner. Obtain fresh approval after a design change or expanded scope. Fixing implementation drift back to the approved mockup stays within scope.
5. Compare the result to that revision before merge. Screenshots and test results supplement the approval.

Before any test or staging deployment follow ../release-gate/threat-check.md. This security check is mandatory regardless of the WCAG choice.

### WCAG testing at project initialization

Ask once before initializing a project, including an initial bug or tracker item. "Enable optional WCAG tests for this project? Off (default) or on?" Wait for the owner's explicit choice. Silence does not confirm the default. Pass --wcag off or --wcag on to init or the first queue start. In unattended mode pause with a QUESTION if no choice is available.

For later features read playbook.js config get wcagTests. Only on enables additional WCAG test tooling, tasks, proof commands and CI checks. When off, omit those additions. Keep accessible design, existing tests, required project checks and any mandatory compliance obligations intact. Never claim a WCAG pass from a skipped check.

## 1. Start

Run `playbook.js next --json` and branch on the result.

- **It prints JSON.** State exists. Look at what the user passed with the command (`$ARGUMENTS`):
  - Nothing: go to 2.
  - The slug of an existing feature: run `playbook.js feature use <slug>`, then go to 2.
  - A new idea, and the active feature's `action` is `done`: derive a slug and title (as below), run `playbook.js feature new <slug> --title "<title>"`, and go to 2. The loop starts at `write-intent`.
  - A new idea, and the active feature is not `done`: ask one question: continue the active feature, or start a new one for the idea? For a new one, run `playbook.js feature new <slug> --title "<title>"`. Then go to 2.
- **`not a git repository`.** Tell the user: the playbook needs git for branches and worktrees, so you will run `git init` and commit the current files as an initial commit. Ask once. On yes:
  1. `git init`
  2. On Windows: `git config core.longpaths true`
  3. `git status --short`. If it lists dependency folders, build output or secret files (`node_modules/`, `dist/`, `.env`), write a `.gitignore` for them first.
  4. `git add -A && git commit --allow-empty -m "chore: initial commit"`
  5. Run `playbook.js next --json` again.

  On no: explain the playbook cannot run without git, and stop.
- **`not initialised`.** Take the idea from `$ARGUMENTS`; if empty, ask: "What do you want to build or change? A sentence or two is enough." Derive:
  - **slug**: 2 to 4 lowercase words joined by dashes, from the idea (`a CLI that converts CSV to JSON` → `csv-to-json-cli`).
  - **title**: the idea as a short phrase (`CSV to JSON CLI`).

  Confirm the WCAG choice above. Run `playbook.js init <slug> --title "<title>" --wcag <off|on>`, then commit `.gitignore` if `git status --short` shows it changed (`git add .gitignore && git commit -m "chore: ignore playbook state"`). Tell the user the slug in one line and go to 2.
- **`no active feature`.** The user cleared it with `feature use --none`. With an idea in `$ARGUMENTS`, derive a slug and title (as above), run `playbook.js feature new <slug> --title "<title>"` and go to 2. With a slug, run `playbook.js feature use <slug>` and go to 2. With nothing, ask one question: continue one of the features (their slugs are the keys of `features` in `.playbook/state.json`), or build something new; then do as above.
- **`state unreadable`.** Show the error and stop. The user fixes or removes `.playbook/state.json`.

**A JIRA key.** When `$ARGUMENTS` is a JIRA issue key (`PROJ-123`: capitals, a dash, digits), the issue is the idea. If the active feature is not `done`, ask the continue-or-new question first. Then show the user this command to type at the prompt (a hook denies `queue start` to you, because it claims a tracker issue), with the plugin path and key filled in, the confirmed `--wcag off` or `--wcag on` for a new project only, and `--bug` added when the issue is a defect report:

```
! node "<skill base dir>/../../bin/playbook.js" queue start <KEY>
```

It works with or without state: it claims the issue, creates and activates feature `issue-<key>` (the key lowercased, other characters as dashes), and writes the issue's summary, description and acceptance criteria to `docs/playbook/issue-<key>/request.md`. Wait for the user. If it failed (not `tracker jira`, issue claimed, JIRA unreachable), stop. Otherwise go to 2; at `write-intent`, give `capture-intent` the request file as the idea.

## 2. Loop

Run `playbook.js next --json`. It prints `{feature, stage, gate, action, doc, reason?}`. Do the row for `action`, then run `next` again. Stop where the row says stop.

| `action` | Do |
|---|---|
| `write-intent` | Run the `mint-playbook:capture-intent` skill. |
| `write-bug` | Run the `mint-playbook:write-bug` skill (bug lane). It writes `bug.md` and requests the `bug` gate; then the loop goes to `split-tasks`. |
| `write-spec` | Run the `mint-playbook:write-spec` skill. |
| `write-plan` | Apply the one-time project theme approval rule first. Run the `mint-playbook:plan-mode` skill. |
| `split-tasks` | Run the `mint-playbook:split-tasks` skill. |
| `await-approval` | Show the approval pack and **stop** (section 3). |
| `rework` | Rework the gate (section 4). |
| `build` | Run the `mint-playbook:run-tasks` skill. `build` with a `reason` means the user rejected the review and fix tasks for the reason are open: repeat the reason in one line first. |
| `write-review` | Run the `mint-playbook:pr-review` skill. |
| `write-release` | Run the `mint-playbook:release-gate` skill. |
| `done` | When `playbook.js status --json` shows the `release` gate `approved` and `gh pr view playbook/<slug> --json url` finds no pull request (or gh is unavailable), run section 3 of the `mint-playbook:release-gate` skill: it checks the remote and gh login, asks one question, then pushes and opens the PR (or reports the local branch). With a PR, run its section 4 too: wait for CI and offer fix tasks for failures and review comments. Then tell the user the feature is finished, with the branch or PR link. Offer `/mint-playbook:playbook "<next idea>"` for the next one. **Stop.** |

Each document skill ends by requesting its gate, so the next `next` returns `await-approval`. A `write-*` action whose `doc` already exists means the gate was reopened or went stale: the step skill revises that document instead of starting fresh.

## 3. Await approval

Run this every time `next` returns `await-approval`, including when you already know the document.

1. Read the gate's document (`doc` from `playbook.js next --json`).
2. Send one message in exactly this shape:

```
**<gate> is ready for your review:** `<doc path>`

What it says:
- <3 to 5 bullets: what the document commits to, in plain words>

Open questions:
- <each item from the document's "Open questions" section, or "None">

Review: <from docs/playbook/<slug>/reviews/<gate>.md: "clean after <n> round(s), <k> fixed" or "<n> rounds, open: <each open finding>">

To approve, type:  /mint-playbook:approve <gate>
To reject, type:   /mint-playbook:reject <gate> "<what to change>"
```

   - The Review line applies to `intent`, `spec`, `plan` and `bug`. If that gate's review record is missing, run the review loop (`<skill base dir>/review-loop.md`) before showing the pack. Drop the line for other gates.
   - For `tasks`, add a "Bootstrap proposals" list (each file in `docs/playbook/<slug>/bootstrap/`, one line on what it adds) and the wave count from `playbook.js waves`. The approval covers both.
3. **Stop.** This message is the last of your turn, even when the next step is obvious. Recommendations or remarks go in the bullets, never in place of the two commands.

When the user answers:

- **They typed approve or reject.** The command reports the result and sends them back to the playbook. Run `playbook.js next --json` and carry on.
- **They wrote changes in chat instead.** Revise the document, run the review loop again for `intent`, `spec` or `plan` (`<skill base dir>/review-loop.md`), commit both (`git add <doc> docs/playbook/<slug>/reviews/ && git commit -m "docs(<slug>): <gate> revised"`), run `playbook.js request <gate>` again (this records the new version), and show a fresh pack.
- **They said "approved" or "looks good" in chat.** Approval is the command the user types. Reply with the two command lines again and wait.

## 4. Rework

`reason` holds the user's rejection. Repeat it back in one line, then run the step skill for `gate` with the reason:

| `gate` | Skill |
|---|---|
| `intent` | `mint-playbook:capture-intent` |
| `bug` | `mint-playbook:write-bug` |
| `spec` | `mint-playbook:write-spec` |
| `plan` | `mint-playbook:plan-mode` |
| `tasks` | `mint-playbook:split-tasks` |
| `review` | `mint-playbook:pr-review` |
| `release` | `mint-playbook:release-gate` |

A rejected `review` comes back as `build` (with the reason) while fix tasks for it are open, and as `rework` once they are done; `mint-playbook:pr-review` handles both ends. A rejected `release` comes back as `rework`; `mint-playbook:release-gate` rewrites the notes and requests the gate again.

When the reason is unclear, ask one question about it first. The step skill revises the document and requests the gate again; then continue the loop.

## Status

When the user asks where things stand, run `playbook.js status` and summarise: feature, gate states, task counts, and the next action from `playbook.js next`.
