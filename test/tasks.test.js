'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const tasks = require('../lib/tasks');
const { main } = require('../bin/playbook');

const T = (id, o = {}) => ({
  id, title: id, covers: [], depends_on: [], owns: ['test/' + id + '/**'], shared: [], proof: 'true', kind: 'task', ...o,
});
const msgs = (errs) => errs.map((e) => e.msg).join('\n');

test('parse reads the first yaml block with file line numbers', () => {
  const md = '# T\n\n```yaml\n- id: T0\n  title: Boot\n  covers: [R1, R2]\n  owns: [test/**]\n  proof: npm test\n  kind: bootstrap\n- id: T1\n  depends_on: [T0]\n```\n';
  const r = tasks.parse(md);
  assert.deepStrictEqual(r.errors, []);
  assert.strictEqual(r.tasks.length, 2);
  assert.deepStrictEqual(r.tasks[0].covers, ['R1', 'R2']);
  assert.strictEqual(r.tasks[0].kind, 'bootstrap');
  assert.deepStrictEqual(r.tasks[1].depends_on, ['T0']);
  assert.strictEqual(r.tasks[1].line, 10);
});

test('parse: no yaml block', () => {
  assert.deepStrictEqual(tasks.parse('# nothing\n').errors, [{ line: 1, msg: 'no yaml task block found' }]);
});

test('parse: entry missing id is line numbered', () => {
  const r = tasks.parse(['x', '```yaml', '- id: T0', '  proof: p', '- title: no id', '  proof: p', '```', ''].join('\n'));
  assert.deepStrictEqual(r.errors, [{ line: 5, msg: 'task entry is missing "id"' }]);
});

test('parse: yaml syntax error gets file line', () => {
  const r = tasks.parse('a\nb\n```yaml\n- id: T0\n  bad line\n```\n');
  assert.strictEqual(r.errors.length, 1);
  assert.strictEqual(r.errors[0].line, 5);
});

test('requirementIds', () => {
  const ids = tasks.requirementIds('# Spec\n- R1 a\n* **R2** b\n## R3 c\ntext R9\n  R4 x\n');
  assert.deepStrictEqual(ids, ['R1', 'R2', 'R3', 'R4']);
});

test('validate: ok baseline and uncovered requirement', () => {
  const ts = [T('T0', { kind: 'bootstrap', covers: ['R1'] })];
  assert.deepStrictEqual(tasks.validate(ts, ['R1']), []);
  assert.match(msgs(tasks.validate(ts, ['R1', 'R2'])), /R2/);
});

test('validate: duplicate ids, missing deps, missing proof, no test glob, no T0', () => {
  const dup = tasks.validate([T('T0'), T('T0')], []);
  assert.match(msgs(dup), /duplicate task id T0/);
  assert.match(msgs(tasks.validate([T('T0'), T('T1', { depends_on: ['T9'] })], [])), /T1.*T9/);
  assert.match(msgs(tasks.validate([T('T0', { proof: null })], [])), /T0.*proof/);
  assert.match(msgs(tasks.validate([T('T0', { owns: ['src/**'] })], [])), /T0.*test/);
  assert.deepStrictEqual(tasks.validate([T('T0', { owns: ['src/**'], kind: 'bootstrap' })], []), []);
  assert.match(msgs(tasks.validate([T('T1')], [])), /T0/);
});

test('validate: cycle message names the cycle', () => {
  const ts = [T('T0'), T('T2', { depends_on: ['T3'] }), T('T3', { depends_on: ['T2'] })];
  assert.match(msgs(tasks.validate(ts, [])), /T2 -> T3 -> T2/);
});

test('validate: overlapping owns', () => {
  const a = T('T1', { owns: ['src/**', 'test/a/**'] });
  const b = T('T2', { owns: ['src/api/**', 'test/b/**'] });
  const m = msgs(tasks.validate([T('T0'), a, b], []));
  assert.match(m, /T1/);
  assert.match(m, /T2/);
  assert.match(m, /overlap/);
  // dependent tasks may overlap, even transitively
  const c = { ...b, depends_on: ['T9'] };
  const mid = T('T9', { depends_on: ['T1'] });
  assert.deepStrictEqual(tasks.validate([T('T0'), a, mid, c], []), []);
});

test('waves and nextWave', () => {
  const ts = [T('T0'), T('T1', { depends_on: ['T0'] }), T('T2', { depends_on: ['T0'] }), T('T3', { depends_on: ['T1', 'T2'] })];
  assert.deepStrictEqual(tasks.waves(ts, {}), [['T0'], ['T1', 'T2'], ['T3']]);
  assert.deepStrictEqual(tasks.nextWave(ts, {}, 3), ['T0']);
  const st = { T0: { status: 'done' } };
  assert.deepStrictEqual(tasks.nextWave(ts, st, 3), ['T1', 'T2']);
  assert.deepStrictEqual(tasks.nextWave(ts, st, 1), ['T1']);
  st.T1 = { status: 'failed', attempts: 2 };
  st.T2 = { status: 'failed', attempts: 1 };
  assert.deepStrictEqual(tasks.nextWave(ts, st, 3), ['T2']);
  assert.deepStrictEqual(tasks.nextWave(ts, { T0: 'done', T1: 'in-progress' }, 3), ['T2']);
});

// ---- CLI ----
function repo() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-tasks-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  g('add', '.'); g('commit', '-q', '-m', 'init');
  return d;
}
function run(cwd, ...argv) {
  let out = ''; let err = '';
  const code = main(['node', 'playbook', ...argv], {
    cwd, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
  });
  return { code, out, err };
}
const stateOf = (d) => JSON.parse(fs.readFileSync(path.join(d, '.playbook', 'state.json'), 'utf8'));
function setup(tasksMd, spec = '- R1 thing\n') {
  const d = repo();
  assert.strictEqual(run(d, 'init', 'f').code, 0);
  const dir = path.join(d, 'docs', 'playbook', 'f');
  fs.mkdirSync(dir, { recursive: true });
  if (tasksMd !== null) fs.writeFileSync(path.join(dir, 'tasks.md'), tasksMd);
  fs.writeFileSync(path.join(dir, 'spec.md'), spec);
  return d;
}
const GOOD = '# Tasks\n\n```yaml\n- id: T0\n  title: Boot\n  covers: [R1]\n  owns: [test/**]\n  proof: node -e "process.exit(0)"\n  kind: bootstrap\n- id: T1\n  title: One\n  depends_on: [T0]\n  owns: [src/one.js, test/one.test.js]\n  proof: node -e "process.exit(3)"\n```\n';
const clean = (d) => fs.rmSync(d, { recursive: true, force: true });
const rmWt = (d, wt) => {
  try { execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: d, stdio: 'ignore' }); } catch { /* ignore */ }
  clean(d);
};

test('tasks validate: ok seeds state', () => {
  const d = setup(GOOD);
  try {
    const r = run(d, 'tasks', 'validate');
    assert.strictEqual(r.code, 0, r.err);
    assert.strictEqual(r.out, 'tasks: ok (2 tasks, 2 waves)\n');
    assert.deepStrictEqual(stateOf(d).features.f.tasks, { T0: { status: 'todo', attempts: 0 }, T1: { status: 'todo', attempts: 0 } });
  } finally { clean(d); }
});

test('tasks validate: no yaml block -> tasks.md:1 and exit 1', () => {
  const d = setup('# nothing here\n');
  try {
    const r = run(d, 'tasks', 'validate');
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /tasks\.md:1: no yaml task block found/);
    assert.ok(!/at .*\.js:\d+/.test(r.err));
  } finally { clean(d); }
});

test('tasks validate: malformed entry is line numbered', () => {
  const d = setup('a\n```yaml\n- id: T0\n  owns: [test/**]\n  proof: p\n  kind: bootstrap\n- title: x\n```\n');
  try {
    const r = run(d, 'tasks', 'validate');
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /tasks\.md:7: task entry is missing "id"/);
  } finally { clean(d); }
});

test('tasks validate: validation error without line', () => {
  const d = setup(GOOD, '- R1 a\n- R2 b\n');
  try {
    const r = run(d, 'tasks', 'validate');
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /^tasks\.md: .*R2/m);
  } finally { clean(d); }
});

test('waves, waves --json, --next --limit', () => {
  const d = setup(GOOD);
  try {
    assert.strictEqual(run(d, 'waves').out, 'wave 1: T0\nwave 2: T1\n');
    assert.strictEqual(run(d, 'waves', '--json').out.trim(), '[["T0"],["T1"]]');
    assert.strictEqual(run(d, 'waves', '--next', '--json').out.trim(), '["T0"]');
    run(d, 'task', 'set', 'T0', 'done');
    assert.strictEqual(run(d, 'waves', '--next', '--limit', '1', '--json').out.trim(), '["T1"]');
  } finally { clean(d); }
});

test('task set / add / progress', () => {
  const d = setup(GOOD);
  try {
    let r = run(d, 'task', 'set', 'T1', 'dispatched', '--branch', 'b1', '--worktree', 'w1', '--sha', 'abc');
    assert.strictEqual(r.code, 0, r.err);
    const t = stateOf(d).features.f.tasks.T1;
    assert.strictEqual(t.status, 'dispatched');
    assert.strictEqual(t.branch, 'b1');
    assert.strictEqual(t.worktree, 'w1');
    assert.strictEqual(t.sha, 'abc');
    assert.ok(t.dispatchedAt);
    run(d, 'task', 'set', 'T1', 'failed');
    run(d, 'task', 'set', 'T1', 'failed');
    assert.strictEqual(stateOf(d).features.f.tasks.T1.attempts, 2);
    assert.strictEqual(run(d, 'task', 'set', 'T1', 'bogus').code, 1);
    assert.strictEqual(run(d, 'task', 'set', 'T9', 'done').code, 1);
    r = run(d, 'task', 'add', 'X1', '--title', 'Extra', '--owns', 'src/x.js,test/x.test.js', '--proof', 'true', '--depends', 'T0');
    assert.strictEqual(r.code, 0, r.err);
    const ex = stateOf(d).features.f.extraTasks;
    assert.strictEqual(ex[0].id, 'X1');
    assert.deepStrictEqual(ex[0].owns, ['src/x.js', 'test/x.test.js']);
    assert.deepStrictEqual(ex[0].depends_on, ['T0']);
    assert.strictEqual(run(d, 'task', 'add', 'X1', '--proof', 'true', '--owns', 'a').code, 1);
    assert.strictEqual(run(d, 'waves', '--json').out.trim(), '[["T0"],["T1","X1"]]');
    r = run(d, 'progress');
    assert.strictEqual(r.code, 0, r.err);
    const md = fs.readFileSync(path.join(d, 'docs', 'playbook', 'f', 'progress.md'), 'utf8');
    assert.match(md, /\| T1 \| One \| failed \|/);
    assert.match(md, /\| X1 \| Extra \| todo \|/);
  } finally { clean(d); }
});

test('task start/lock-tests/proof/check in a worktree', () => {
  const d = setup(GOOD);
  const wt = d + '-wt';
  try {
    assert.strictEqual(run(d, 'tasks', 'validate').code, 0);
    assert.match(run(d, 'task', 'start', 'T0').err, /must run inside a builder worktree/);
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'playbook/f-t0', wt], { cwd: d, stdio: 'ignore' });
    assert.strictEqual(run(wt, 'proof').code, 1); // no active task
    const r = run(wt, 'task', 'start', 'T0');
    assert.strictEqual(r.code, 0, r.err);
    const at = path.join(wt, '.playbook', 'active-task.json');
    const a = JSON.parse(fs.readFileSync(at, 'utf8'));
    assert.strictEqual(a.id, 'T0');
    assert.deepStrictEqual(a.lockedTests, []);
    assert.strictEqual(a.lastEditAt, null);
    assert.deepStrictEqual(a.proofs, []);
    assert.ok(a.startedAt);
    const t = stateOf(d).features.f.tasks.T0;
    assert.strictEqual(t.status, 'in-progress');
    assert.strictEqual(t.branch, 'playbook/f-t0');
    assert.strictEqual(path.resolve(t.worktree), path.resolve(wt));

    assert.strictEqual(run(wt, 'task', 'lock-tests', 'test/a.test.js', path.join(wt, 'test', 'b.test.js')).code, 0);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(at, 'utf8')).lockedTests, ['test/a.test.js', 'test/b.test.js']);

    assert.match(run(d, 'task', 'check', 'T0').err, /no proof run/);
    const p = run(wt, 'proof');
    assert.strictEqual(p.code, 0, p.err);
    assert.strictEqual(JSON.parse(fs.readFileSync(at, 'utf8')).proofs.length, 1);
    assert.strictEqual(stateOf(d).features.f.tasks.T0.proofs[0].exit, 0);
    let c = run(d, 'task', 'check', 'T0');
    assert.strictEqual(c.code, 0, c.err);
    assert.match(c.out, /task T0: proof passed/);

    // edited after the proof
    const j = JSON.parse(fs.readFileSync(at, 'utf8'));
    j.lastEditAt = new Date(Date.now() + 60000).toISOString();
    fs.writeFileSync(at, JSON.stringify(j));
    c = run(d, 'task', 'check', 'T0');
    assert.strictEqual(c.code, 1);
    assert.match(c.err, /edited after last proof/);

    // failing proof
    j.lastEditAt = null;
    j.proof = 'node -e "process.exit(3)"';
    fs.writeFileSync(at, JSON.stringify(j));
    assert.strictEqual(run(wt, 'proof').code, 3);
    c = run(d, 'task', 'check', 'T0');
    assert.strictEqual(c.code, 1);
    assert.match(c.err, /last proof failed \(exit 3\)/);
  } finally { rmWt(d, wt); }
});

test('proof output is forwarded to the provided streams', () => {
  const d = setup(GOOD);
  const wt = d + '-wt2';
  try {
    run(d, 'tasks', 'validate');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'b2', wt], { cwd: d, stdio: 'ignore' });
    run(wt, 'task', 'start', 'T0');
    const at = path.join(wt, '.playbook', 'active-task.json');
    const j = JSON.parse(fs.readFileSync(at, 'utf8'));
    j.proof = 'node -e "console.log(1234);console.error(5678)"';
    fs.writeFileSync(at, JSON.stringify(j));
    const r = run(wt, 'proof');
    assert.match(r.out, /1234/);
    assert.match(r.err, /5678/);
  } finally { rmWt(d, wt); }
});

test('proof: an edit during the run counts as edited after the proof', () => {
  const d = setup(GOOD);
  const wt = d + '-wt3';
  try {
    run(d, 'tasks', 'validate');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'b3', wt], { cwd: d, stdio: 'ignore' });
    run(wt, 'task', 'start', 'T0');
    const at = path.join(wt, '.playbook', 'active-task.json');
    const j = JSON.parse(fs.readFileSync(at, 'utf8'));
    j.proof = 'node -e "const fs=require(\'fs\');const f=\'.playbook/active-task.json\';const a=JSON.parse(fs.readFileSync(f,\'utf8\'));a.lastEditAt=new Date().toISOString();fs.writeFileSync(f,JSON.stringify(a))"';
    fs.writeFileSync(at, JSON.stringify(j));
    assert.strictEqual(run(wt, 'proof').code, 0);
    const c = run(d, 'task', 'check', 'T0');
    assert.strictEqual(c.code, 1);
    assert.match(c.err, /edited after last proof/);
  } finally { rmWt(d, wt); }
});

test('validate: glob overlap is conservative', () => {
  const ov = (x, y) => {
    const m = msgs(tasks.validate([T('T0'), T('T1', { owns: [x, 'test/a/**'] }), T('T2', { owns: [y, 'test/b/**'] })], []));
    return /overlap/.test(m);
  };
  assert.ok(ov('src/**/*.js', 'src/api/**'));
  assert.ok(ov('src/components/**', 'src/**/Button.js'));
  assert.ok(ov('src/api', 'src/api/**'));
  assert.ok(ov('src/a*.js', 'src/*b.js'));
  assert.ok(!ov('src/api/**', 'src/ui/**'));
  assert.ok(!ov('package.json', 'src/**'));
});

test('parse: non-list yaml block is an error', () => {
  const yaml = require('../lib/yaml-lite');
  const orig = yaml.parse;
  yaml.parse = () => null;
  try {
    const r = tasks.parse(['x', '```yaml', '- id: T0', '```', ''].join('\n'));
    assert.deepStrictEqual(r.errors, [{ line: 3, msg: 'yaml task block must be a list' }]);
  } finally { yaml.parse = orig; }
});

// ---- task scope (commits must stay inside owns + shared) ----
const SCOPE_MD = '# Tasks\n\n```yaml\n- id: T1\n  title: One\n  covers: [R1]\n  owns: ["src/one/**", "test/one.test.js"]\n  shared: ["src/index.js"]\n  proof: node -e "process.exit(0)"\n```\n';
function scopeRepo(files) {
  const d = setup(SCOPE_MD);
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  g('add', '-A'); g('commit', '-q', '-m', 'docs');
  const base = g('rev-parse', 'HEAD');
  g('switch', '-q', '-c', 'wt');
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), 'x\n');
  }
  g('add', '-A'); g('commit', '-q', '-m', 'work');
  g('switch', '-q', '-');
  return { d, base };
}

test('task scope: owned and shared paths only -> exit 0', () => {
  const { d, base } = scopeRepo(['src/one/a.js', 'test/one.test.js', 'src/index.js']);
  try {
    const r = run(d, 'task', 'scope', 'T1', '--base', base, '--branch', 'wt');
    assert.strictEqual(r.code, 0, r.err);
    assert.strictEqual(r.out, 'task T1: scope ok (3 files)\n');
  } finally { clean(d); }
});

test('task scope: a path outside owns + shared -> exit 1 listing it', () => {
  const { d, base } = scopeRepo(['src/one/a.js', 'src/two.js', 'package.json']);
  try {
    const r = run(d, 'task', 'scope', 'T1', '--base', base, '--branch', 'wt');
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /task T1: 2 path\(s\) outside owns and shared/);
    assert.match(r.err, /^ {2}src\/two\.js$/m);
    assert.match(r.err, /^ {2}package\.json$/m);
    assert.doesNotMatch(r.err, /src\/one\/a\.js/);
  } finally { clean(d); }
});

test('task scope: needs --base and --branch', () => {
  const { d } = scopeRepo(['src/one/a.js']);
  try {
    const r = run(d, 'task', 'scope', 'T1');
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /--base <sha> --branch <b>/);
  } finally { clean(d); }
});

// ---- final review fixes ----
test('task add: overlapping owns with a not-done task needs --depends', () => {
  const d = setup(GOOD);
  try {
    assert.strictEqual(run(d, 'tasks', 'validate').code, 0);
    let r = run(d, 'task', 'add', 'F1', '--owns', 'src/one.js,test/f1.test.js', '--proof', 'true');
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /task F1 owns src\/one\.js, which overlaps task T1 \(src\/one\.js\); add --depends T1/);
    assert.strictEqual(stateOf(d).features.f.extraTasks.length, 0);
    // T0 owns test/** too; depending on T1 (which depends on T0) covers both
    r = run(d, 'task', 'add', 'F1', '--owns', 'src/one.js,test/f1.test.js', '--proof', 'true', '--depends', 'T1');
    assert.strictEqual(r.code, 0, r.err);
    // a second fix touching the same file must depend on the first
    r = run(d, 'task', 'add', 'F2', '--owns', 'src/one.js,test/f2.test.js', '--proof', 'true', '--depends', 'T1');
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /overlaps task F1/);
    assert.strictEqual(run(d, 'task', 'add', 'F2', '--owns', 'src/one.js,test/f2.test.js', '--proof', 'true', '--depends', 'F1').code, 0);
    // done tasks no longer conflict
    run(d, 'task', 'set', 'T0', 'done');
    run(d, 'task', 'set', 'T1', 'done');
    run(d, 'task', 'set', 'F1', 'done');
    run(d, 'task', 'set', 'F2', 'done');
    assert.strictEqual(run(d, 'task', 'add', 'F3', '--owns', 'src/one.js,test/f3.test.js', '--proof', 'true').code, 0);
  } finally { clean(d); }
});

test('tasks validate after a reopen: changed definitions go back to todo', () => {
  const d = setup(GOOD);
  try {
    assert.strictEqual(run(d, 'tasks', 'validate').code, 0);
    run(d, 'task', 'set', 'T0', 'done');
    run(d, 'task', 'set', 'T1', 'done');
    const file = path.join(d, 'docs', 'playbook', 'f', 'tasks.md');
    fs.writeFileSync(file, GOOD.replace('owns: [src/one.js, test/one.test.js]', 'owns: [src/one.js, src/two.js, test/one.test.js]'));
    const r = run(d, 'tasks', 'validate');
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /task T1: definition changed; reset to todo \(was done\)/);
    const t = stateOf(d).features.f.tasks;
    assert.strictEqual(t.T1.status, 'todo');
    assert.strictEqual(t.T0.status, 'done');
    // unchanged on a second run
    const again = run(d, 'tasks', 'validate');
    assert.doesNotMatch(again.out, /reset/);
    assert.strictEqual(stateOf(d).features.f.tasks.T0.status, 'done');
  } finally { clean(d); }
});

test('on macOS overlap detection sees owns that differ only in case', () => {
  const tasksLib = require('../lib/tasks');
  const a = { id: 'T1', owns: ['Src/Api/**'], depends_on: [] };
  const b = { id: 'T2', owns: ['src/api/x.js'], depends_on: [] };
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    assert.strictEqual(tasksLib.conflicts(a, [a, b], {}).length, 1);
    Object.defineProperty(process, 'platform', { value: 'linux' });
    assert.strictEqual(tasksLib.conflicts(a, [a, b], {}).length, 0);
  } finally { Object.defineProperty(process, 'platform', real); }
});

test('Claude and Codex racing to start a task get one owner and one active file', async () => {
  const d = setup(GOOD);
  const wts = ['claude', 'codex'].map(name => d + '-' + name);
  try {
    for (const wt of wts) {
      execFileSync('git', ['worktree', 'add', '-q', '--detach', wt], { cwd: d });
    }
    assert.equal(run(d, 'task', 'set', 'T0', 'dispatched').code, 0);
    const start = require('node:util').promisify(require('node:child_process').execFile);
    const results = await Promise.allSettled(wts.map(cwd =>
      start(process.execPath, [require.resolve('../bin/playbook'), 'task', 'start', 'T0'], { cwd })));
    const owner = results.findIndex(r => r.status === 'fulfilled');
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.match(results[1 - owner].reason.stderr, /already claimed/);
    assert.equal(path.resolve(stateOf(d).features.f.tasks.T0.worktree), path.resolve(wts[owner]));
    const inspect = path.resolve(__dirname, '../adapters/codex/mint-playbook/inspect.js');
    const snapshot = cwd => JSON.parse(execFileSync(process.execPath, [inspect, 'f'], { cwd }));
    const before = stateOf(d);
    const report = snapshot(wts[1 - owner]);
    assert.deepEqual(report, snapshot(d));
    assert.equal(report.owners.length, 1);
    assert.equal(report.owners[0].id, 'T0');
    assert.equal(path.resolve(report.owners[0].worktree), path.resolve(wts[owner]));
    assert.deepEqual(stateOf(d), before);
    const active = wt => path.join(wt, '.playbook', 'active-task.json');
    assert.ok(!fs.existsSync(active(wts[1 - owner])));
    const original = fs.readFileSync(active(wts[owner]), 'utf8');
    assert.equal(run(wts[owner], 'task', 'start', 'T0').code, 1);
    assert.equal(run(d, 'task', 'set', 'T0', 'dispatched').code, 1);
    assert.equal(run(wts[owner], 'task', 'start', 'T1').code, 1);
    assert.equal(fs.readFileSync(active(wts[owner]), 'utf8'), original);
    assert.equal(run(wts[1 - owner], 'task', 'start', 'T1').code, 0);
  } finally {
    for (const wt of wts) {
      if (fs.existsSync(wt)) execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: d });
    }
    clean(d);
  }
});
