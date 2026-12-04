'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const tasks = require('../lib/tasks');
const { main } = require('../bin/playbook');

const run = (cwd, ...argv) => {
  let out = ''; let err = '';
  const code = main(['node', 'playbook', ...argv], { cwd, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
  return { code, out, err };
};

const TASKS = (proof = 'node test/one.test.js') => '# Tasks\n\n```yaml\n- id: T0\n  title: Boot\n  covers: [R1]\n  owns: [test/**]\n  proof: node -e "0"\n  kind: bootstrap\n'
  + `- id: T1\n  title: One\n  depends_on: [T0]\n  owns: [src/one.js, test/one.test.js]\n  tests: [test/one.test.js]\n  proof: ${proof}\n` + '```\n';

// The test fails until src/one.js exports one() returning 1, and names its own file when it does.
const TEST = "const assert = require('assert');\nlet m = null;\ntry { m = require('../src/one.js'); } catch { m = null; }\nassert.strictEqual(m && m.one(), 1, 'one.test.js: one() must return 1');\n";

function setup({ tdd = 'strict', proof } = {}) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-tdd-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  g('add', '.'); g('commit', '-q', '-m', 'init');
  assert.strictEqual(run(d, 'init', 'f').code, 0);
  const dir = path.join(d, 'docs', 'playbook', 'f');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'tasks.md'), TASKS(proof));
  fs.writeFileSync(path.join(dir, 'spec.md'), '- R1 thing\n');
  if (tdd) assert.strictEqual(run(d, 'config', 'set', 'tdd', tdd).code, 0);
  assert.strictEqual(run(d, 'tasks', 'validate').code, 0);
  const wt = d + '-wt';
  g('worktree', 'add', '-q', '-b', 'playbook/f-t1', wt);
  assert.strictEqual(run(wt, 'task', 'start', 'T1').code, 0);
  const put = (p, text) => { fs.mkdirSync(path.dirname(path.join(wt, p)), { recursive: true }); fs.writeFileSync(path.join(wt, p), text); };
  const done = () => {
    try { execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: d, stdio: 'ignore' }); } catch { /* ignore */ }
    fs.rmSync(d, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  };
  return { d, wt, put, done };
}

const GREEN = 'module.exports = { one: () => 1 };\n';

test('validate in strict: every task names owned test files, not globs', () => {
  const T = (id, o = {}) => ({ id, title: id, covers: [], depends_on: id === 'T0' ? [] : ['T0'], owns: ['src/a.js', 'test/a.test.js'], shared: [], tests: ['test/a.test.js'], proof: 'p', kind: 'task', ...o });
  const msgs = (ts) => tasks.validate(ts, [], { tdd: 'strict' }).map((e) => e.msg).join('\n');
  assert.strictEqual(msgs([T('T0', { kind: 'bootstrap', tests: [] }), T('T1')]), '');
  assert.match(msgs([T('T0', { kind: 'bootstrap' }), T('T1', { tests: [] })]), /T1 must name its test file\(s\) in "tests"/);
  assert.match(msgs([T('T0', { kind: 'bootstrap' }), T('T1', { tests: ['test/*.js'] })]), /must be a file path, not a glob/);
  assert.match(msgs([T('T0', { kind: 'bootstrap' }), T('T1', { tests: ['test/b.test.js'] })]), /test test\/b\.test\.js is not in owns/);
  // Other modes do not ask for tests.
  assert.deepStrictEqual(tasks.validate([T('T0', { kind: 'bootstrap' }), T('T1', { tests: [] })], [], { tdd: 'bugfix' }), []);
  assert.deepStrictEqual(tasks.parse('```yaml\n- id: T1\n  tests: [test/a.test.js]\n```\n').tasks[0].tests, ['test/a.test.js']);
});

test('strict: red, then green with the same test, passes task check', () => {
  const s = setup();
  try {
    s.put('test/one.test.js', TEST);
    const red = run(s.wt, 'proof', '--red');
    assert.strictEqual(red.code, 0, red.err);
    assert.match(red.out, /task T1: red recorded/);
    s.put('src/one.js', GREEN);
    assert.strictEqual(run(s.wt, 'proof').code, 0);
    const c = run(s.d, 'task', 'check', 'T1');
    assert.strictEqual(c.code, 0, c.err);
    assert.strictEqual(run(s.d, 'progress').code, 0);
    const md = fs.readFileSync(path.join(s.d, 'docs', 'playbook', 'f', 'progress.md'), 'utf8');
    assert.match(md, /\| red \(UTC\) \| green \(UTC\) \|/);
    assert.match(md, /\| T1 \| One \|.*\| \d{4}-\d\d-\d\d \d\d:\d\d:\d\d \| \d{4}-\d\d-\d\d \d\d:\d\d:\d\d \|/);
    assert.match(md, /\| T0 \| Boot \|.*\| - \| - \|/);
    const a = JSON.parse(fs.readFileSync(path.join(s.wt, '.playbook', 'active-task.json'), 'utf8'));
    assert.strictEqual(a.tdd, 'strict');
    assert.strictEqual(a.proofs[0].red, true);
    assert.strictEqual(a.proofs[0].testsHash, a.proofs[1].testsHash);
  } finally { s.done(); }
});

test('strict: a green run with no red run before it fails task check', () => {
  const s = setup();
  try {
    s.put('test/one.test.js', TEST);
    s.put('src/one.js', GREEN);
    assert.strictEqual(run(s.wt, 'proof').code, 0);
    assert.strictEqual(run(s.wt, 'proof', '--red').code, 1, 'a passing test is not red');
    const c = run(s.d, 'task', 'check', 'T1');
    assert.strictEqual(c.code, 1);
    assert.match(c.err, /no red run before the green one/);
  } finally { s.done(); }
});

test('strict: a changed test between red and green fails task check', () => {
  const s = setup();
  try {
    s.put('test/one.test.js', TEST);
    assert.strictEqual(run(s.wt, 'proof', '--red').code, 0);
    s.put('test/one.test.js', "require('assert');\n// weakened\n");
    s.put('src/one.js', GREEN);
    assert.strictEqual(run(s.wt, 'proof').code, 0);
    const c = run(s.d, 'task', 'check', 'T1');
    assert.strictEqual(c.code, 1);
    assert.match(c.err, /tests changed between the red run and the green run/);
  } finally { s.done(); }
});

test('a crash is not a red run', () => {
  const s = setup({ proof: 'node -e "process.exit(1)"' });
  try {
    s.put('test/one.test.js', TEST);
    const r = run(s.wt, 'proof', '--red');
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /not recorded as red: the output does not name the test/);
    const a = JSON.parse(fs.readFileSync(path.join(s.wt, '.playbook', 'active-task.json'), 'utf8'));
    assert.deepStrictEqual(a.proofs, [], 'nothing is recorded');
  } finally { s.done(); }
  const t = setup({ proof: 'definitely-not-a-command-xyz' });
  try {
    t.put('test/one.test.js', TEST);
    assert.match(run(t.wt, 'proof', '--red').err, /not recorded as red/);
  } finally { t.done(); }
});

test('bugfix (the default) and off: task check is unchanged; config refuses other modes', () => {
  for (const tdd of [null, 'off']) {
    const s = setup({ tdd });
    try {
      s.put('test/one.test.js', TEST);
      s.put('src/one.js', GREEN);
      assert.strictEqual(run(s.wt, 'proof').code, 0);
      assert.strictEqual(run(s.d, 'task', 'check', 'T1').code, 0, String(tdd));
      if (tdd === 'off') assert.strictEqual(run(s.d, 'config', 'set', 'tdd', 'loose').code, 1);
    } finally { s.done(); }
  }
});

test('review fixes: a missing or directory test never matches; paths stay inside; task add needs --tests in strict', () => {
  // The named test is never written; another file fails and prints its name.
  const s = setup({ proof: 'node -e "console.log(\'one.test.js\'); process.exit(1)"' });
  try {
    let r = run(s.wt, 'proof', '--red');
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /a named test is missing or not a file inside the worktree/);
    fs.mkdirSync(path.join(s.wt, 'test', 'one.test.js'), { recursive: true });
    assert.match(run(s.wt, 'proof', '--red').err, /missing or not a file/);
    const a = JSON.parse(fs.readFileSync(path.join(s.wt, '.playbook', 'active-task.json'), 'utf8'));
    assert.deepStrictEqual(a.proofs, [], 'a rejected red records nothing');
    r = run(s.d, 'task', 'add', 'X1', '--owns', 'src/x.js,test/x.test.js', '--proof', 'true', '--depends', 'T1');
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /X1 must name its test file\(s\).*pass --tests/);
    r = run(s.d, 'task', 'add', 'X1', '--owns', 'src/x.js,test/x.test.js', '--proof', 'true', '--depends', 'T1', '--tests', 'test/x.test.js');
    assert.strictEqual(r.code, 0, r.err);
  } finally { s.done(); }
  const T = (o) => ({ id: 'T1', title: 'T1', covers: [], depends_on: ['T0'], owns: ['test/**', '**'], shared: [], tests: ['test/a.test.js'], proof: 'p', kind: 'task', ...o });
  const B = { id: 'T0', title: 'T0', covers: [], depends_on: [], owns: [], shared: [], tests: [], proof: 'p', kind: 'bootstrap' };
  for (const bad of ['../x.test.js', '/abs/x.test.js', 'C:/x.test.js', ['test', 'a.test.js'].join(String.fromCharCode(92))]) {
    assert.match(tasks.validate([B, T({ tests: [bad] })], [], { tdd: 'strict' }).map((e) => e.msg).join('\n'), /relative path with forward slashes/, bad);
  }
});

test('H3 in strict: implementation edits wait for a red run; tests are free', () => {
  const guards = require('../lib/guards');
  const a = { id: 'T1', kind: 'task', tdd: 'strict', owns: ['src/**', 'test/one.test.js'], shared: ['docs/x.md'], tests: ['test/one.test.js'], proofs: [] };
  const edit = (p, t = a) => guards.decideTestEdit({ relWt: p, activeTask: t });
  assert.strictEqual(edit('test/one.test.js'), null);
  assert.strictEqual(edit('TEST\\One.test.js'), null);
  assert.match(edit('src/one.js'), /write the tests first \(tdd strict\).*proof --red/);
  assert.match(edit('docs/x.md'), /write the tests first/);
  assert.strictEqual(edit('other/x.js'), null, 'outside owns is left to H2');
  assert.match(edit('src/one.js', { ...a, proofs: [{ exit: 0 }] }), /write the tests first/, 'a green run is not a red run');
  assert.strictEqual(edit('src/one.js', { ...a, proofs: [{ exit: 1, red: true }] }), null);
  for (const tdd of ['bugfix', 'off']) assert.strictEqual(edit('src/one.js', { ...a, tdd }), null, tdd);
  assert.strictEqual(edit('src/one.js', { ...a, tests: [] }), null, 'a task with no named tests is not held');
});

test('tasks coverage: maps each requirement to tests; an untested one fails in strict only', () => {
  const s = setup();
  try {
    const dir = path.join(s.d, 'docs', 'playbook', 'f');
    fs.writeFileSync(path.join(dir, 'spec.md'), '- R1 thing\n- R2 other\n- R3 third\n');
    fs.writeFileSync(path.join(dir, 'tasks.md'), TASKS().replace('  depends_on: [T0]\n', '  covers: [R1, R2]\n  depends_on: [T0]\n').replace('  covers: [R1]\n', '  covers: [R2, R3]\n'));
    let r = run(s.d, 'tasks', 'coverage');
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /^R1: T1 -> test\/one\.test\.js$/m);
    assert.match(r.out, /^R2: T0, T1 -> test\/one\.test\.js$/m);
    assert.match(r.out, /^R3: T0 -> untested$/m);
    assert.match(r.out, /coverage: 2 of 3 requirements have a test; untested: R3/);
    assert.match(r.err, /requirement R3 has no test \(tdd strict\)/);
    r = run(s.d, 'tasks', 'coverage', '--json');
    const j = JSON.parse(r.out);
    assert.deepStrictEqual(j.untested, ['R3']);
    assert.deepStrictEqual(j.requirements[0], { id: 'R1', tasks: ['T1'], tests: ['test/one.test.js'] });
    assert.strictEqual(run(s.d, 'config', 'set', 'tdd', 'bugfix').code, 0);
    r = run(s.d, 'tasks', 'coverage');
    assert.strictEqual(r.code, 0, 'outside strict an untested requirement is reported, not an error');
    assert.match(r.out, /untested: R3/);
  } finally { s.done(); }
});
