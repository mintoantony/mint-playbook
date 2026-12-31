---
name: claude-md
description: Drafts the project bootstrap proposals (CLAUDE.md, REVIEW.md, .gitattributes, .gitignore entries, and opt-in evals and CI workflows) into docs/playbook/<slug>/bootstrap/, merging with any existing files, and records the project's setup, test, lint and format commands in the playbook config. Use when split-tasks needs bootstrap proposals, when the user wants a CLAUDE.md or review rules for the project, or when the user runs /bootstrap.
---

# Claude.md bootstrap

You propose the files that make Claude reliable in this project. Proposals go under `docs/playbook/<slug>/bootstrap/`; task `T0` copies them to the project root after the `tasks` gate. Never write the real root files: a hook blocks it before the gate, and the user approves proposals with the tasks gate.

This skill's base directory is shown when it loads. Run the CLI as `node "<skill base dir>/../../bin/playbook.js" <args>`; below, `playbook.js <args>` means that command. Templates are in `<skill base dir>/templates/`.

Ask **one question per message**, and prefer multiple choice with your recommendation marked.

## 1. Orient

Run `playbook.js next --json` and note `feature` (the slug). Create `docs/playbook/<slug>/bootstrap/` if it is missing.

If it fails with a `playbook: ...` error, show the error to the user and stop; the `mint-playbook:playbook` skill handles setup problems.

## 2. Commands

Read playbook.js config get wcagTests before suggesting new checks. Include optional WCAG tooling only when on. Preserve existing test commands. Find the project's commands before asking. Look at `package.json` scripts, `Makefile`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `.github/workflows/`, and `README.md`. For each of `setup`, `test`, `lint`, `format`:

- Found one: propose it in a single message with the others you found, and ask the user to confirm or correct.
- Found none: ask for it, one command per message. The user may answer "none".

Test, lint and format must each be a single command that exits non-zero on failure. Store every confirmed command:

```
playbook.js config set setup "<command>"
playbook.js config set test "<command>"
playbook.js config set lint "<command>"
playbook.js config set format "<command>"
```

Skip a key the user answered "none" for. A `playbook: ...` error (for example an unknown key) is shown to the user; do not edit `.playbook/config.json` by hand, a hook denies it.

## 3. CLAUDE.md

1. Read `<skill base dir>/templates/CLAUDE.md`. Fill it from the repository: the commands from step 2, conventions you can see in the code and config, a short architecture map. Keep it under one page; start from what `/init` would find, then cut to day-one essentials. Leave "Things Claude gets wrong" with only its rule line when you know of no mistakes yet.
2. No root `CLAUDE.md`: write the filled template to `docs/playbook/<slug>/bootstrap/CLAUDE.md`.
3. Root `CLAUDE.md` exists: write the **merged** file. Keep all existing content exactly. Append any of the four sections (Commands, Conventions, Architecture, Things Claude gets wrong) that are missing, and add the two verification sentences from the template if absent. Show the user a diff summary (sections kept, sections appended, lines added) and the output of `git diff --no-index --stat CLAUDE.md docs/playbook/<slug>/bootstrap/CLAUDE.md`.

## 4. The other proposals

- `REVIEW.md`: copy `<skill base dir>/templates/REVIEW.md` to `bootstrap/REVIEW.md`. If a root `REVIEW.md` exists, merge it the same way as CLAUDE.md (existing content kept, missing sections appended) and show a diff summary.
- `.gitattributes`: copy the template to `bootstrap/.gitattributes`. If a root `.gitattributes` exists, write the merged file: existing lines kept, `* text=auto` added when absent.
- `.gitignore.append`: write `bootstrap/.gitignore.append` listing the lines the root `.gitignore` lacks, among `.playbook/` and `.claude/worktrees/` (the Agent worktree directory). T0 appends them.

`<skill base dir>/templates/managed-settings.example.json` is not a proposal. It is for administrators to deploy by MDM or the admin console. Mention it to the user in one line and do not copy it.

Ask the user once whether to propose each of REVIEW.md and `.gitattributes`; skip those they decline. A declined file is not written.

## 5. Evals and CI workflows (opt-in)

Ask the user ONE multiple-choice question: which of these to propose (any combination, or none)?

- (a) Evals: copy `<skill base dir>/../evals/templates/evals/*` to `bootstrap/evals/`.
- (b) PR review workflows: copy `<skill base dir>/../pr-review/templates/workflows/claude-review.yml` and `policy-check.yml` to `bootstrap/.github/workflows/`.
- (c) Evals workflow: copy `<skill base dir>/../evals/templates/workflows/evals.yml` to `bootstrap/.github/workflows/`.
- (d) Background runner (GitHub Actions, `tracker github` only): run `node "<skill base dir>/scripts/install-runner.js" bootstrap <reviewed-full-commit-SHA>` to install `<skill base dir>/../playbook/templates/workflows/playbook-runner.yml` with a pinned `PLUGIN_REF`. If the reviewed mint-playbook SHA is unknown, ask for it. Never copy the floating template or overwrite an existing workflow. It runs `playbook.js run --once` on a schedule and when an issue gets `agent-ready`. Claude runs with a read-only token; a separate job without Claude does the pushes, statuses and merges. It needs the `ANTHROPIC_API_KEY` secret, the `PLAYBOOK_MAX_RUN_USD` and `PLAYBOOK_MAX_STAGE_USD` repository variables, and the sandbox settings committed in `.claude/settings.json` (README, "Scheduled runs in GitHub Actions"). Warn the user about same-repository PR secrets and cache loss before enabling the schedule.

**GitLab.** When `git remote get-url <remote>` names a GitLab host (`gitlab.com`, or `gitlab` in the host name), or `playbook.js config get tracker` prints `gitlab`, ask once whether the CI runs on GitLab or GitHub; when the user picks GitLab, offer GitLab CI files instead of (b) and (c), and do not offer (d), which has no GitLab version. Templates are in `gitlab/` folders, and each job is its own file under `.gitlab/ci/`:

- (b) `<skill base dir>/../pr-review/templates/gitlab/claude-review.yml` and `policy-check.yml` to `bootstrap/.gitlab/ci/`.
- (c) `<skill base dir>/../evals/templates/gitlab/evals.yml` to `bootstrap/.gitlab/ci/`.
- (e) Tests: `<skill base dir>/templates/gitlab/tests.yml` to `bootstrap/.gitlab/ci/`, with its setup and test lines replaced by the commands from step 2.
- Always, with any of these: `<skill base dir>/templates/gitlab/.gitlab-ci.yml` to `bootstrap/.gitlab-ci.yml`, keeping only the `include:` lines of the files written. When a root `.gitlab-ci.yml` exists, write the merged file instead, with all existing content kept, and show the user a diff summary:
  - Stages: with no `stages:` key, GitLab's defaults apply, so write `stages: [.pre, build, test, deploy, review, .post]` (the defaults plus `review`). With a `stages:` list, add only the names it lacks (`test`, `review`).
  - Includes: with no `include:` key, add one as a list. When `include:` is a string or a single map, turn it into a list holding that entry and the new `- local:` lines. Never write a second `include:` key.
  - Keep the project's own root `workflow:` and do not add the template's.
  - A job named `tests`, `policy-check`, `claude-review`, `claude-review-post` or `evals` already in the root file or its includes: skip that template file and tell the user.

Tell the user the CI/CD variables each chosen file names in its header (`ANTHROPIC_API_KEY`, and for the review `GITLAB_REVIEW_TOKEN` scoped to the `claude-review` environment).

**Bitbucket.** When `git remote get-url <remote>` names `bitbucket.org`, ask once whether the CI runs on Bitbucket Pipelines or GitHub; when the user picks Bitbucket, offer Bitbucket Pipelines steps instead of (b) and (c), and do not offer (d), which has no Bitbucket version. Bitbucket reads one root file, so all steps are in `<skill base dir>/templates/bitbucket/bitbucket-pipelines.yml`, as `definitions: steps:` anchors (`&tests`, `&policy-check`, `&claude-review`, `&claude-review-post`, `&evals`) that the pipelines refer to:

- (b) the `policy-check`, `claude-review` and `claude-review-post` steps; (c) the `evals` step and the `evals-nightly` custom pipeline; (e) Tests: the `tests` step, with its setup and test lines replaced by the commands from step 2, and its `branches:` key set to the default branch.
- With no root `bitbucket-pipelines.yml`: write the template to `bootstrap/bitbucket-pipelines.yml`, keeping only the chosen steps and their references.
- When a root `bitbucket-pipelines.yml` exists, write the merged file instead, with all existing content kept, and show the user a diff summary:
  - `image:`: Keep the project's root `image:` and do not change it. Every template step names its own `image:`, so it does not depend on the root one.
  - `definitions:`: With an existing `definitions:`, add the new steps under its `steps:` list (create `steps:` when it has only `services:` or `caches:`). Never write a second `definitions:` key. Anchors must come before their aliases, so when the project's `definitions:` comes after `pipelines:`, move it, unchanged, above `pipelines:`.
  - `pipelines: pull-requests:`: With an existing `pull-requests:` section, append the new `- step:` references to the end of every pattern's list, `'**'` included, so the steps run whichever pattern a pull request's source branch matches. Add a `'**'` pattern when there is none. Never write a second `pull-requests:` or `pipelines:` key. Without a `pull-requests:` section, add the template's under the existing `pipelines:`.
  - `branches:` and `custom:`: When `pipelines: branches:` already has an entry for the default branch, leave it as it is and do not add the template's. Add `evals-nightly` under an existing `custom:`.
  - Name clashes: a step anchor (`tests`, `policy-check`, `claude-review`, `claude-review-post`, `evals`), a step `name:` with one of those names, or a custom pipeline named `evals-nightly` already in the file: skip that template step and its references, and tell the user. Skip `claude-review-post` whenever `claude-review` is skipped.
  - Keep each template step's `auth: system: scopes:` block as it is. Do not change the project's own steps; tell the user that a step with no `auth:` block gets Bitbucket's broad default scopes until 2027-04-30.

Tell the user the variable the template names in its header: the secured repository variable `ANTHROPIC_API_KEY`. The review comment needs no secret: the post step uses its own `$BITBUCKET_OAUTH_TOKEN`.

Skip any file whose target already exists in the project root (for example `.github/workflows/evals.yml`, `.gitlab/ci/evals.yml` or `evals/run-evals.js`; the root `bitbucket-pipelines.yml` is merged, not skipped) and tell the user which were skipped. Declined choices are not written.

## 6. Report

List the files written to `bootstrap/` and the config keys set. If any workflow was proposed, say the repository needs the `ANTHROPIC_API_KEY` secret. Tell the user the proposals take effect only when the `tasks` gate is approved, and that they are covered by that approval. Return to the caller.
