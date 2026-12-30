# Claude and Codex in one repository

This first adapter keeps Claude Code as the coordinator. Codex can inspect an active feature and work on a distinct dispatched task after an explicit handoff. Use linked worktrees of the same Git repository on one machine. Separate clones do not share the state lock.

## Local setup on Windows

Use a trusted checkout of this branch. Keep the checkout in place while the skill is linked. In PowerShell, from the target project:

    $mint = "$HOME/source/mint-playbook-codex"
    $skill = "$HOME/.agents/skills/mint-playbook"
    if (!(Test-Path $skill)) {
        New-Item -ItemType Junction -Path $skill -Target "$mint/adapters/codex/mint-playbook"
    }
    node "$skill/inspect.js" workforce-portal
    claude --plugin-dir "$mint"

Use a fresh Codex session and request "$mint-playbook inspect workforce-portal". Use the actual feature slug for another project. Check Claude's plugin manager and the CLI path in both clients before allowing concurrent writes. Both must use this checkout's bin/playbook.js. If the marketplace copy is still active or hooks appear twice, stay read-only in Codex until the duplicate is resolved. Existing Claude sessions do not pick up the patch automatically.

## Handoff

1. The coordinator checks approvals, dependencies, issue claims and overlapping file ownership. Dispatch distinct tasks once and reserve a separate linked worktree for each. Keep the feature slug explicit.
2. Assign exactly one builder per dispatched task. Do not launch a Claude builder for a task handed to Codex. Dispatch alone does not authenticate a builder. The first successful start owns the task.
3. Codex follows the skill and the shared builder instructions. If the CLI refuses a claim, stop. Never use task set to override another builder. A worktree without commits can still be active.
4. The coordinator verifies proof and diffs before merge. Keep human decisions in the existing Claude approval flow.

The lock serializes competing task starts and prevents redispatch of active tasks. It does not enforce access control against direct state edits, explicit status resets, or an older unpatched client. Claude hooks do not run inside Codex. Keep operations requiring those hooks in Claude. This adapter does not provide unattended execution or approval parity.

## Verify

    node --test --test-name-pattern="Claude and Codex" test/tasks.test.js

Run that command from the Mint Playbook checkout. It races two real CLI processes on disposable Git worktrees and verifies that inspection from both roots agrees. It does not run either AI client.

## Deployment guard

For a trusted checkout, add the following to your Codex configuration, replacing the path with your absolute checkout path. Review and trust the hook in Codex before use. This is an example for Windows.

```toml
[[hooks.PreToolUse]]
matcher = "^mcp__.*deploy.*__release$"

[[hooks.PreToolUse.hooks]]
type = "command"
command = 'node "C:/path/to/mint-playbook/adapters/codex/release-gate.js"'
timeout = 10
```

Both clients use the [same security command and evidence](../../skills/release-gate/threat-check.md). Claude asks for confirmation after the security check. Codex blocks the call at that point for handoff because its hook cannot safely return Claude's ask decision. This hook covers matching model-initiated MCP tools only. Configure the same check in deployment pipelines.
