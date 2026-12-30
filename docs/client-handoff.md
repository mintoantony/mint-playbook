# Supervised client handoff

Use one trusted Mint checkout, Git linked worktrees and both signed-in CLI clients on PATH. Check each provider is authorized for the project and its data. Both clients use their own account, permissions and usage allowance. This is a user-launched builder session, separate from the unattended runner and its cost controls.

## Launch

1. Have the coordinator approve nothing on your behalf. Confirm the project gates, task ownership, mockup evidence where applicable and that no other builder is using this task. Use an approved build step in the active feature.
2. In a dedicated linked worktree on the assigned branch, the coordinator runs the usual task start once. If a task is already running, have the existing builder checkpoint and exit before the transfer.
3. From that worktree run one of the following in a terminal. Replace the path and slug as needed.

    node C:/path/to/mint-playbook/bin/playbook.js handoff run claude --feature portal

    node C:/path/to/mint-playbook/bin/playbook.js handoff run codex --feature portal

The launcher waits for the first CLI to exit. Only a recognized terminal usage, rate, output-token or context limit starts the other CLI, once. A successful turn, normal context compaction, authentication problem, cancellation, budget stop, missing executable, unknown error or second limit ends the run. It rechecks task identity, branch, build stage, STOP and parked state before switching. The worktree remains intact. A lock prevents two supervised launchers in the same worktree. If the launcher crashes, verify that both it and its children have exited before a human clears the stale .playbook/handoff.running lock.

## Exchange progress

From the assigned worktree, either client can send a short checkpoint and read the log.

    node <CLI> handoff send codex "T7 change in place. Next run the focused tests."
    node <CLI> handoff send claude "Tests passed. Review the diff before merge."
    node <CLI> handoff read

Use the goal, relative paths, proof and next action. Never include credentials, private transcripts, personal data or approvals. Notes are local plaintext under the worktree's ignored .playbook/handoffs folder. The last 20 notes for the current assignment are kept. Up to five addressed notes go into the next client's prompt. The prompt also points to the current worktree. The receiving client should inspect the diff and proof even if the prior client could not save a final note.

This does not attach to open desktop chats, transfer provider conversation IDs or poll their private logs. Existing sessions can exchange checkpoints explicitly. The launcher only supervises its own CLI children. A different clone or machine does not share the mailbox. If a permission or approval cannot be satisfied, stop and return to the coordinator. Use the existing review and release workflow.
