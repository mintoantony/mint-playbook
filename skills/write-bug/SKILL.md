---
name: write-bug
description: Writes docs/playbook/<slug>/bug.md for a feature in the bug fast lane (symptom, reproduction, root cause, fix, risk), reproduces the bug first, and requests the bug gate; parks with what was tried when the bug cannot be reproduced. Use when the playbook's next action is write-bug, when the bug gate was rejected, or when a bug is assigned to the playbook.
---

# Write the bug report

In the bug fast lane, intent, spec and plan collapse into one document, `bug.md`, with one gate (`bug`). After it come the usual `tasks`, build, `review` and `release`. Every task in this lane is a bug fix: its test must fail first (`proof --red`) and pass after the fix, or the task cannot be checked or marked done.

This skill's base directory is shown when it loads. Run the CLI as `node "<skill base dir>/../../bin/playbook.js" <args>`; below, `playbook.js <args>` means that command.

## 1. Orient

1. Run `playbook.js next --json`. Note `feature` (the slug) and `doc` (`docs/playbook/<slug>/bug.md`).
   - `action` is `write-bug`, or `rework` with `gate` `bug`: continue.
   - `await-approval` for `bug`: go to step 5.
   - Any other `action`: bug.md is approved and locked. Changing it needs `/mint-playbook:reopen bug`. Stop.
2. Run `playbook.js status` for the bug title. Read the issue or report it came from, if any.
3. If `doc` exists, read it: this is a revision, and `reason` (if any) says what to change.

## 2. Reproduce

Before writing anything, make the bug happen. Read the code the report points at, run the steps or the existing tests, and find the smallest input that shows it. You may run code, but until the `tasks` gate you may write only under `docs/playbook/`, so the failing test itself is written in the build task.

**If you cannot reproduce it**, do not guess a fix. Write what you tried into bug.md's Reproduction section, commit it, and stop. In a headless run, end your reply with one line: `QUESTION: Could not reproduce: <what was tried>`. The runner parks the feature until a person answers.

## 3. Draft

Copy `<skill base dir>/templates/bug.md` to `doc` and fill every section. Reproduction names the test file the build task will add and the command that runs it. Fix is the smallest change that removes the root cause.

Run the review loop in `<skill base dir>/../playbook/review-loop.md` with `type: bug`, the template above, and no upstream documents. It writes `docs/playbook/<slug>/reviews/bug.md`.

## 4. Classify, commit and request

```
playbook.js risk propose [<L0|L1|L2|L3>] --kind bugfix
git add docs/playbook/<slug>/bug.md docs/playbook/<slug>/reviews/bug.md && git commit -m "docs(<slug>): bug draft"
playbook.js request bug
```

When the bug gate is approved, `split-tasks` writes `tasks.md`. Every task except `T0` must name its test file(s) in `tests`; the CLI enforces it in this lane.

## 5. Hand back

If the `mint-playbook:playbook` skill sent you here, return to its loop: it shows the approval pack. Otherwise run the `mint-playbook:playbook` skill now; it shows the pack and stops.
