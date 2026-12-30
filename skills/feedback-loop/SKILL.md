---
name: feedback-loop
description: Gives a builder a verifiable loop for its task (one target command that exits non-zero, a failing test first for bugfix tasks, screenshot comparison rounds for UI work, and the proof output pasted before reporting done). Use when starting any playbook task in a worktree, especially a bugfix or UI task.
---

# Feedback loop

You work against a check that tells you the truth. Without it you are guessing.

This skill's base directory is shown when it loads. Run the CLI as `node "<skill base dir>/../../bin/playbook.js" <args>`; below, `playbook.js <args>` means that command. Run it from your worktree.

## 1. One target

Use a single command that exits non-zero on failure: your task's proof, or the project's test command (`playbook.js config get test`). Run that command after every change. Do not invent a second way to check. If it is slow, run a narrower scope while working and the full target before you finish.

The result must be quantifiable: a failing test, an exit code, a count. "Looks right" is not a result.

## 2. Bugfix tasks (`kind: bugfix`)

1. Write a test that reproduces the bug. Run the target and watch it fail for the right reason.
2. Commit the failing test.
3. Run `playbook.js task lock-tests <path>` for each test file. A hook now denies edits to them.
4. Fix the code until the target passes.

If a test fails, fix the code, not the test. When you believe the test itself is wrong, stop and report that to the caller instead of changing it.

## 2b. Strict TDD (`playbook.js config get tdd` prints `strict`)

Every task with a `tests:` list goes red, then green, then refactor:

1. **Red.** Write the tests named in `tests:` first. Run `playbook.js proof --red`; it must print `red recorded`. A run that passes, crashes, cannot start, or whose output does not name your test file records nothing: fix the test and run it again. Write no implementation code before this.
2. **Green.** Write the smallest code that makes the tests pass. Run `playbook.js proof` until it exits 0. Do not change the named test files after the red run: `task check` compares them byte for byte and fails the task if they differ.
3. **Refactor.** Tidy the code with the tests unchanged, re-running `playbook.js proof` after each step. The last proof must pass after your last edit.

`progress.md` shows the time of each task's first red run and its last green run.

## 3. UI tasks

Verify the one-time project theme approval after the initial frontend spec. Reuse that theme across features. Require explicit manual mockup approval from the project owner before any UX implementation, including changes to existing screens or flows. Verify the exact revision, scope and decision evidence. If missing or changed, stop and request approval.

Compare screenshots against the approved mockup revision:

1. Build the change, take a screenshot, compare it with the reference, list the differences.
2. Fix the differences and repeat. Do 2 to 3 rounds, not more.
3. After the last round, say which differences remain and why.

Screenshots supplement the target command; they do not replace it.

## 4. Before you report done

Run `playbook.js proof` and paste its full output into your report. Do not report done without it, and do not summarise the output in its place. If it fails, you are not done: fix the code and run it again.

A `playbook: ...` error from the CLI (for example no active task in this worktree): show it in your report and stop.
