'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { main } = require('../bin/playbook');
const gitLib = require('../lib/git');

// ---- pure conventions ----

test('branchName: default prefix, custom prefix, template with and without a key', () => {
  assert.strictEqual(gitLib.branchName({}, 'csv'), 'playbook/csv');
  assert.strictEqual(gitLib.branchName(null, 'csv'), 'playbook/csv');
  assert.strictEqual(gitLib.branchName({ branchPrefix: 'feature/' }, 'csv'), 'feature/csv');
  assert.strictEqual(gitLib.branchName({ branchTemplate: 'feature/{key}-{slug}' }, 'csv'), 'feature/csv');
  assert.strictEqual(gitLib.branchName({ branchTemplate: 'feature/{key}-{slug}' }, 'csv', 'ABC-1'), 'feature/ABC-1-csv');
  assert.strictEqual(gitLib.branchName({ branchPrefix: 'x/', branchTemplate: '{prefix}{slug}' }, 'csv'), 'x/csv');
});

test('commitMessage: conventional (default), plain, bugfix type and a template', () => {
  const t = { id: 'T1', title: 'Parse rows', kind: 'task' };
  assert.strictEqual(gitLib.commitMessage({}, 'csv', t), 'feat(csv): T1 Parse rows');
  assert.strictEqual(gitLib.commitMessage({}, 'csv', { ...t, kind: 'bugfix' }), 'fix(csv): T1 Parse rows');
  assert.strictEqual(gitLib.commitMessage({ commitStyle: 'plain' }, 'csv', t), 'T1 Parse rows');
  assert.strictEqual(gitLib.commitMessage({ commitTemplate: '[{id}] {title}' }, 'csv', t), '[T1] Parse rows');
});

// ---- CLI helpers ----

function repo() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-git-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'core.autocrlf', 'false');
  g('checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(d, 'a.txt'), 'one\n');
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
const ok = (r) => assert.strictEqual(r.code, 0, r.err + r.out);
const stateOf = (d) => JSON.parse(fs.readFileSync(path.join(d, '.playbook', 'state.json'), 'utf8'));
const clean = (d) => fs.rmSync(d, { recursive: true, force: true });
const commit = (r, file, text, msg) => {
  fs.writeFileSync(path.join(r.d, file), text);
  r.g('add', file);
  r.g('commit', '-q', '-m', msg);
};
const TASKS = '# Tasks\n\n```yaml\n- id: T0\n  title: Boot\n  owns: [test/**]\n  proof: node -e "process.exit(0)"\n  kind: bootstrap\n'
  + '- id: T1\n  title: One\n  depends_on: [T0]\n  owns: [b.txt, test/one.test.js]\n  shared: [list.txt]\n  proof: node -e "process.exit(0)"\n'
  + '- id: T2\n  title: Two fix\n  depends_on: [T0]\n  owns: [c.txt, test/two.test.js]\n  proof: node -e "process.exit(0)"\n  kind: bugfix\n```\n';

// A repo with feature f on its feature branch, its base stored as run-tasks stores it.
function feature(cfg = {}) {
  const r = repo();
  for (const [k, v] of Object.entries(cfg)) ok(run(r.d, 'config', 'set', k, v));
  ok(run(r.d, 'init', 'f', '--title', 'F'));
  const dir = path.join(r.d, 'docs', 'playbook', 'f');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'tasks.md'), TASKS);
  r.branch = stateOf(r.d).features.f.branch;
  r.g('config', `branch.${r.branch}.playbookBase`, 'main');
  r.g('checkout', '-q', '-b', r.branch);
  return r;
}

// ---- config ----

test('config accepts and validates the git convention keys', () => {
  const { d } = repo();
  try {
    for (const [k, v] of [['branchPrefix', 'feature/'], ['branchTemplate', 'feature/{key}-{slug}'], ['commitStyle', 'plain'],
      ['commitTemplate', '{type}: {id} {title}'], ['mergeStrategy', 'squash'], ['mergeStrategy', 'rebase'], ['mergeStrategy', 'merge']]) {
      ok(run(d, 'config', 'set', k, v));
      assert.strictEqual(run(d, 'config', 'get', k).out.trim(), v);
    }
    for (const [k, v, re] of [
      ['branchPrefix', '-x/', /branchPrefix/], ['branchPrefix', 'a b/', /branchPrefix/], ['branchPrefix', 'a..b/', /branchPrefix/],
      ['branchTemplate', 'feature/{key}', /\{slug\}/], ['branchTemplate', 'f/{slug}{bogus}', /placeholder/],
      ['commitStyle', 'fancy', /conventional or plain/], ['commitTemplate', '{title}', /\{id\}/],
      ['commitTemplate', '{id} {nope}', /placeholder/], ['mergeStrategy', 'octopus', /merge, squash or rebase/],
    ]) {
      const c = run(d, 'config', 'set', k, v);
      assert.strictEqual(c.code, 1, `${k}=${v}`);
      assert.match(c.err, re);
    }
    ok(run(d, 'config', 'set', 'branchTemplate', 'null'));
    assert.strictEqual(run(d, 'config', 'get', 'branchTemplate').out.trim(), 'null');
  } finally { clean(d); }
});

test('the feature branch follows branchPrefix and branchTemplate; default is playbook/<slug>', () => {
  const { d } = repo();
  try {
    ok(run(d, 'init', 'one', '--title', 'One'));
    assert.strictEqual(stateOf(d).features.one.branch, 'playbook/one');
    ok(run(d, 'config', 'set', 'branchPrefix', 'feature/'));
    ok(run(d, 'feature', 'new', 'two', '--title', 'Two'));
    assert.strictEqual(stateOf(d).features.two.branch, 'feature/two');
    assert.match(run(d, 'status').out, /branch: feature\/two/);
    ok(run(d, 'config', 'set', 'branchTemplate', 'feat/{key}-{slug}'));
    ok(run(d, 'feature', 'new', 'three', '--title', 'Three'));
    assert.strictEqual(stateOf(d).features.three.branch, 'feat/three');
  } finally { clean(d); }
});

test('task message prints the expected commit message per commitStyle and template', () => {
  const r = feature();
  try {
    assert.strictEqual(run(r.d, 'task', 'message', 'T1').out, 'feat(f): T1 One\n');
    assert.strictEqual(run(r.d, 'task', 'message', 'T2').out, 'fix(f): T2 Two fix\n');
    ok(run(r.d, 'config', 'set', 'commitStyle', 'plain'));
    assert.strictEqual(run(r.d, 'task', 'message', 'T1').out, 'T1 One\n');
    ok(run(r.d, 'config', 'set', 'commitTemplate', '{type}: {title} ({id})'));
    assert.strictEqual(run(r.d, 'task', 'message', 'T1').out, 'feat: One (T1)\n');
    assert.strictEqual(run(r.d, 'task', 'message', 'T9').code, 1);
  } finally { clean(r.d); }
});

test('task check fails when a task commit does not carry the expected message', () => {
  const r = feature({ commitStyle: 'plain' });
  const wt = r.d + '-wt';
  try {
    ok(run(r.d, 'tasks', 'validate'));
    r.g('worktree', 'add', '-q', '-b', 'task-t1', wt, r.branch);
    ok(run(wt, 'task', 'start', 'T1'));
    fs.writeFileSync(path.join(wt, 'b.txt'), 'b\n');
    execFileSync('git', ['add', 'b.txt'], { cwd: wt });
    execFileSync('git', ['commit', '-q', '-m', 'feat(f): T1 One'], { cwd: wt });
    ok(run(wt, 'proof'));
    let c = run(r.d, 'task', 'check', 'T1');
    assert.strictEqual(c.code, 1);
    assert.match(c.err, /commit message "feat\(f\): T1 One" is not the expected "T1 One"/);
    execFileSync('git', ['commit', '-q', '--amend', '-m', 'T1 One'], { cwd: wt });
    c = run(r.d, 'task', 'check', 'T1');
    assert.strictEqual(c.code, 0, c.err);
  } finally {
    try { r.g('worktree', 'remove', '--force', wt); } catch { /* ignore */ }
    clean(r.d);
  }
});

// ---- task merge ----

function taskBranch(r, name, file, text, msg) {
  r.g('checkout', '-q', '-b', name);
  commit(r, file, text, msg);
  r.g('checkout', '-q', r.branch);
}

test('task merge: merge (default) makes a --no-ff merge commit', () => {
  const r = feature();
  try {
    taskBranch(r, 't1', 'b.txt', 'b\n', 'feat(f): T1 One');
    const c = run(r.d, 'task', 'merge', 'T1', '--branch', 't1');
    assert.strictEqual(c.code, 0, c.err);
    assert.match(c.out, /task T1: merged \(merge\)/);
    assert.strictEqual(r.g('log', '-1', '--format=%s'), 'merge(f): T1 One');
    assert.strictEqual(r.g('log', '-1', '--format=%P').split(' ').length, 2);
  } finally { clean(r.d); }
});

test('task merge: squash makes one commit with the task message', () => {
  const r = feature({ mergeStrategy: 'squash' });
  try {
    r.g('checkout', '-q', '-b', 't1');
    commit(r, 'b.txt', 'b\n', 'feat(f): T1 One');
    commit(r, 'test-one.txt', 't\n', 'feat(f): T1 One');
    r.g('checkout', '-q', r.branch);
    const pre = r.g('rev-parse', 'HEAD');
    ok(run(r.d, 'task', 'merge', 'T1', '--branch', 't1'));
    assert.strictEqual(r.g('log', '-1', '--format=%s'), 'feat(f): T1 One');
    assert.strictEqual(r.g('log', '-1', '--format=%P'), pre);
    assert.strictEqual(r.g('rev-list', '--count', `${pre}..HEAD`), '1');
    assert.ok(fs.existsSync(path.join(r.d, 'test-one.txt')));
  } finally { clean(r.d); }
});

test('task merge: rebase replays the task commits on top, linear', () => {
  const r = feature({ mergeStrategy: 'rebase' });
  try {
    taskBranch(r, 't1', 'b.txt', 'b\n', 'feat(f): T1 One');
    commit(r, 'other.txt', 'o\n', 'feat(f): T0 Boot'); // the feature branch moved on meanwhile
    const pre = r.g('rev-parse', 'HEAD');
    ok(run(r.d, 'task', 'merge', 'T1', '--branch', 't1'));
    assert.strictEqual(r.g('log', '-1', '--format=%s'), 'feat(f): T1 One');
    assert.strictEqual(r.g('log', '-1', '--format=%P'), pre);
    assert.strictEqual(r.g('rev-list', '--merges', '--count', 'HEAD'), '0');
  } finally { clean(r.d); }
});

test('task merge: shared files union-merge; a conflict restores HEAD with a clean tree', () => {
  for (const strategy of ['merge', 'squash', 'rebase']) {
    const r = feature({ mergeStrategy: strategy });
    try {
      commit(r, 'list.txt', 'base\n', 'list');
      taskBranch(r, 't1', 'list.txt', 'base\nfrom t1\n', 'feat(f): T1 One');
      commit(r, 'list.txt', 'base\nfrom t0\n', 'feat(f): T0 Boot');
      ok(run(r.d, 'task', 'merge', 'T1', '--branch', 't1')); // list.txt is shared by T1: union
      const text = fs.readFileSync(path.join(r.d, 'list.txt'), 'utf8');
      assert.match(text, /from t0/, strategy);
      assert.match(text, /from t1/, strategy);

      taskBranch(r, 't2', 'a.txt', 'two\n', 'fix(f): T2 Two fix');
      commit(r, 'a.txt', 'three\n', 'feat(f): T0 Boot');
      const pre = r.g('rev-parse', 'HEAD');
      const c = run(r.d, 'task', 'merge', 'T2', '--branch', 't2');
      assert.strictEqual(c.code, 1, strategy);
      assert.match(c.err, /conflict in a\.txt/, strategy);
      assert.strictEqual(r.g('rev-parse', 'HEAD'), pre, strategy);
      assert.strictEqual(r.g('status', '--porcelain', '--untracked-files=no'), '', strategy);
      assert.strictEqual(r.g('branch', '--show-current'), r.branch, strategy);
    } finally { clean(r.d); }
  }
});

test('task merge refuses another branch checked out or a dirty tree', () => {
  const r = feature();
  try {
    taskBranch(r, 't1', 'b.txt', 'b\n', 'feat(f): T1 One');
    fs.writeFileSync(path.join(r.d, 'a.txt'), 'dirty\n');
    assert.match(run(r.d, 'task', 'merge', 'T1', '--branch', 't1').err, /uncommitted changes/);
    r.g('checkout', '-q', '--', 'a.txt');
    r.g('checkout', '-q', 'main');
    assert.match(run(r.d, 'task', 'merge', 'T1', '--branch', 't1').err, /check out playbook\/f/);
    assert.match(run(r.d, 'task', 'merge', 'T1', '--branch', '--output=x').err, /git ref/);
  } finally { clean(r.d); }
});

// ---- sync ----

test('sync: a clean merge brings the base in and runs the suite check', () => {
  const r = feature();
  try {
    ok(run(r.d, 'config', 'set', 'test', 'node -e "process.exit(0)"'));
    ok(run(r.d, 'suite', 'baseline'));
    commit(r, 'b.txt', 'b\n', 'feature work');
    r.g('checkout', '-q', 'main');
    commit(r, 'c.txt', 'c\n', 'base moved');
    r.g('checkout', '-q', r.branch);
    const c = run(r.d, 'sync');
    assert.strictEqual(c.code, 0, c.err);
    assert.match(c.out, /suite: ok/);
    assert.match(c.out, /up to date with main/);
    assert.strictEqual(r.g('merge-base', '--is-ancestor', 'main', 'HEAD'), '');
    assert.strictEqual(r.g('log', '-1', '--format=%P').split(' ').length, 2);
    assert.match(run(r.d, 'sync').out, /already contains main/);
  } finally { clean(r.d); }
});

test('sync: a conflict stops with the branch at its previous commit and a clean tree', () => {
  for (const strategy of ['merge', 'rebase']) {
    const r = feature({ mergeStrategy: strategy });
    try {
      commit(r, 'a.txt', 'feature\n', 'feature work');
      r.g('checkout', '-q', 'main');
      commit(r, 'a.txt', 'base\n', 'base moved');
      r.g('checkout', '-q', r.branch);
      const pre = r.g('rev-parse', 'HEAD');
      const c = run(r.d, 'sync');
      assert.strictEqual(c.code, 1, strategy);
      assert.match(c.err, /conflict with main in a\.txt/, strategy);
      assert.match(c.err, new RegExp(`back at ${pre.slice(0, 7)}`), strategy);
      assert.strictEqual(r.g('rev-parse', 'HEAD'), pre, strategy);
      assert.strictEqual(r.g('branch', '--show-current'), r.branch, strategy);
      assert.strictEqual(r.g('status', '--porcelain', '--untracked-files=no'), '', strategy);
      assert.strictEqual(fs.readFileSync(path.join(r.d, 'a.txt'), 'utf8'), 'feature\n', strategy);
      assert.ok(!fs.existsSync(path.join(r.g('rev-parse', '--absolute-git-dir'), 'MERGE_HEAD')), strategy);
      assert.ok(!fs.existsSync(path.join(r.g('rev-parse', '--absolute-git-dir'), 'rebase-merge')), strategy);
    } finally { clean(r.d); }
  }
});

test('sync: mergeStrategy rebase replays the feature branch on the base, linear', () => {
  const r = feature({ mergeStrategy: 'rebase' });
  try {
    commit(r, 'b.txt', 'b\n', 'feature work');
    r.g('checkout', '-q', 'main');
    commit(r, 'c.txt', 'c\n', 'base moved');
    const baseTip = r.g('rev-parse', 'HEAD');
    r.g('checkout', '-q', r.branch);
    const c = run(r.d, 'sync');
    assert.strictEqual(c.code, 0, c.err);
    assert.strictEqual(r.g('log', '-1', '--format=%P'), baseTip);
    assert.strictEqual(r.g('log', '-1', '--format=%s'), 'feature work');
    assert.strictEqual(r.g('branch', '--show-current'), r.branch);
  } finally { clean(r.d); }
});

test('sync: new suite failures put the branch back where it was', () => {
  const r = feature();
  try {
    ok(run(r.d, 'config', 'set', 'test', 'node -e "process.exit(require(\'fs\').existsSync(\'bad.txt\')?1:0)"'));
    ok(run(r.d, 'suite', 'baseline'));
    commit(r, 'b.txt', 'b\n', 'feature work');
    const pre = r.g('rev-parse', 'HEAD');
    r.g('checkout', '-q', 'main');
    commit(r, 'bad.txt', 'x\n', 'base breaks the suite');
    r.g('checkout', '-q', r.branch);
    const c = run(r.d, 'sync');
    assert.strictEqual(c.code, 1);
    assert.match(c.err, /suite/);
    assert.strictEqual(r.g('rev-parse', 'HEAD'), pre);
    assert.ok(!fs.existsSync(path.join(r.d, 'bad.txt')));
  } finally { clean(r.d); }
});

test('sync: needs the feature branch, a clean tree and a base', () => {
  const r = feature();
  try {
    r.g('config', '--unset', `branch.${r.branch}.playbookBase`);
    assert.match(run(r.d, 'sync').err, /no base branch recorded/);
    fs.writeFileSync(path.join(r.d, 'a.txt'), 'dirty\n');
    assert.match(run(r.d, 'sync', '--base', 'main').err, /uncommitted changes/);
    r.g('checkout', '-q', '--', 'a.txt');
    assert.match(run(r.d, 'sync', '--base', '-x').err, /git ref/);
    r.g('checkout', '-q', 'main');
    assert.match(run(r.d, 'sync', '--base', 'main').err, /check out playbook\/f/);
  } finally { clean(r.d); }
});

test('sync says when no test command is configured', () => {
  const r = feature();
  try {
    r.g('checkout', '-q', 'main');
    commit(r, 'c.txt', 'c\n', 'base moved');
    r.g('checkout', '-q', r.branch);
    const c = run(r.d, 'sync');
    assert.strictEqual(c.code, 0, c.err);
    assert.match(c.out, /no test command configured/);
  } finally { clean(r.d); }
});

// ---- resume: task merged ----

test('task merged answers per strategy, before and after task merge', () => {
  for (const strategy of ['merge', 'squash', 'rebase']) {
    const r = feature({ mergeStrategy: strategy });
    try {
      r.g('checkout', '-q', '-b', 't1');
      commit(r, 'b.txt', 'b\n', 'feat(f): T1 One');
      commit(r, 'test-one.txt', 't\n', 'feat(f): T1 One');
      r.g('checkout', '-q', r.branch);
      commit(r, 'other.txt', 'o\n', 'feat(f): T0 Boot');
      const pre = r.g('rev-parse', 'HEAD');
      let c = run(r.d, 'task', 'merged', 'T1', '--branch', 't1');
      assert.strictEqual(c.code, 1, strategy);
      assert.match(c.out, /not merged/, strategy);
      ok(run(r.d, 'task', 'merge', 'T1', '--branch', 't1'));
      c = run(r.d, 'task', 'merged', 'T1', '--branch', 't1');
      assert.strictEqual(c.code, 0, `${strategy}: ${c.out}`);
      assert.match(c.out, new RegExp(`merged at ${r.g('rev-parse', 'HEAD')} \\(before: ${pre}\\)`), strategy);
      assert.strictEqual(run(r.d, 'task', 'merged', 'T1', '--branch', 'nope').code, 1, strategy);
      // a retry branch with new work on the task's files is not merged yet
      r.g('checkout', '-q', 't1');
      commit(r, 'b.txt', 'b2\n', 'feat(f): T1 One');
      r.g('checkout', '-q', r.branch);
      c = run(r.d, 'task', 'merged', 'T1', '--branch', 't1');
      assert.strictEqual(c.code, 1, `${strategy}: ${c.out}`);
    } finally { clean(r.d); }
  }
});

test('task merged after merge, revert, other task, retry: AT newest, BEFORE the latest run only; reverted is not merged', () => {
  for (const strategy of ['squash', 'rebase']) {
    const r = feature({ mergeStrategy: strategy });
    try {
      const attempt = (name, text) => {
        r.g('checkout', '-q', '-b', name);
        commit(r, 'b.txt', text, 'feat(f): T1 One');
        commit(r, 'test-one.txt', text, 'feat(f): T1 One');
        r.g('checkout', '-q', r.branch);
      };
      attempt('t1', 'first\n');
      const pre1 = r.g('rev-parse', 'HEAD');
      ok(run(r.d, 'task', 'merge', 'T1', '--branch', 't1'));
      r.g('revert', '--no-edit', `${pre1}..HEAD`);
      let c = run(r.d, 'task', 'merged', 'T1', '--branch', 't1');
      assert.strictEqual(c.code, 1, `${strategy}: ${c.out}`);
      assert.match(c.out, /reverted/, strategy);

      taskBranch(r, 't2', 'c.txt', 'c\n', 'fix(f): T2 Two fix');
      ok(run(r.d, 'task', 'merge', 'T2', '--branch', 't2'));
      attempt('t1b', 'second\n');
      const pre2 = r.g('rev-parse', 'HEAD');
      ok(run(r.d, 'task', 'merge', 'T1', '--branch', 't1b'));
      c = run(r.d, 'task', 'merged', 'T1', '--branch', 't1b');
      assert.strictEqual(c.code, 0, `${strategy}: ${c.out}`);
      assert.match(c.out, new RegExp(`merged at ${r.g('rev-parse', 'HEAD')} \\(before: ${pre2}\\)`), strategy);
    } finally { clean(r.d); }
  }
});

test('task merged: a task that owns nothing cannot be told merged', () => {
  const r = feature({ mergeStrategy: 'squash' });
  try {
    const file = path.join(r.d, 'docs', 'playbook', 'f', 'tasks.md');
    fs.writeFileSync(file, TASKS.replace(/```\n$/, '- id: X1\n  title: Extra\n  owns: []\n  proof: node -e "process.exit(0)"\n```\n'));
    taskBranch(r, 'x1', 'x.txt', 'x\n', 'feat(f): X1 Extra');
    ok(run(r.d, 'task', 'merge', 'X1', '--branch', 'x1'));
    const c = run(r.d, 'task', 'merged', 'X1', '--branch', 'x1');
    assert.strictEqual(c.code, 1, c.out);
    assert.match(c.out, /cannot tell: task owns nothing/);
  } finally { clean(r.d); }
});

// ---- hooks ----

test('task merge: a failing commit-msg hook fails the merge and restores the branch', () => {
  for (const strategy of ['merge', 'squash']) {
    const r = feature({ mergeStrategy: strategy });
    try {
      taskBranch(r, 't1', 'b.txt', 'b\n', 'feat(f): T1 One');
      const hook = path.join(r.g('rev-parse', '--absolute-git-dir'), 'hooks', 'commit-msg');
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(hook, '#!/bin/sh\necho hook says no >&2\nexit 1\n');
      fs.chmodSync(hook, 0o755);
      const pre = r.g('rev-parse', 'HEAD');
      const c = run(r.d, 'task', 'merge', 'T1', '--branch', 't1');
      assert.strictEqual(c.code, 1, strategy);
      assert.match(c.err, /hook says no/, strategy);
      assert.strictEqual(r.g('rev-parse', 'HEAD'), pre, strategy);
      assert.strictEqual(r.g('status', '--porcelain', '--untracked-files=no'), '', strategy);
      assert.ok(!fs.existsSync(path.join(r.d, 'b.txt')), strategy);
    } finally { clean(r.d); }
  }
});

// ---- new feature branches ----

test('init and feature new refuse a feature branch that is the current or an existing branch', () => {
  const { d, g } = repo();
  try {
    ok(run(d, 'config', 'set', 'branchPrefix', ''));
    const c = run(d, 'init', 'main', '--title', 'M');
    assert.strictEqual(c.code, 1);
    assert.match(c.err, /branch main is the branch you are on/);
    assert.ok(!fs.existsSync(path.join(d, '.playbook', 'state.json')));
    ok(run(d, 'config', 'set', 'branchPrefix', 'playbook/'));
    g('branch', 'playbook/taken');
    assert.match(run(d, 'init', 'taken').err, /branch playbook\/taken already exists/);
    ok(run(d, 'init', 'one'));
    assert.match(run(d, 'feature', 'new', 'taken').err, /already exists/);
    ok(run(d, 'config', 'set', 'branchTemplate', 'x/{key}-{slug}'));
    ok(run(d, 'feature', 'new', 'two'));
    ok(run(d, 'config', 'set', 'branchTemplate', 'x/{slug}'));
    assert.match(run(d, 'feature', 'new', 'two').err, /already exists/); // same slug
  } finally { clean(d); }
});

test('the headless relay refuses sync and task merge (they run hooks and the suite)', () => {
  const relay = require('../lib/relay');
  assert.match(relay.refusal(['sync']), /shell command/);
  assert.match(relay.refusal(['task', 'merge', 'T1']), /task merge runs a shell command/);
  assert.strictEqual(relay.refusal(['task', 'merged', 'T1']), null);
  assert.strictEqual(relay.refusal(['task', 'message', 'T1']), null);
});

test('the plugin never passes --no-verify (lines that forbid it aside)', () => {
  const root = path.join(__dirname, '..');
  const flag = '--no-' + 'verify';
  const files = execFileSync('git', ['ls-files'], { cwd: root }).toString().split('\n').filter(Boolean);
  const hits = [];
  for (const f of files) {
    if (!fs.existsSync(path.join(root, f))) continue;
    for (const line of fs.readFileSync(path.join(root, f), 'utf8').split('\n')) {
      if (line.includes(flag) && !/\bnever\b/i.test(line)) hits.push(`${f}: ${line.trim()}`);
    }
  }
  assert.deepStrictEqual(hits, []);
});

test('hooks and signing are never skipped: lib, bin and hooks hold no --no-verify, commit -n, --no-gpg-sign or gpgsign=false', () => {
  const root = path.join(__dirname, '..');
  // Built from pieces so this file does not match itself.
  const bad = [
    new RegExp('--no-' + 'verify'),
    new RegExp('--no-' + 'gpg-sign'),
    new RegExp('gpg' + 'sign\\s*=\\s*(false|0|off|no)\\b', 'i'),
    // The key itself: catches -c in any form (one argument or split across lines) and GIT_CONFIG_*.
    new RegExp('(commit|tag)\\.gpg' + 'sign', 'i'),
    new RegExp("'com" + "mit'[^\\n]*'-n'"),
    new RegExp('git\\s+com' + 'mit\\s[^\\n]*\\s-n\\b'),
  ];
  const k = 'gpg' + 'sign';
  for (const line of [`x.${k}=0`, `x.${k} = OFF`, `x.${k}=No`, `-c commit.${k}=true`, `'-c', 'Commit.${k}=1'`, `  'commit.${k}=false',`, `-ccommit.${k}`]) {
    assert.ok(bad.some((re) => re.test(line)), line);
  }
  const hits = [];
  for (const dir of ['lib', 'bin', 'hooks']) {
    for (const f of fs.readdirSync(path.join(root, dir), { recursive: true })) {
      const file = path.join(root, dir, f);
      if (!/\.(c?js|mjs|sh|json)$/.test(f) || !fs.statSync(file).isFile()) continue;
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (bad.some((re) => re.test(line))) hits.push(`${dir}/${f}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  assert.deepStrictEqual(hits, []);
});

// ---- signing ----

// A stand-in for gpg: signs (prints a signature and git's status line) or fails like a missing key.
function fakeGpg(r, works) {
  const file = path.join(r.g('rev-parse', '--absolute-git-dir'), works ? 'gpg-ok.sh' : 'gpg-fail.sh');
  fs.writeFileSync(file, works
    ? "#!/bin/sh\ncat >/dev/null\nprintf '\\n[GNUPG:] SIG_CREATED D 1 8 00 0 X\\n' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\n\\nZmFrZQ==\\n-----END PGP SIGNATURE-----\\n'\n"
    : "#!/bin/sh\necho 'gpg: signing failed: No secret key' >&2\nexit 2\n");
  fs.chmodSync(file, 0o755);
  r.g('config', 'commit.gpgsign', 'true');
  r.g('config', 'tag.gpgsign', 'true');
  r.g('config', 'gpg.program', file.replace(/\\/g, '/'));
}
const signed = (r, rev = 'HEAD') => /^gpgsig /m.test(r.g('cat-file', 'commit', rev));

test('commit.gpgsign: task merge and sync commits are signed as git signs by default', () => {
  for (const strategy of ['merge', 'squash', 'rebase']) {
    const r = feature({ mergeStrategy: strategy });
    try {
      taskBranch(r, 't1', 'b.txt', 'b\n', 'feat(f): T1 One');
      r.g('checkout', '-q', 'main');
      commit(r, 'c.txt', 'c\n', 'base moved');
      r.g('checkout', '-q', r.branch);
      fakeGpg(r, true);
      ok(run(r.d, 'task', 'merge', 'T1', '--branch', 't1'));
      assert.ok(signed(r), `${strategy}: task merge`);
      ok(run(r.d, 'sync'));
      assert.ok(signed(r), `${strategy}: sync`);
    } finally { clean(r.d); }
  }
});

test('commit.gpgsign: a signing failure is reported with git\'s error, never retried unsigned', () => {
  for (const strategy of ['merge', 'squash', 'rebase']) {
    const r = feature({ mergeStrategy: strategy });
    try {
      taskBranch(r, 't1', 'b.txt', 'b\n', 'feat(f): T1 One');
      r.g('checkout', '-q', 'main');
      commit(r, 'c.txt', 'c\n', 'base moved');
      r.g('checkout', '-q', r.branch);
      commit(r, 'own.txt', 'o\n', 'feature work'); // so sync makes a commit rather than a fast-forward
      fakeGpg(r, false);
      const pre = r.g('rev-parse', 'HEAD');
      let c = run(r.d, 'task', 'merge', 'T1', '--branch', 't1');
      assert.strictEqual(c.code, 1, strategy);
      assert.match(c.err, /gpg failed to sign/, strategy);
      assert.strictEqual(r.g('rev-parse', 'HEAD'), pre, strategy);
      c = run(r.d, 'sync');
      assert.strictEqual(c.code, 1, strategy);
      assert.match(c.err, /gpg failed to sign/, strategy);
      assert.strictEqual(r.g('rev-parse', 'HEAD'), pre, strategy);
      assert.strictEqual(r.g('status', '--porcelain', '--untracked-files=no'), '', strategy);
    } finally { clean(r.d); }
  }
});

// ---- config: remotes, release ----

test('config: remote and pushRemote default to origin and remote; releaseTag and changelog are booleans', () => {
  const { d } = repo();
  try {
    assert.strictEqual(run(d, 'config', 'get', 'remote').out, 'origin\n');
    assert.strictEqual(run(d, 'config', 'get', 'pushRemote').out, 'origin\n');
    ok(run(d, 'config', 'set', 'remote', 'upstream'));
    assert.strictEqual(run(d, 'config', 'get', 'pushRemote').out, 'upstream\n');
    ok(run(d, 'config', 'set', 'pushRemote', 'fork'));
    assert.strictEqual(run(d, 'config', 'get', 'remote').out, 'upstream\n');
    assert.strictEqual(run(d, 'config', 'get', 'pushRemote').out, 'fork\n');
    ok(run(d, 'config', 'set', 'pushRemote', 'null'));
    assert.strictEqual(run(d, 'config', 'get', 'pushRemote').out, 'upstream\n');
    for (const k of ['releaseTag', 'changelog']) {
      ok(run(d, 'config', 'set', k, 'true'));
      assert.strictEqual(run(d, 'config', 'get', k).out, 'true\n');
      ok(run(d, 'config', 'set', k, 'false'));
      assert.strictEqual(run(d, 'config', 'get', k).out, 'false\n');
    }
    for (const [k, v, re] of [['remote', '-x', /remote name/], ['pushRemote', 'a b', /remote name/], ['releaseTag', 'yes', /true or false/], ['changelog', '1', /true or false/]]) {
      const c = run(d, 'config', 'set', k, v);
      assert.strictEqual(c.code, 1, `${k}=${v}`);
      assert.match(c.err, re);
    }
  } finally { clean(d); }
});

const NOTES = '# F\n\n## Summary\nRows are parsed.\n\n## Changes\n- Parse rows (R1)\n\n## Review\n0 important\n';

// A feature with T1 merged, release notes committed and the release gate approved.
function released(cfg = {}) {
  const r = feature({ changelog: 'true', releaseTag: 'true', ...cfg });
  taskBranch(r, 't1', 'b.txt', 'b\n', 'feat(f): T1 One');
  ok(run(r.d, 'task', 'merge', 'T1', '--branch', 't1'));
  commit(r, 'docs/playbook/f/release-notes.md', NOTES, 'docs(f): release notes');
  const file = path.join(r.d, '.playbook', 'state.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  st.features.f.gates.release.status = 'approved';
  fs.writeFileSync(file, JSON.stringify(st));
  return r;
}

test('release: CHANGELOG entry from the merge commits and release notes, then tag v<version>; never pushed', () => {
  const r = released();
  const bare = r.d + '-remote';
  try {
    execFileSync('git', ['init', '-q', '--bare', bare]);
    r.g('remote', 'add', 'origin', bare);
    const c = run(r.d, 'release', '--version', '1.2.0');
    assert.strictEqual(c.code, 0, c.err);
    assert.match(c.out, /changelog: v1\.2\.0 added/);
    assert.match(c.out, /tag: v1\.2\.0 at .*not pushed/);
    const log = fs.readFileSync(path.join(r.d, 'CHANGELOG.md'), 'utf8');
    assert.match(log, /^# Changelog\n\n## v1\.2\.0 - \d{4}-\d{2}-\d{2} - F\n\nRows are parsed\.\n\n### Changes\n\n- Parse rows \(R1\)\n\n### Commits\n\n- merge\(f\): T1 One \([0-9a-f]+\)\n$/);
    assert.doesNotMatch(log, /release notes|Review/);
    assert.strictEqual(r.g('log', '-1', '--format=%s'), 'docs(f): changelog for v1.2.0');
    assert.strictEqual(r.g('rev-parse', 'v1.2.0^{commit}'), r.g('rev-parse', 'HEAD'));
    assert.strictEqual(r.g('cat-file', '-t', 'v1.2.0'), 'tag');
    assert.strictEqual(execFileSync('git', ['ls-remote', '--tags', bare]).toString().trim(), '');
    // Run again: nothing new. The next release goes above the last one.
    const again = run(r.d, 'release', '--version', '1.2.0');
    assert.strictEqual(again.code, 0, again.err);
    assert.match(again.out, /already has v1\.2\.0[\s\S]*already at/);
    commit(r, 'c.txt', 'c\n', 'more');
    ok(run(r.d, 'release', '--version', 'v1.3.0'));
    const log2 = fs.readFileSync(path.join(r.d, 'CHANGELOG.md'), 'utf8');
    assert.ok(log2.indexOf('## v1.3.0') < log2.indexOf('## v1.2.0'));
    assert.strictEqual((log2.match(/^# Changelog/gm) || []).length, 1);
  } finally { clean(r.d); clean(bare); }
});

test('release: version from package.json; refuses without the gate, a version, or with a taken tag', () => {
  const r = released({ releaseTag: 'false' });
  try {
    let c = run(r.d, 'release');
    assert.match(c.err, /no version: pass --version/);
    assert.match(run(r.d, 'release', '--version', 'banana').err, /version must look like 1\.2\.3/);
    commit(r, 'package.json', '{"version":"2.0.0"}\n', 'version');
    ok(run(r.d, 'release'));
    assert.match(fs.readFileSync(path.join(r.d, 'CHANGELOG.md'), 'utf8'), /## v2\.0\.0 /);
    assert.strictEqual(r.g('tag', '--list'), ''); // releaseTag false: changelog only
    ok(run(r.d, 'config', 'set', 'releaseTag', 'true'));
    r.g('tag', 'v3.0.0', 'HEAD~1');
    c = run(r.d, 'release', '--version', '3.0.0');
    assert.strictEqual(c.code, 1);
    assert.match(c.err, /tag v3\.0\.0 already exists/);
    ok(run(r.d, 'config', 'set', 'releaseTag', 'false'));
    ok(run(r.d, 'config', 'set', 'changelog', 'false'));
    assert.match(run(r.d, 'release').out, /nothing to do/);
    ok(run(r.d, 'config', 'set', 'changelog', 'true'));
    const file = path.join(r.d, '.playbook', 'state.json');
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    st.features.f.gates.release.status = 'pending';
    fs.writeFileSync(file, JSON.stringify(st));
    assert.match(run(r.d, 'release', '--version', '4.0.0').err, /release gate is not approved/);
  } finally { clean(r.d); }
});

test('release: a signing failure reports git\'s error and leaves no commit and no tag', () => {
  const r = released();
  try {
    fakeGpg(r, false);
    const pre = r.g('rev-parse', 'HEAD');
    let c = run(r.d, 'release', '--version', '1.0.0');
    assert.strictEqual(c.code, 1);
    assert.match(c.err, /gpg failed to sign/);
    assert.strictEqual(r.g('rev-parse', 'HEAD'), pre);
    assert.ok(!fs.existsSync(path.join(r.d, 'CHANGELOG.md')));
    ok(run(r.d, 'config', 'set', 'changelog', 'false'));
    c = run(r.d, 'release', '--version', '1.0.0');
    assert.strictEqual(c.code, 1);
    assert.match(c.err, /creating tag v1\.0\.0 failed/);
    assert.strictEqual(r.g('tag', '--list'), '');
    fakeGpg(r, true);
    ok(run(r.d, 'config', 'set', 'changelog', 'true'));
    ok(run(r.d, 'release', '--version', '1.0.0'));
    assert.ok(signed(r));
    assert.match(r.g('cat-file', 'tag', 'v1.0.0'), /BEGIN PGP SIGNATURE/);
  } finally { clean(r.d); }
});

// ---- worktrees prune ----

test('worktrees prune: removes clean worktrees of done and failed tasks and stale entries; never a dirty one', () => {
  const r = feature();
  const wt = (n) => `${r.d}-wt${n}`;
  try {
    ok(run(r.d, 'tasks', 'validate'));
    for (const n of [0, 1, 2, 3]) r.g('worktree', 'add', '-q', '-b', `w${n}`, wt(n), r.branch);
    fs.writeFileSync(path.join(wt(1), 'scratch.txt'), 'untracked work\n'); // failed, but not clean
    fs.rmSync(wt(3), { recursive: true, force: true }); // stale entry
    const file = path.join(r.d, '.playbook', 'state.json');
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(st.features.f.tasks, {
      T0: { status: 'done', attempts: 1, worktree: wt(0), branch: 'w0' },
      T1: { status: 'failed', attempts: 1, worktree: wt(1), branch: 'w1' },
      T2: { status: 'in-progress', attempts: 1, worktree: wt(2), branch: 'w2' },
    });
    fs.writeFileSync(file, JSON.stringify(st));
    const listed = () => r.g('worktree', 'list', '--porcelain');

    let c = run(r.d, 'worktrees', 'prune', '--dry-run');
    assert.strictEqual(c.code, 0, c.err);
    assert.match(c.out, /would remove f T0 \(done\)/);
    assert.match(c.out, /skip f T1 \(failed\).*uncommitted changes/);
    assert.match(c.out, /dry run, 0 removed, 1 skipped/);
    assert.ok(fs.existsSync(wt(0)));
    assert.match(listed(), /wt3/);

    c = run(r.d, 'worktrees', 'prune', '--force');
    assert.strictEqual(c.code, 0, c.err);
    assert.match(c.out, /removed f T0/);
    assert.match(c.out, /1 removed, 1 skipped/);
    assert.ok(!fs.existsSync(wt(0)));
    assert.ok(fs.existsSync(path.join(wt(1), 'scratch.txt')), 'a dirty worktree is never removed, even with --force');
    assert.ok(fs.existsSync(wt(2)), 'an in-progress task keeps its worktree');
    assert.doesNotMatch(listed(), /wt3|wt0/);
    assert.ok(fs.existsSync(r.d));
    assert.match(run(r.d, 'worktrees').err, /usage: worktrees prune/);
  } finally {
    for (const n of [0, 1, 2, 3]) {
      try { r.g('worktree', 'remove', '--force', wt(n)); } catch { /* gone */ }
      clean(wt(n));
    }
    clean(r.d);
  }
});

test('worktrees prune: ignored files need --force; dirty, unmerged, main and foreign paths are never removed', () => {
  const r = feature();
  const wt = (n) => `${r.d}-wt${n}`;
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-outside-')));
  try {
    commit(r, '.gitignore', '.playbook/\n.playbook-*/\n.env\n', 'ignore');
    for (const n of [0, 1, 2, 6, 7]) r.g('worktree', 'add', '-q', '-b', `w${n}`, wt(n), r.branch);
    for (const n of [3, 4, 5]) r.g('worktree', 'add', '-q', '--detach', wt(n), r.branch);
    fs.writeFileSync(path.join(wt(0), '.env'), 'SECRET=1\n'); // ignored only
    fs.writeFileSync(path.join(wt(1), '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(wt(1), 'scratch.txt'), 'untracked work\n'); // ignored and untracked
    const state = (dir) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'active-task.json'), '{}'); };
    state(path.join(wt(2), '.playbook')); // the playbook's own state: not user content
    state(path.join(wt(6), '.playbook-foo')); // only the exact .playbook/ at the root is exempt
    state(path.join(wt(7), 'sub', '.playbook'));
    const tip = (n, msg) => {
      execFileSync('git', ['commit', '-q', '--allow-empty', '-m', msg], { cwd: wt(n) });
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt(n) }).toString().trim();
    };
    tip(3, 'lost work'); // failed, detached, unmerged
    r.g('branch', 'keep', tip(4, 'kept work')); // done, detached, its sha held by a branch
    const loose = tip(5, 'loose work'); // done, detached, its recorded sha held by no branch
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep\n');
    const file = path.join(r.d, '.playbook', 'state.json');
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(st.features.f.tasks, {
      A: { status: 'done', worktree: wt(0), branch: 'w0' },
      B: { status: 'failed', worktree: wt(1), branch: 'w1' },
      C: { status: 'done', worktree: wt(2), branch: 'w2' },
      D: { status: 'failed', worktree: wt(3) },
      E: { status: 'done', worktree: wt(4), sha: r.g('rev-parse', 'keep') },
      F: { status: 'done', worktree: wt(5), sha: loose },
      G: { status: 'done', worktree: wt(6), branch: 'w6' },
      H: { status: 'done', worktree: wt(7), branch: 'w7' },
      M: { status: 'done', worktree: r.d, branch: r.branch },
      O: { status: 'done', worktree: outside },
    });
    fs.writeFileSync(file, JSON.stringify(st));

    let c = run(r.d, 'worktrees', 'prune');
    assert.strictEqual(c.code, 0, c.err);
    assert.match(c.out, /skip f A \(done\).*ignored files[^\n]*\n!! \.env/);
    assert.match(c.out, /skip f B \(failed\).*uncommitted changes:\n\?\? scratch\.txt/);
    assert.match(c.out, /removed f C/);
    assert.match(c.out, /skip f D \(failed\).*commits on a detached HEAD/);
    assert.match(c.out, /removed f E/);
    assert.match(c.out, /skip f F \(done\).*commits on a detached HEAD/);
    assert.match(c.out, /skip f G \(done\).*ignored files[^\n]*\n!! \.playbook-foo\//);
    assert.match(c.out, /skip f H \(done\).*ignored files[^\n]*\n!! sub\//);
    assert.doesNotMatch(c.out, /f [MO] /);
    assert.match(c.out, /2 removed, 6 skipped/);
    assert.ok(fs.existsSync(path.join(wt(0), '.env')));

    c = run(r.d, 'worktrees', 'prune', '--force');
    assert.strictEqual(c.code, 0, c.err);
    assert.match(c.out, /removed f A/);
    assert.match(c.out, /3 removed, 3 skipped/);
    assert.ok(!fs.existsSync(wt(0)));
    assert.ok(fs.existsSync(path.join(wt(1), 'scratch.txt')), '--force never removes a dirty worktree');
    assert.ok(fs.existsSync(wt(3)), '--force never drops unmerged commits');
    assert.ok(fs.existsSync(wt(5)), 'a recorded sha that no branch holds saves nothing');
    assert.ok(fs.existsSync(path.join(r.d, 'a.txt')), 'the main checkout stays');
    assert.ok(fs.existsSync(path.join(outside, 'keep.txt')), 'a path outside the repo is left alone');
  } finally {
    for (const n of [0, 1, 2, 3, 4, 5, 6, 7]) {
      try { r.g('worktree', 'remove', '--force', wt(n)); } catch { /* gone */ }
      clean(wt(n));
    }
    clean(outside);
    clean(r.d);
  }
});

test('the headless relay refuses release and worktrees', () => {
  const relay = require('../lib/relay');
  assert.match(relay.refusal(['release']), /shell command/);
  assert.match(relay.refusal(['worktrees', 'prune']), /shell command/);
});
