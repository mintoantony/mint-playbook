'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const risk = require('../lib/risk');
const { main } = require('../bin/playbook');

// ---- pure engine ----

test('floor is L0 for no files and for ordinary source files', () => {
  assert.deepStrictEqual(risk.floor([]), { tier: 'L0', controls: false, reasons: [] });
  assert.strictEqual(risk.floor(['src/app.js', 'README.md']).tier, 'L0');
});

test('control paths put the floor at L2 and mark controls', () => {
  for (const p of [
    '.github/workflows/ci.yml', 'hooks/pre-write.js', '.claude/settings.json', 'CLAUDE.md',
    'packages/api/CLAUDE.md', 'CODEOWNERS', '.github/CODEOWNERS', 'playbook-policy.yaml',
    'jest.config.js', 'app/vitest.config.ts', 'eslint.config.js', '.eslintrc.json', 'pytest.ini', '.mcp.json',
  ]) {
    const f = risk.floor(['src/a.js', p]);
    assert.strictEqual(f.tier, 'L2', p);
    assert.strictEqual(f.controls, true, p);
    assert.deepStrictEqual(f.reasons, [`${p} is a control path`], p);
  }
});

test('control paths match whatever the letter case', () => {
  assert.strictEqual(risk.floor(['claude.MD']).tier, 'L2');
  assert.strictEqual(risk.floor(['.GitHub/Workflows/x.yml']).tier, 'L2');
});

test('extra path rules raise the floor but never lower a control path', () => {
  const rules = [{ glob: 'migrations/**', tier: 'L3' }, { glob: '.github/**', tier: 'L0' }];
  assert.strictEqual(risk.floor(['migrations/001.sql'], rules).tier, 'L3');
  const f = risk.floor(['.github/workflows/ci.yml'], rules);
  assert.strictEqual(f.tier, 'L2');
  assert.strictEqual(f.controls, true);
  assert.throws(() => risk.floor([], [{ glob: 'x', tier: 'L9' }]), /invalid risk tier L9/);
});

test('effective tier is the higher of floor and proposed', () => {
  assert.strictEqual(risk.effective({ floor: 'L0', proposed: null }), 'L0');
  assert.strictEqual(risk.effective({ floor: 'L0', proposed: 'L1' }), 'L1');
  assert.strictEqual(risk.effective({ floor: 'L2', proposed: 'L1' }), 'L2');
  assert.strictEqual(risk.effective(undefined), 'L0');
});

test('propose raises the tier and refuses to lower it', () => {
  const r = risk.propose({ floor: 'L1', proposed: null }, 'L2');
  assert.strictEqual(r.proposed, 'L2');
  assert.strictEqual(risk.propose({ floor: 'L1', proposed: null }, 'L1').proposed, 'L1');
  assert.throws(() => risk.propose({ floor: 'L2', proposed: null }, 'L1'), /cannot lower the risk tier from L2 to L1/);
  assert.throws(() => risk.propose({ floor: 'L0', proposed: 'L3' }, 'L2'), /cannot lower the risk tier from L3 to L2/);
  assert.throws(() => risk.propose({}, 'high'), /invalid risk tier high/);
});

test('recompute flags needsHuman when the tier rises above the approved tier', () => {
  const before = { floor: 'L0', proposed: 'L1', approvedTier: 'L1', needsHuman: null };
  const same = risk.recompute(before, risk.floor(['src/a.js']));
  assert.strictEqual(same.needsHuman, null);
  const up = risk.recompute(before, risk.floor(['.github/workflows/ci.yml']));
  assert.strictEqual(up.floor, 'L2');
  assert.strictEqual(up.controls, true);
  assert.match(up.needsHuman, /risk rose from L1 to L2 after approval/);
  // Without any approval there is nothing to compare against.
  assert.strictEqual(risk.recompute({}, risk.floor(['CLAUDE.md'])).needsHuman, null);
});

test('a recompute never lowers a floor once seen (a reverted file still counted)', () => {
  const r = risk.recompute({ floor: 'L2', controls: true }, risk.floor([]));
  assert.strictEqual(r.floor, 'L2');
  assert.strictEqual(r.controls, true);
});

// ---- CLI ----

function repo() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-risk-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  return { d, g };
}
function run(cwd, ...argv) {
  let out = '';
  let err = '';
  const code = main(['node', 'playbook', ...argv], {
    cwd, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
  });
  return { code, out, err };
}
function withRepo(fn) {
  const r = repo();
  try { fn(r); } finally { fs.rmSync(r.d, { recursive: true, force: true }); }
}
const stateOf = (d) => JSON.parse(fs.readFileSync(path.join(d, '.playbook', 'state.json'), 'utf8'));
function doc(d, gate) {
  const name = { intent: 'intent.md', spec: 'spec.md', plan: 'plan.md', tasks: 'tasks.md', review: 'review-report.md', release: 'release-notes.md' }[gate];
  const dir = path.join(d, 'docs', 'playbook', 'x');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `${gate}\n`);
}
function pass(d, gate) {
  doc(d, gate);
  assert.strictEqual(run(d, 'request', gate).code, 0);
  const a = run(d, 'approve', gate);
  assert.strictEqual(a.code, 0, a.err);
}
// Feature branch playbook/x off main, holding the given files.
function branchWith(r, files) {
  const cur = execFileSync('git', ['branch', '--show-current'], { cwd: r.d }).toString().trim();
  if (cur !== 'playbook/x') {
    r.g('config', 'branch.playbook/x.playbookBase', 'main');
    r.g('switch', '-q', '-c', 'playbook/x');
  }
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(r.d, f)), { recursive: true });
    fs.writeFileSync(path.join(r.d, f), 'y\n');
  }
  r.g('add', '-A', '--', ...files);
  r.g('commit', '-q', '-m', 'work');
}

test('risk show on a new feature: L0, no kind', () => withRepo((r) => {
  run(r.d, 'init', 'x', '--title', 'X');
  const s = run(r.d, 'risk');
  assert.strictEqual(s.code, 0, s.err);
  assert.match(s.out, /^risk: L0 \(floor L0, proposed none\)$/m);
  assert.match(s.out, /^kind: unset$/m);
  const j = JSON.parse(run(r.d, 'risk', 'show', '--json').out);
  assert.strictEqual(j.tier, 'L0');
}));

test('risk propose raises, refuses to lower, and locks kind after the intent gate', () => withRepo((r) => {
  run(r.d, 'init', 'x', '--title', 'X');
  const p = run(r.d, 'risk', 'propose', 'L1', '--kind', 'bugfix');
  assert.strictEqual(p.code, 0, p.err);
  let f = stateOf(r.d).features.x;
  assert.strictEqual(f.risk.proposed, 'L1');
  assert.strictEqual(f.risk.kind, 'bugfix');
  const low = run(r.d, 'risk', 'propose', 'L0');
  assert.strictEqual(low.code, 1);
  assert.match(low.err, /cannot lower the risk tier from L1 to L0/);
  assert.strictEqual(run(r.d, 'risk', 'propose', '--kind', 'oops').code, 1);
  pass(r.d, 'intent');
  const k = run(r.d, 'risk', 'propose', '--kind', 'feature');
  assert.strictEqual(k.code, 1);
  assert.match(k.err, /kind is fixed once the intent gate is approved/);
  assert.strictEqual(run(r.d, 'risk', 'propose', 'L2').code, 0);
  f = stateOf(r.d).features.x;
  assert.strictEqual(f.risk.proposed, 'L2');
  assert.strictEqual(f.risk.kind, 'bugfix');
}));

test('risk compute reads the feature branch diff against its base', () => withRepo((r) => {
  run(r.d, 'init', 'x', '--title', 'X');
  // No feature branch yet: nothing changed.
  assert.strictEqual(run(r.d, 'risk', 'compute').code, 0);
  assert.strictEqual(stateOf(r.d).features.x.risk.floor, 'L0');
  branchWith(r, ['src/a.js', '.github/workflows/ci.yml']);
  const c = run(r.d, 'risk', 'compute');
  assert.strictEqual(c.code, 0, c.err);
  assert.match(c.out, /^risk: L2 \(floor L2, proposed none\)$/m);
  assert.match(c.out, /\.github\/workflows\/ci\.yml is a control path/);
  const f = stateOf(r.d).features.x;
  assert.strictEqual(f.risk.controls, true);
  assert.ok(f.risk.computedAt);
}));

test('risk compute fails when the feature branch has no recorded base', () => withRepo((r) => {
  run(r.d, 'init', 'x', '--title', 'X');
  r.g('switch', '-q', '-c', 'playbook/x');
  const c = run(r.d, 'risk', 'compute');
  assert.strictEqual(c.code, 1);
  assert.match(c.err, /no base branch recorded for playbook\/x/);
}));

test('approvals record the tier; a later rise is flagged at request and by risk check', () => withRepo((r) => {
  run(r.d, 'init', 'x', '--title', 'X');
  for (const g of ['intent', 'spec', 'plan', 'tasks']) pass(r.d, g);
  let f = stateOf(r.d).features.x;
  assert.strictEqual(f.approvals[3].tier, 'L0');
  assert.strictEqual(f.risk.approvedTier, 'L0');
  assert.strictEqual(run(r.d, 'risk', 'check').code, 0);

  branchWith(r, ['src/a.js']);
  assert.strictEqual(run(r.d, 'risk', 'check').code, 0);

  branchWith(r, ['CLAUDE.md']);
  doc(r.d, 'review');
  const q = run(r.d, 'request', 'review');
  assert.strictEqual(q.code, 0, q.err);
  assert.match(q.out, /risk rose from L0 to L2 after approval/);
  f = stateOf(r.d).features.x;
  assert.match(f.risk.needsHuman, /CLAUDE\.md is a control path/);
  const c = run(r.d, 'risk', 'check');
  assert.strictEqual(c.code, 3);
  assert.match(c.err, /a person must approve/);

  // A person approving at the new tier clears the flag.
  assert.strictEqual(run(r.d, 'approve', 'review').code, 0);
  f = stateOf(r.d).features.x;
  assert.strictEqual(f.risk.needsHuman, null);
  assert.strictEqual(f.risk.approvedTier, 'L2');
  assert.strictEqual(run(r.d, 'risk', 'check').code, 0);
}));

test('the tier is kept in playbook state, never in intent.md', () => withRepo((r) => {
  run(r.d, 'init', 'x', '--title', 'X');
  doc(r.d, 'intent');
  run(r.d, 'risk', 'propose', 'L1');
  const intent = fs.readFileSync(path.join(r.d, 'docs', 'playbook', 'x', 'intent.md'), 'utf8');
  assert.doesNotMatch(intent, /L1/);
  assert.strictEqual(stateOf(r.d).features.x.risk.proposed, 'L1');
}));
