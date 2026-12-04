'use strict';
// Runs a stage's shell command (the test suite, a task's proof) for the headless runner inside
// Claude Code's sandbox runtime, srt (@anthropic-ai/sandbox-runtime, Apache-2.0). The runner
// records the result itself, so the agent cannot forge it, and the command it runs is code the
// agent wrote, so it never runs outside a sandbox: it may write only the worktree and the temp
// directory, never the always-deny set or a protected path, and it has no network.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ALWAYS_DENY } = require('./preflight');
const { stateDir } = require('./paths');

const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

// A deny glob as a path srt applies on Linux too: its literal leading directory (`.playbook/**`
// is `.playbook`, `docs/playbook/*/evidence.jsonl` is `docs/playbook`). A glob with no literal
// part stays a pattern. shortcut: srt applies such a pattern on macOS only, not under bubblewrap.
function literal(glob) {
  const parts = glob.split('/');
  const i = parts.findIndex((p) => /[*?[\]{}]/.test(p));
  if (i === -1) return glob;
  return i === 0 ? glob : parts.slice(0, i).join('/');
}

// srt settings for a command that runs in the worktree wt of the repository root.
function settings(root, wt, protectedGlobs = []) {
  const bases = [...new Set([path.resolve(root), path.resolve(wt)])];
  // .git/hooks and .git/config name code git runs later, outside srt (srt also denies them).
  const deny = [...ALWAYS_DENY, ...protectedGlobs, '.git/hooks', '.git/config'].map(literal);
  return {
    network: { allowedDomains: [], deniedDomains: [] },
    filesystem: {
      denyRead: [],
      allowWrite: [path.resolve(wt), os.tmpdir()],
      denyWrite: [...new Set(bases.flatMap((b) => deny.map((d) => path.join(b, d))))],
    },
  };
}

// The environment of a sandboxed command: the runner's, without its credentials (the Anthropic
// key, gh tokens, and any *_TOKEN, *_KEY, *_SECRET or *_PASSWORD), since the command is agent code.
const SECRET_ENV = /^(ANTHROPIC_API_KEY|GH_TOKEN|GITHUB_TOKEN|ACTIONS_RUNTIME_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN)$|(TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/i;
const childEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !SECRET_ENV.test(k)));

// Runs cmd in cwd (a worktree). Without sandbox, as a plain shell command (a person's own
// session). With sandbox = { root, srt: [command...], protected: [globs], timeoutMs }, inside
// srt. The settings file goes in .playbook/, which the agent's sandbox cannot write, so the
// agent cannot swap it. The runner waits synchronously, so a command that never ends is killed
// at timeoutMs; otherwise it would stop the runner's stage timer, STOP and the cost cap.
function run(cmd, cwd, sandbox) {
  const opts = { cwd, encoding: 'utf8', maxBuffer: MAX_BUFFER };
  if (!sandbox) return spawnSync(cmd, { ...opts, shell: true });
  const file = path.join(stateDir(sandbox.root), `sandbox-${process.pid}-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings(sandbox.root, cwd, sandbox.protected)));
  try {
    const [bin, ...pre] = sandbox.srt;
    const timeout = sandbox.timeoutMs || DEFAULT_TIMEOUT_MS;
    const r = spawnSync(bin, [...pre, '--settings', file, '-c', cmd], { ...opts, env: childEnv(process.env), timeout, killSignal: 'SIGKILL' });
    if (r.error && r.error.code === 'ENOENT') {
      r.error = new Error(`${bin} not found; a headless stage runs tests and proofs in Claude Code's sandbox runtime: npm install -g @anthropic-ai/sandbox-runtime`);
    } else if (r.error && r.error.code === 'ETIMEDOUT') {
      r.error = new Error(`the command did not finish within ${Math.round(timeout / 1000)} s and was killed`);
    }
    return r;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

module.exports = { literal, settings, run, childEnv };
