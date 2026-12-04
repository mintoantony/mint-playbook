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
    for (const p of ['.playbook', 'playbook-policy.yaml', 'release/approved-changes.json', 'docs/playbook', '.claude/settings.local.json', 'src/auth']) {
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

// The real sandbox, where srt runs (Linux with bubblewrap, macOS). Skipped elsewhere.
const srtWorks = process.platform !== 'win32' && spawnSync('srt', ['-c', 'true'], { encoding: 'utf8' }).status === 0;
test('under srt a command cannot write .playbook/ but can write the worktree', { skip: !srtWorks && 'srt is not available here' }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-sbx-')));
  try {
    fs.mkdirSync(path.join(root, '.playbook'));
    const box = { root, srt: ['srt'], protected: [] };
    assert.notStrictEqual(sandbox.run('echo forged > .playbook/state.json', root, box).status, 0);
    assert.ok(!fs.existsSync(path.join(root, '.playbook', 'state.json')));
    assert.strictEqual(sandbox.run('echo ok > out.txt', root, box).status, 0);
    assert.strictEqual(fs.readFileSync(path.join(root, 'out.txt'), 'utf8').trim(), 'ok');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
