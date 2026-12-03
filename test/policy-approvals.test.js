'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const verdict = require('../lib/verdict');
const guards = require('../lib/guards');
const { main } = require('../bin/playbook');

const POLICY = '- tier: L0\n  policy: [intent, release]\n- safeServers: []\n';
const CLEAN = 'Verdict: clean\nFindings:\n- [Minor] intro: wording\n';
const DIRTY = 'Verdict: fix needed\nFindings:\n- [Important] outcomes: missing metric\n';

function repo(policyText = POLICY) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-pa-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  if (policyText !== null) fs.writeFileSync(path.join(d, 'playbook-policy.yaml'), policyText);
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
// A repo whose intent is awaiting approval; HOME points at an empty folder so the user's
// own MCP servers do not count.
function withIntent(fn, policyText) {
  const r = repo(policyText);
  const home = process.env.USERPROFILE;
  const h = process.env.HOME;
  process.env.USERPROFILE = r.d;
  process.env.HOME = r.d;
  try {
    run(r.d, 'init', 'x', '--title', 'X');
    fs.mkdirSync(path.join(r.d, 'docs', 'playbook', 'x'), { recursive: true });
    fs.writeFileSync(path.join(r.d, 'docs', 'playbook', 'x', 'intent.md'), 'intent\n');
    assert.strictEqual(run(r.d, 'request', 'intent').code, 0);
    fn(r);
  } finally {
    process.env.USERPROFILE = home;
    process.env.HOME = h;
    fs.rmSync(r.d, { recursive: true, force: true });
  }
}
const report = (r, text) => { const f = path.join(r.d, 'report.txt'); fs.writeFileSync(f, text); return f; };
const stateOf = (d) => JSON.parse(fs.readFileSync(path.join(d, '.playbook', 'state.json'), 'utf8'));

test('verdict.parse reads both reviewer formats and fails closed on anything else', () => {
  assert.strictEqual(verdict.parse(CLEAN).clean, true);
  assert.strictEqual(verdict.parse(DIRTY).clean, false);
  assert.strictEqual(verdict.parse(DIRTY).important, 1);
  assert.strictEqual(verdict.parse('Verdict: clean\nFindings:\n- [Needs user] scope: which one?\n').clean, false);
  assert.strictEqual(verdict.parse('Verdict: clean\nFindings:\n- [Critical] x: y\n').clean, false);
  assert.strictEqual(verdict.parse('Verdict: clean\nFindings:\nPrevious findings (round 2+):\n- [Important] old: fixed\n').clean, true);
  const rv = 'Reviewer report: x\nSuite: ok\n\nImportant\n- none\n\nNits (max 5)\n- a.js:1 [none] name\n\nRequirements not covered by the diff: none\n';
  assert.strictEqual(verdict.parse(rv).clean, true);
  assert.strictEqual(verdict.parse(rv.replace('- none\n', '- a.js:3 [R1] wrong total\n')).clean, false);
  assert.strictEqual(verdict.parse(rv.replace('diff: none', 'diff: R2')).clean, false);
  for (const junk of ['', 'looks good to me', 'Verdict: approved']) assert.strictEqual(verdict.parse(junk).clean, false, junk);
});

test('approve-by-policy needs a recorded clean verdict; a verdict in docs/playbook is ignored', () => withIntent((r) => {
  let c = run(r.d, 'approve-by-policy', 'intent');
  assert.notStrictEqual(c.code, 0);
  assert.match(c.err, /no review verdict recorded for intent/);
  // The agent writes its own "verdict" where it can write: it is never read.
  fs.writeFileSync(path.join(r.d, 'docs', 'playbook', 'x', 'review-verdict.json'), JSON.stringify({ gate: 'intent', clean: true }));
  fs.writeFileSync(path.join(r.d, 'docs', 'playbook', 'x', 'doc-review.md'), CLEAN);
  assert.match(run(r.d, 'approve-by-policy', 'intent').err, /no review verdict recorded/);
  assert.strictEqual(run(r.d, 'record-verdict', 'intent', '--file', report(r, DIRTY)).code, 0);
  assert.match(run(r.d, 'approve-by-policy', 'intent').err, /verdict is not clean \(critical 0, important 1/);
  assert.match(run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN), '--reviewer', 'doc-reviewer').out, /clean \(doc-reviewer\)/);
  c = run(r.d, 'approve-by-policy', 'intent');
  assert.strictEqual(c.code, 0, c.err);
  assert.match(c.out, /x: intent approved by policy/);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r.d }).toString().trim();
  const a = stateOf(r.d).features.x.approvals[0];
  assert.strictEqual(a.by, `policy:playbook-policy.yaml@${head}`);
  const v = run(r.d, 'evidence', 'verify');
  assert.strictEqual(v.code, 0, v.err);
  const types = run(r.d, 'evidence', 'show').out.trim().split('\n').map((l) => JSON.parse(l).type);
  assert.deepStrictEqual(types, ['feature', 'request', 'verdict', 'verdict', 'approve']);
}));

test('a verdict for an earlier version of the document does not count', () => withIntent((r) => {
  run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
  run(r.d, 'reject', 'intent', 'redo');
  fs.writeFileSync(path.join(r.d, 'docs', 'playbook', 'x', 'intent.md'), 'intent v2\n');
  assert.strictEqual(run(r.d, 'request', 'intent').code, 0);
  assert.match(run(r.d, 'approve-by-policy', 'intent').err, /verdict is for another version/);
  // record-verdict refuses a document changed after the request.
  fs.writeFileSync(path.join(r.d, 'docs', 'playbook', 'x', 'intent.md'), 'intent v3\n');
  assert.match(run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN)).err, /changed since approval was requested/);
}));

test('the committed policy decides: gate not allowed, uncommitted edit, no file', () => {
  withIntent((r) => {
    run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
    fs.writeFileSync(path.join(r.d, 'playbook-policy.yaml'), '- tier: L0\n  policy: [intent, spec]\n');
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /uncommitted changes/);
  });
  withIntent((r) => {
    run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /the policy leaves intent to a person at L0/);
  }, '- tier: L0\n  policy: [spec]\n');
  withIntent((r) => {
    run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /no committed playbook-policy\.yaml/);
  }, null);
  withIntent((r) => {
    run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
    run(r.d, 'risk', 'propose', 'L2');
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /leaves intent to a person at L2/);
  });
});

test('a configured MCP server blocks policy approval of release only', () => withIntent((r) => {
  fs.writeFileSync(path.join(r.d, '.mcp.json'), JSON.stringify({ mcpServers: { anything: {} } }));
  run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
  const c = run(r.d, 'approve-by-policy', 'intent');
  assert.strictEqual(c.code, 0, c.err);
}));

test('H1 denies approve-by-policy and record-verdict through the shell', () => {
  for (const cmd of [
    'node ~/.claude/plugins/mint-playbook/bin/playbook.js approve-by-policy intent',
    'node bin/playbook.js record-verdict intent --file r.txt',
    'node "bin/playbook.js" "approve-by-policy" release',
  ]) assert.strictEqual(guards.decideApprovalCommand(cmd), guards.DENY_REASON, cmd);
  assert.strictEqual(guards.decideApprovalCommand('git commit -m "add record-verdict"'), null);
});
