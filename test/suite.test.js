'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const suite = require('../lib/suite');
const { main } = require('../bin/playbook');

const fx = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8');

test('parseFailures: TAP', () => {
  const r = suite.parseFailures(fx('tap-simple.txt'), null);
  assert.deepStrictEqual(r, { failing: ['beta breaks', 'gamma without dash'], count: 2 });
});

test('parseFailures: node --test TAP output', () => {
  const r = suite.parseFailures(fx('tap-node.txt'), null);
  assert.deepStrictEqual(r, { failing: ['breaks here', 'later fails'], count: 2 });
});

test('parseFailures: TAP all passing gives empty list', () => {
  assert.deepStrictEqual(suite.parseFailures('TAP version 13\nok 1 - a\n1..1\n', null), { failing: [], count: 0 });
});

test('parseFailures: JUnit', () => {
  const r = suite.parseFailures('irrelevant', fx('junit-basic.txt'));
  assert.deepStrictEqual(r, { failing: ['a.B.fails <x> & "q"', 'errors no class'], count: 2 });
});

test('parseFailures: nothing recognisable', () => {
  assert.deepStrictEqual(suite.parseFailures('hello\n', null), { failing: null, count: null });
  assert.deepStrictEqual(suite.parseFailures('', null), { failing: null, count: null });
});

test('parseFailures: TAP summary count only', () => {
  const r = suite.parseFailures('# tests 5\n# pass 2\n# fail 3\n', null);
  assert.deepStrictEqual(r, { failing: null, count: 3 });
});

test('compare: ids', () => {
  const b = { failing: ['a', 'b'], count: 2, exit: 1 };
  assert.deepStrictEqual(suite.compare(b, { failing: ['a'], count: 1 }, 1), { ok: true, newFailures: [] });
  assert.deepStrictEqual(suite.compare(b, { failing: ['a', 'c', 'd'], count: 3 }, 1), { ok: false, newFailures: ['c', 'd'] });
});

test('compare: counts only', () => {
  const b = { failing: null, count: 2, exit: 1 };
  assert.strictEqual(suite.compare(b, { failing: null, count: 2 }, 1).ok, true);
  assert.strictEqual(suite.compare(b, { failing: null, count: 3 }, 1).ok, false);
});

test('compare: ids vs counts mismatch falls back to counts', () => {
  const b = { failing: null, count: 1, exit: 1 };
  assert.strictEqual(suite.compare(b, { failing: ['x', 'y'], count: 2 }, 1).ok, false);
  assert.strictEqual(suite.compare(b, { failing: ['x'], count: 1 }, 1).ok, true);
});

test('compare: exit-code fallback', () => {
  const none = { failing: null, count: null };
  assert.strictEqual(suite.compare({ ...none, exit: 0 }, none, 0).ok, true);
  assert.strictEqual(suite.compare({ ...none, exit: 0 }, none, 1).ok, false);
  assert.strictEqual(suite.compare({ ...none, exit: 1 }, none, 1).ok, true);
  assert.strictEqual(suite.compare({ ...none, exit: 1 }, none, 2).ok, false);
  assert.strictEqual(suite.compare({ ...none, exit: 1 }, none, 0).ok, true);
});

// ---- CLI ----
function repo() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-suite-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  return d;
}
function run(cwd, ...argv) {
  let out = '';
  let err = '';
  const code = main(['node', 'playbook', ...argv], {
    cwd, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
  });
  return { code, out, err };
}
function setup(fn) {
  const d = repo();
  try {
    assert.strictEqual(run(d, 'init', 'f1', '--title', 'F').code, 0);
    fn(d);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
const setCfg = (d, c) => {
  const f = path.join(d, '.playbook', 'config.json');
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...c }));
};
const stateOf = (d) => JSON.parse(fs.readFileSync(path.join(d, '.playbook', 'state.json'), 'utf8'));

test('cli: config.test missing', () => setup((d) => {
  setCfg(d, { test: null });
  const r = run(d, 'suite', 'baseline');
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /config\.test not set; set it in \.playbook\/config\.json/);
}));

test('cli: check without baseline', () => setup((d) => {
  setCfg(d, { test: 'node -e "process.exit(0)"' });
  const r = run(d, 'suite', 'check');
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /no baseline; run suite baseline first/);
}));

test('cli: baseline then check with TAP output, new failure detected', () => setup((d) => {
  fs.writeFileSync(path.join(d, 'out.txt'), 'ok 1 - a\nnot ok 2 - b\n');
  setCfg(d, { test: 'node -e "process.stdout.write(require(\'fs\').readFileSync(\'out.txt\',\'utf8\'));process.exit(1)"' });
  const b = run(d, 'suite', 'baseline');
  assert.strictEqual(b.code, 0);
  assert.deepStrictEqual(stateOf(d).features.f1.baseline, { failing: ['b'], count: 1, exit: 1 });
  assert.strictEqual(run(d, 'suite', 'check').code, 0);
  assert.match(run(d, 'suite', 'check').out, /suite: ok/);
  fs.writeFileSync(path.join(d, 'out.txt'), 'not ok 1 - a\nnot ok 2 - b\nnot ok 3 - c\n');
  const c = run(d, 'suite', 'check');
  assert.strictEqual(c.code, 1);
  assert.match(c.out, /suite: new failures: a, c/);
}));

test('cli: JUnit report via testReport, run from a subdirectory', () => setup((d) => {
  fs.writeFileSync(path.join(d, 'src.xml'), '<testsuite><testcase classname="k" name="n"><failure/></testcase></testsuite>');
  setCfg(d, { test: 'node -e "require(\'fs\').copyFileSync(\'src.xml\',\'rep.xml\');process.exit(1)"', testReport: 'rep.xml' });
  fs.mkdirSync(path.join(d, 'sub'));
  run(d, 'suite', 'baseline');
  assert.deepStrictEqual(stateOf(d).features.f1.baseline, { failing: ['k.n'], count: 1, exit: 1 });
  assert.strictEqual(run(path.join(d, 'sub'), 'suite', 'check').code, 0);
}));

test('compare: unparseable current vs parsed baseline is not ok', () => {
  const r = suite.compare({ failing: ['a'], count: 1, exit: 1 }, { failing: null, count: null }, 2);
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /test output unparseable \(exit 2\)/);
  assert.strictEqual(suite.compare({ failing: null, count: 1, exit: 1 }, { failing: null, count: null }, 1).ok, false);
});

test('compare: non-zero exit with zero reported failures is not ok', () => {
  const b = { failing: ['a'], count: 1, exit: 1 };
  const r = suite.compare(b, { failing: [], count: 0 }, 3);
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /non-zero exit \(3\) with no reported failures/);
  assert.strictEqual(suite.compare(b, { failing: null, count: 0 }, 1).ok, false);
});

test('compare: same failures and exit as baseline stays ok', () => {
  const r = suite.compare({ failing: ['a'], exit: 1, count: 1 }, { failing: ['a'], count: 1 }, 1);
  assert.deepStrictEqual(r, { ok: true, newFailures: [] });
});

test('parseFailures: trailing TAP comment stripped from ids', () => {
  const r = suite.parseFailures('not ok 1 - thing # some note\nnot ok 2 - other # TODO x\n', null);
  assert.deepStrictEqual(r, { failing: ['thing'], count: 1 });
});

test('cli: stale testReport is deleted before the run', () => setup((d) => {
  fs.writeFileSync(path.join(d, 'out.txt'), 'ok 1 - a\nnot ok 2 - b\n');
  setCfg(d, { test: 'node -e "process.stdout.write(require(\'fs\').readFileSync(\'out.txt\',\'utf8\'));process.exit(1)"', testReport: 'rep.xml' });
  assert.strictEqual(run(d, 'suite', 'baseline').code, 0);
  const pass = '<testsuite><testcase classname="k" name="n"/></testsuite>';
  fs.writeFileSync(path.join(d, 'rep.xml'), pass);
  setCfg(d, { test: 'node -e "process.exit(1)"' });
  const c = run(d, 'suite', 'check');
  assert.strictEqual(c.code, 1);
  assert.match(c.out, /suite: test output unparseable \(exit 1\)/);
  fs.writeFileSync(path.join(d, 'rep.xml'), pass);
  setCfg(d, { test: 'node -e "process.exit(1)"', testReport: 'rep.xml' });
  assert.strictEqual(run(d, 'suite', 'check').code, 1);
  assert.strictEqual(fs.existsSync(path.join(d, 'rep.xml')), false);
}));

test('parseCoverage: istanbul, c8, node --test, coverage.py; null when absent', () => {
  assert.strictEqual(suite.parseCoverage('File | % Stmts\nAll files |   85.5 |   70 | 100\n'), 85.5);
  assert.strictEqual(suite.parseCoverage('Statements   : 91.2% ( 100/117 )\nBranches : 50%\n'), 91.2);
  assert.strictEqual(suite.parseCoverage('# all files | 92.31 | 80.00 | 100.00 |\n'), 92.31);
  assert.strictEqual(suite.parseCoverage('Name Stmts Miss Cover\nTOTAL   120   10   92%\n'), 92);
  assert.strictEqual(suite.parseCoverage('All files | 10\nAll files | 60\n'), 60, 'the last matching line wins');
  assert.strictEqual(suite.parseCoverage('ok 1 - a\n'), null);
  assert.strictEqual(suite.parseCoverage('TOTAL\n'), null);
});

test('cli: coverage gate fails suite check below coverageMin; config validates the keys', () => setup((d) => {
  setCfg(d, { test: 'node -e "console.log(\'ok 1 - a\')"' });
  assert.strictEqual(run(d, 'suite', 'baseline').code, 0);
  assert.strictEqual(run(d, 'config', 'set', 'coverageMin', '101').code, 1);
  assert.strictEqual(run(d, 'config', 'set', 'coverageMin', 'x').code, 1);
  assert.strictEqual(run(d, 'config', 'set', 'coverageMin', '80').code, 0);
  assert.strictEqual(run(d, 'config', 'set', 'coverage', 'node -e "console.log(\'All files | 75.5 | 1\')"').code, 0);
  let c = run(d, 'suite', 'check');
  assert.strictEqual(c.code, 1);
  assert.match(c.out, /suite: coverage 75\.5% is below the minimum 80%/);
  assert.strictEqual(run(d, 'config', 'set', 'coverageMin', '75').code, 0);
  c = run(d, 'suite', 'check');
  assert.strictEqual(c.code, 0, c.out);
  assert.match(c.out, /coverage: 75\.5% \(minimum 75%\)/);
  run(d, 'config', 'set', 'coverage', 'node -e "console.log(1)"');
  assert.match(run(d, 'suite', 'check').out, /suite: coverage: no total percentage found/);
  assert.strictEqual(run(d, 'config', 'set', 'coverage', 'null').code, 0);
  assert.match(run(d, 'suite', 'check').out, /suite: ok/);
}));
