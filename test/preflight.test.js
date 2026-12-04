'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const pf = require('../lib/preflight');
const { main } = require('../bin/playbook');

const GOOD = {
  sandbox: {
    enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true,
    filesystem: { denyWrite: ['.playbook/**', './playbook-policy.yaml', 'release/approved-changes.json', 'docs/playbook/*/evidence.jsonl', '.claude/settings.json', '.claude/settings.local.json', 'docs/playbook/queue.md'] },
  },
};
const CAPS = { maxRunUsd: 20, maxStageUsd: 5 };

function setup(settings, { local = null, config = CAPS } = {}) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-pf-')));
  const home = path.join(d, 'home');
  fs.mkdirSync(path.join(d, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  if (settings) fs.writeFileSync(path.join(d, '.claude', 'settings.json'), JSON.stringify(settings));
  if (local) fs.writeFileSync(path.join(d, '.claude', 'settings.local.json'), JSON.stringify(local));
  const opts = { home, platform: 'linux', managed: path.join(d, 'managed.json'), env: {}, exists: () => false };
  return { d, config, opts, done: () => fs.rmSync(d, { recursive: true, force: true }) };
}
function checkWith(settings, extra) {
  const s = setup(settings, extra);
  try { return pf.check(s.d, s.config, s.opts); } finally { s.done(); }
}

test('a sandbox with the deny rules and caps passes', () => {
  const r = checkWith(GOOD);
  assert.deepStrictEqual(r.problems, []);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.caps, { run: 20, stage: 5 });
});

test('the runner refuses without a sandbox', () => {
  const r = checkWith(null);
  assert.strictEqual(r.ok, false);
  assert.ok(r.problems.some((p) => /sandbox\.enabled is not true/.test(p)));
  assert.ok(r.problems.some((p) => /denyWrite does not cover: \.playbook\/\*\*/.test(p)));
});

test('the escape hatches must be closed', () => {
  const open = { sandbox: { ...GOOD.sandbox, allowUnsandboxedCommands: true } };
  assert.ok(checkWith(open).problems.some((p) => /allowUnsandboxedCommands must be false/.test(p)));
  const { failIfUnavailable, ...noFail } = GOOD.sandbox;
  assert.ok(checkWith({ sandbox: noFail }).problems.some((p) => /failIfUnavailable must be true/.test(p)));
  // A higher-precedence file wins for a scalar: the local file switches the sandbox off.
  const r = checkWith(GOOD, { local: { sandbox: { enabled: false } } });
  assert.ok(r.problems.some((p) => /sandbox\.enabled is not true/.test(p)));
});

test('the runner refuses without the deny rules, including protected globs', () => {
  const partial = { sandbox: { ...GOOD.sandbox, filesystem: { denyWrite: ['.playbook/**'] } } };
  const r = checkWith(partial);
  assert.match(r.problems.join('\n'), /does not cover: playbook-policy\.yaml, release\/approved-changes\.json, docs\/playbook\/\*\/evidence\.jsonl/);
  const s = setup(GOOD, { config: { ...CAPS, protected: ['migrations/**'] } });
  try {
    assert.match(pf.check(s.d, s.config, s.opts).problems.join('\n'), /does not cover: migrations\/\*\*/);
  } finally { s.done(); }
  // denyWrite lists from several files are combined; a whole-directory entry covers what is under it.
  const split = { sandbox: { ...GOOD.sandbox, filesystem: { denyWrite: ['.playbook', 'docs/playbook', '.claude'] } } };
  const r2 = checkWith(split, { local: { sandbox: { filesystem: { denyWrite: ['playbook-policy.yaml', 'release/**'] } } } });
  assert.deepStrictEqual(r2.problems, []);
});

test('an absolute denyWrite path inside the repository counts; one outside it does not', () => {
  const s = setup(null);
  try {
    const settings = { sandbox: { ...GOOD.sandbox, filesystem: { denyWrite: [path.join(s.d, '.playbook'), path.join(os.tmpdir(), 'elsewhere'), 'playbook-policy.yaml', 'release/**', 'docs/**', '.claude/**'] } } };
    fs.writeFileSync(path.join(s.d, '.claude', 'settings.json'), JSON.stringify(settings));
    assert.deepStrictEqual(pf.check(s.d, s.config, s.opts).problems, []);
  } finally { s.done(); }
});

test('the runner refuses without a cost cap, or with a stage cap above the run cap', () => {
  assert.match(checkWith(GOOD, { config: {} }).problems.join('\n'), /no per-run cost cap[\s\S]*no per-stage cost cap/);
  assert.match(checkWith(GOOD, { config: { maxRunUsd: 5, maxStageUsd: 10 } }).problems.join('\n'), /maxStageUsd is larger/);
});

test('native Windows is refused; an invalid settings file is a problem', () => {
  const s = setup(GOOD);
  try {
    assert.ok(pf.check(s.d, s.config, { ...s.opts, platform: 'win32' }).problems.some((p) => /native Windows/.test(p)));
    fs.writeFileSync(path.join(s.d, '.claude', 'settings.local.json'), '{ nope');
    assert.ok(pf.check(s.d, s.config, s.opts).problems.some((p) => /not valid JSON/.test(p)));
  } finally { s.done(); }
});

test('playbook.js preflight records the result and exits 1 when a run may not start', () => {
  const s = setup(GOOD);
  try {
    const g = (...a) => execFileSync('git', a, { cwd: s.d, stdio: 'ignore' });
    g('init', '-q', '-b', 'main');
    const run = (...argv) => {
      let out = '';
      const code = main(['node', 'playbook', ...argv], { cwd: s.d, stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} }, preflight: s.opts });
      return { code, out };
    };
    let r = run('preflight');
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /may not start[\s\S]*maxRunUsd/);
    assert.strictEqual(run('config', 'set', 'maxRunUsd', 'abc').code, 1);
    assert.strictEqual(run('config', 'set', 'maxRunUsd', '20').code, 0);
    assert.strictEqual(run('config', 'set', 'maxStageUsd', '2.5').code, 0);
    r = run('preflight');
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /preflight: ok; sandbox on, cap \$20 a run and \$2\.5 a stage/);
    const rec = JSON.parse(fs.readFileSync(path.join(s.d, '.playbook', 'preflight.json'), 'utf8'));
    assert.strictEqual(rec.ok, true);
    assert.strictEqual(rec.sandbox.enabled, true);
  } finally { s.done(); }
});

test('H1 denies an agent changing the cost caps or protected paths', () => {
  const guards = require('../lib/guards');
  for (const c of ['node bin/playbook.js config set maxRunUsd 999', 'node "x/playbook.js" config  set "maxStageUsd" 9', 'node playbook.js config set protected ""']) {
    assert.match(guards.decideApprovalCommand(c) || '', /set only by a person/, c);
  }
  assert.strictEqual(guards.decideApprovalCommand('node bin/playbook.js config set test "npm test"'), null);
  assert.strictEqual(guards.decideApprovalCommand('node bin/playbook.js config get maxRunUsd'), null);
});

test('review fixes: near-miss entries, relative paths outside the project, excludedCommands, --settings', () => {
  // An entry naming one file under a directory does not cover the directory.
  assert.strictEqual(pf.covers('.playbook/x', '.playbook/**'), false);
  assert.strictEqual(pf.covers('docs/playbook/x', 'docs/playbook/*/evidence.jsonl'), false);
  assert.strictEqual(pf.covers('docs/playbook/*', 'docs/playbook/*/evidence.jsonl'), false);
  assert.strictEqual(pf.covers('docs/playbook', 'docs/playbook/*/evidence.jsonl'), true);
  const near = { sandbox: { ...GOOD.sandbox, filesystem: { denyWrite: ['.playbook/x', ...GOOD.sandbox.filesystem.denyWrite.slice(1)] } } };
  const has = (problems, text) => assert.ok(problems.some((p) => p.includes(text)), `${text} in ${problems.join(' | ')}`);
  has(checkWith(near).problems, 'does not cover: .playbook/**');
  // Relative entries count only in the repository's own settings files.
  const s = setup(null);
  try {
    fs.writeFileSync(path.join(s.opts.home, '.claude', 'settings.json'), JSON.stringify(GOOD));
    has(pf.check(s.d, s.config, s.opts).problems, 'does not cover: .playbook/**');
    // CLAUDE_CONFIG_DIR moves the user settings; managed settings outrank the project.
    fs.writeFileSync(path.join(s.d, '.claude', 'settings.json'), JSON.stringify(GOOD));
    assert.deepStrictEqual(pf.check(s.d, s.config, s.opts).problems, []);
    const cfgDir = path.join(s.d, 'cfg');
    fs.mkdirSync(cfgDir);
    fs.writeFileSync(path.join(cfgDir, 'settings.json'), JSON.stringify({ sandbox: { excludedCommands: ['node *'] } }));
    has(pf.check(s.d, s.config, { ...s.opts, env: { CLAUDE_CONFIG_DIR: cfgDir } }).problems, 'excludedCommands must be empty (they run outside the sandbox): node *');
    fs.writeFileSync(s.opts.managed, JSON.stringify({ sandbox: { enabled: false } }));
    has(pf.check(s.d, s.config, s.opts).problems, 'sandbox.enabled is not true');
    fs.rmSync(s.opts.managed);
    // The runner's --settings file outranks the project and must exist.
    fs.writeFileSync(path.join(s.d, 'run.json'), JSON.stringify({ sandbox: { allowUnsandboxedCommands: true } }));
    has(pf.check(s.d, s.config, { ...s.opts, settings: 'run.json' }).problems, 'allowUnsandboxedCommands must be false');
    has(pf.check(s.d, s.config, { ...s.opts, settings: 'gone.json' }).problems, 'gone.json cannot be read');
  } finally { s.done(); }
});

test('on macOS a denyWrite entry covers a path that differs only in case', () => {
  const upper = { sandbox: { ...GOOD.sandbox, filesystem: { denyWrite: GOOD.sandbox.filesystem.denyWrite.map((e) => e.toUpperCase()) } } };
  const s = setup(upper);
  try {
    assert.deepStrictEqual(pf.check(s.d, s.config, { ...s.opts, platform: 'darwin' }).problems, []);
    assert.ok(pf.check(s.d, s.config, s.opts).problems.some((p) => /denyWrite does not cover/.test(p)));
  } finally { s.done(); }
});
