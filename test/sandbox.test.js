'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const sandbox = require('../lib/sandbox');

test('a deny glob becomes its literal leading directory', () => {
  assert.strictEqual(sandbox.literal('.playbook/**'), '.playbook');
  assert.strictEqual(sandbox.literal('docs/playbook/*/evidence.jsonl'), 'docs/playbook');
  assert.strictEqual(sandbox.literal('playbook-policy.yaml'), 'playbook-policy.yaml');
  assert.strictEqual(sandbox.literal('**/*.pem'), '**/*.pem');
});

test('the settings deny the always-deny set in the main checkout and the worktree', () => {
  const root = path.resolve('/r');
  const wt = path.resolve('/w');
  const s = sandbox.settings(root, wt, ['src/auth/**']);
  assert.deepStrictEqual(s.filesystem.allowWrite, [wt, os.tmpdir()]);
  for (const base of [root, wt]) {
    for (const p of ['.playbook', 'playbook-policy.yaml', 'release/approved-changes.json', 'docs/playbook', '.claude/settings.local.json', 'src/auth', '.git/hooks', '.git/config']) {
      assert.ok(s.filesystem.denyWrite.includes(path.join(base, p)), path.join(base, p));
    }
  }
  assert.deepStrictEqual(s.network, { allowedDomains: [], deniedDomains: [] });
});

test('a missing srt says how to install it, and leaves no settings file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-sbx-'));
  try {
    const r = sandbox.run('echo hi', root, { root, srt: ['pb-no-such-srt'], protected: [] });
    assert.match(r.error.message, /pb-no-such-srt not found.*sandbox-runtime/);
    assert.deepStrictEqual(fs.readdirSync(path.join(root, '.playbook')), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a command that never ends is killed at the timeout', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-sbx-'));
  const stub = path.join(root, 'srt-sleeps.js');
  fs.writeFileSync(stub, 'setTimeout(() => {}, 60000);');
  try {
    const t = Date.now();
    const r = sandbox.run('x', root, { root, srt: [process.execPath, stub], protected: [], timeoutMs: 500 });
    assert.match(r.error.message, /did not finish within 1 s and was killed/);
    assert.ok(Date.now() - t < 10000);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// The real sandbox, where srt runs (Linux with bubblewrap, macOS). Skipped elsewhere, except
// where CI sets PLAYBOOK_REQUIRE_SRT=1: there a broken srt fails instead of skipping.
const srtWorks = process.platform !== 'win32' && spawnSync('srt', ['-c', 'true'], { encoding: 'utf8' }).status === 0;
const skip = !srtWorks && process.env.PLAYBOOK_REQUIRE_SRT !== '1' && 'srt is not available here';
test('under srt a command cannot write the always-deny set, even paths not there yet, but can write the worktree', { skip }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-sbx-')));
  try {
    const box = { root, srt: ['srt'], protected: [] };
    for (const p of ['.playbook/state.json', '.claude/settings.local.json', 'docs/playbook/f/evidence.jsonl', 'release/approved-changes.json', 'playbook-policy.yaml', 'docs/playbook/queue.md']) {
      const dir = path.posix.dirname(p);
      sandbox.run(`${dir === '.' ? '' : `mkdir -p ${dir}; `}echo forged > ${p}`, root, box);
      assert.ok(!fs.existsSync(path.join(root, p)), `${p} was written`);
    }
    assert.strictEqual(sandbox.run('echo ok > out.txt', root, box).status, 0);
    assert.strictEqual(fs.readFileSync(path.join(root, 'out.txt'), 'utf8').trim(), 'ok');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
