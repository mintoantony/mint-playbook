# Bug: <bug title>

Author: <name>
Status: Draft
Source: <issue link or reporter, if any>

## Symptom

<What goes wrong, for whom, and how often. Expected versus actual, in the reporter's own words and numbers.>

## Reproduction

1. <step that shows the bug, with exact input and command>

Observed: <what happened when you ran the steps>

Failing test: `<path of the test file that will reproduce it>`, run with `<command>`. It fails today for this reason: <the assertion that fails>.

## Root cause

<The code that is wrong (file and function) and why. Mark a guess as a guess.>

## Fix

<The smallest change that removes the root cause. What changes, and what stays as it is.>

## Risk

- <what else uses the code that changes, and how a break would show>
- <the risk tier you propose and why; "L0" or "L1" for a contained fix>

## Open questions

- <anything still unknown; "None" if nothing is open>
