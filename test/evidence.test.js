'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ev = require('../lib/evidence');
const guards = require('../lib/guards');
const { main } = require('../bin/playbook');

function repo() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-ev-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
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
function withRepo(fn) {
  const d = repo();
  try { fn(d); } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
const stateFile = (d) => path.join(d, '.playbook', 'state.json');
const stateOf = (d) => JSON.parse(fs.readFileSync(stateFile(d), 'utf8'));
const ledger = (d) => ev.ledgerFile(d, 'x');
const lines = (d) => fs.readFileSync(ledger(d), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

function intent(d) {
  const dir = path.join(d, 'docs', 'playbook', 'x');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'intent.md'), 'intent\n');
}
// init, request and approve intent: feature, request, approve records.
function approved(d) {
  run(d, 'init', 'x', '--title', 'X');
  intent(d);
  assert.strictEqual(run(d, 'request', 'intent').code, 0);
  assert.strictEqual(run(d, 'approve', 'intent').code, 0);
}
// Writes records with a fully recomputed chain, and moves the head in state to match:
// the strongest local rewrite.
function rewrite(d, recs) {
  let prev = ev.GENESIS;
  const out = recs.map((r, i) => {
    const n = { ...r, seq: i + 1, prev };
    delete n.hash;
    n.hash = ev.hashOf(n);
    prev = n.hash;
    return n;
  });
  fs.writeFileSync(ledger(d), out.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const st = stateOf(d);
  st.features.x.evidence = { ...st.features.x.evidence, head: prev, count: out.length };
  fs.writeFileSync(stateFile(d), JSON.stringify(st));
}
const verify = (d, ...a) => run(d, 'evidence', 'verify', ...a);

test('each transition appends a chained record and verify passes', () => withRepo((d) => {
  approved(d);
  const recs = lines(d);
  assert.deepStrictEqual(recs.map((r) => r.type), ['feature', 'request', 'approve']);
  assert.strictEqual(recs[0].prev, ev.GENESIS);
  assert.strictEqual(recs[1].prev, recs[0].hash);
  assert.strictEqual(recs[2].by, 'human');
  assert.strictEqual(recs[2].hash_doc, stateOf(d).features.x.gates.intent.hash);
  const head = run(d, 'evidence', 'head');
  assert.strictEqual(head.out.trim(), `3 ${recs[2].hash}`);
  const v = verify(d, '--anchor', head.out.trim());
  assert.strictEqual(v.code, 0, v.err);
  assert.match(v.out, /evidence ok: 3 records, anchor found/);
  assert.match(verify(d).out, /no anchor given/);
}));

test('a tampered record fails', () => withRepo((d) => {
  approved(d);
  const text = fs.readFileSync(ledger(d), 'utf8').replace('"by":"human"', '"by":"policy"');
  fs.writeFileSync(ledger(d), text);
  const v = verify(d);
  assert.notStrictEqual(v.code, 0);
  assert.match(v.err, /record 3 was changed after it was written/);
}));

test('a rewritten chain with recomputed hashes fails against the anchor', () => withRepo((d) => {
  approved(d);
  const anchor = run(d, 'evidence', 'head').out.trim();
  const recs = lines(d);
  recs[2].at = '2020-01-01T00:00:00.000Z';
  rewrite(d, recs);
  assert.strictEqual(verify(d).code, 0, 'locally consistent');
  const v = verify(d, '--anchor', anchor);
  assert.notStrictEqual(v.code, 0);
  assert.match(v.err, /is not in the ledger: the chain was rewritten/);
}));

test('a transition with no record fails, even with the chain recomputed', () => withRepo((d) => {
  approved(d);
  rewrite(d, lines(d).slice(0, 2)); // drop the approval record
  const v = verify(d);
  assert.notStrictEqual(v.code, 0);
  assert.match(v.err, /gate intent is approved in state but awaiting-approval in the ledger/);
  assert.match(v.err, /1 approvals in state, 0 in the ledger/);
}));

test('a command that fails after its record leaves no record behind', () => withRepo((d) => {
  approved(d);
  for (const g of ['spec', 'plan', 'tasks']) {
    fs.writeFileSync(path.join(d, 'docs', 'playbook', 'x', `${g}.md`), `${g}\n`);
    assert.strictEqual(run(d, 'request', g).code, 0);
    assert.strictEqual(run(d, 'approve', g).code, 0);
  }
  fs.writeFileSync(path.join(d, 'docs', 'playbook', 'x', 'review-report.md'), 'r\n');
  const before = lines(d).length;
  const c = run(d, 'request', 'review'); // no playbook/x branch: fails after the request record
  assert.notStrictEqual(c.code, 0);
  assert.doesNotMatch(c.out, /awaiting approval/);
  assert.strictEqual(lines(d).length, before);
  assert.strictEqual(verify(d).code, 0, verify(d).err);
  assert.strictEqual(run(d, 'risk', 'propose', 'L1').code, 0);
  assert.strictEqual(verify(d).code, 0, verify(d).err);
}));

test('approval tier, task sha, late snapshots and empty anchors are checked', () => withRepo((d) => {
  approved(d);
  let st = stateOf(d);
  st.features.x.approvals[0].tier = 'L3';
  fs.writeFileSync(stateFile(d), JSON.stringify(st));
  assert.match(verify(d).err, /approval 1 \(intent\) does not match its record/);
  st.features.x.approvals[0].tier = 'L0';
  fs.writeFileSync(stateFile(d), JSON.stringify(st));
  st = stateOf(d);
  st.features.x.tasks.T1 = { status: 'done', attempts: 0, sha: 'abc' };
  fs.writeFileSync(stateFile(d), JSON.stringify(st));
  rewrite(d, [...lines(d), { type: 'merge', task: 'T1', sha: 'abc' }]);
  assert.strictEqual(verify(d).code, 0, verify(d).err);
  st = stateOf(d);
  st.features.x.tasks.T1.sha = 'def';
  fs.writeFileSync(stateFile(d), JSON.stringify(st));
  assert.match(verify(d).err, /task T1 sha def in state does not match its merge record/);
  rewrite(d, [...lines(d), { type: 'snapshot', gates: {}, approvals: [], merged: { T1: 'def' }, risk: {} }]);
  assert.match(verify(d).err, /is a snapshot; only the first record may be/);
  assert.match(verify(d, '--anchor', '').err, /is not "<count> <hash>"/);
  assert.match(verify(d, '--anchor', '1 2 3').err, /is not "<count> <hash>"/);
}));

test('init refuses when a ledger for the slug already exists', () => withRepo((d) => {
  approved(d);
  fs.rmSync(stateFile(d));
  const c = run(d, 'init', 'x', '--title', 'X');
  assert.notStrictEqual(c.code, 0);
  assert.match(c.err, /an evidence ledger for x already exists/);
}));

test('a done task needs a merge record; proofs, rejections and reopen are recorded', () => withRepo((d) => {
  approved(d);
  assert.strictEqual(run(d, 'reopen', 'intent').code, 0);
  assert.strictEqual(run(d, 'request', 'intent').code, 0);
  assert.strictEqual(run(d, 'reject', 'intent', 'too', 'vague').code, 0);
  const st = stateOf(d);
  st.features.x.tasks.T1 = { status: 'done', attempts: 0 };
  fs.writeFileSync(stateFile(d), JSON.stringify(st));
  const v = verify(d);
  assert.match(v.err, /task T1 is done with no merge record/);
  const types = lines(d).map((r) => r.type);
  assert.deepStrictEqual(types.slice(3), ['reopen', 'request', 'reject']);
  assert.strictEqual(lines(d)[5].reason, 'too vague');
}));

test('a risk change in state without a tier record fails', () => withRepo((d) => {
  approved(d);
  assert.strictEqual(run(d, 'risk', 'propose', 'L1').code, 0);
  assert.strictEqual(lines(d).pop().type, 'tier');
  assert.strictEqual(verify(d).code, 0);
  const st = stateOf(d);
  st.features.x.risk.proposed = 'L0';
  fs.writeFileSync(stateFile(d), JSON.stringify(st));
  assert.match(verify(d).err, /risk L0\/L0\/no kind in state has no tier record/);
}));

test('a feature from before the ledger starts with a snapshot of its state', () => withRepo((d) => {
  approved(d);
  fs.rmSync(ledger(d));
  const st = stateOf(d);
  delete st.features.x.evidence;
  fs.writeFileSync(stateFile(d), JSON.stringify(st));
  assert.match(verify(d).err, /no evidence ledger/);
  fs.writeFileSync(path.join(d, 'docs', 'playbook', 'x', 'spec.md'), 'spec\n');
  assert.strictEqual(run(d, 'request', 'spec').code, 0);
  assert.deepStrictEqual(lines(d).map((r) => r.type), ['snapshot', 'request']);
  const v = verify(d);
  assert.strictEqual(v.code, 0, v.err);
}));

test('the export is read-only, always denied to agents, and summary prints the evidence', () => withRepo((d) => {
  approved(d);
  const to = ev.exportLedger(d, 'x');
  assert.strictEqual(fs.readFileSync(to, 'utf8'), fs.readFileSync(ledger(d), 'utf8'));
  assert.throws(() => fs.writeFileSync(to, 'x'));
  ev.exportLedger(d, 'x'); // a second export overwrites the read-only copy
  assert.match(guards.decideAlwaysDeny({ relMain: 'docs/playbook/x/evidence.jsonl', relWt: null, state: null, slug: null, config: {} }), /exported evidence ledger/);
  assert.match(run(d, 'evidence', 'export').err, /needs the release gate approved/);
  const st = stateOf(d);
  st.features.x.gates.release.status = 'approved';
  fs.writeFileSync(stateFile(d), JSON.stringify(st));
  assert.match(run(d, 'evidence', 'export').err, /does not verify; not exported/);
  const s = run(d, 'evidence', 'summary').out;
  assert.match(s, /^## Evidence/);
  assert.match(s, /Ledger: 3 records/);
  assert.match(s, /Approvals: intent by human at L0/);
}));
