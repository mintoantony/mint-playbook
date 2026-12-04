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
const RV = 'Reviewer report: x\nSuite: ok\n\nImportant\n- none\n\nNits (max 5)\n- a.js:1 [none] name\n\nRequirements not covered by the diff: none\n';
const SEC = 'Security report: x\n\nImportant\n- none\n\nNits (max 5)\n- none\n';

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
  g('update-ref', 'refs/remotes/origin/main', 'HEAD'); // as if fetched from the shared remote
  return { d, g };
}
// fetch: the test repositories have no remote, so origin/main is set by hand and the fetch is stubbed.
let fetchStub = () => null;
function run(cwd, ...argv) {
  let out = '';
  let err = '';
  const code = main(['node', 'playbook', ...argv], {
    cwd, fetch: (...a) => fetchStub(...a), stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
  });
  return { code, out, err };
}
// A repo whose intent is awaiting approval; HOME points at the repo so the user's own MCP
// servers do not count.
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

test('verdict.parse reads the three reviewer formats and fails closed on anything else', () => {
  assert.strictEqual(verdict.parse(CLEAN).clean, true);
  assert.strictEqual(verdict.parse(DIRTY).clean, false);
  assert.strictEqual(verdict.parse(DIRTY).important, 1);
  assert.strictEqual(verdict.parse('Verdict: clean\nFindings:\n- [Needs user] scope: which one?\n').clean, false);
  assert.strictEqual(verdict.parse('Verdict: clean\nFindings:\n- [Critical] x: y\n').clean, false);
  assert.strictEqual(verdict.parse('Verdict: clean\nFindings:\nPrevious findings (round 2+):\n- [Important] old: fixed\n').clean, true);
  assert.strictEqual(verdict.parse('Verdict: clean\r\nFindings:\r\n- **[Important]** x: y\r\n').clean, false);
  assert.strictEqual(verdict.parse('Verdict: clean\nFindings:\n1. [Critical] x: y\n').clean, false);
  assert.strictEqual(verdict.parse(RV).clean, true);
  assert.strictEqual(verdict.parse(RV.replace('- none\n', '- a.js:3 [R1] wrong total\n')).clean, false);
  assert.strictEqual(verdict.parse(RV.replace('- none\n', '- none\n- a.js:3 [R1] wrong total\n')).important, 1);
  assert.strictEqual(verdict.parse(RV.replace('diff: none', 'diff: R2')).clean, false);
  assert.strictEqual(verdict.parse(RV.replace('Important\n- none\n', '')).clean, false);
  assert.deepStrictEqual([verdict.parse(SEC).format, verdict.parse(SEC).clean], ['security', true]);
  assert.strictEqual(verdict.parse(SEC.replace('Important\n- none', 'Important\n- a.js:2 [none] injection')).clean, false);
  // A finding written without a bullet, or quoted, still counts.
  const plain = 'Reviewer report: x\n\nImportant\na.js:1 [R1] bug\n\nRequirements not covered by the diff: none\n';
  assert.strictEqual(verdict.parse(plain).clean, false);
  assert.strictEqual(verdict.parse('Security report: x\n\nImportant\n> a.js:1 sqli\n').clean, false);
  assert.strictEqual(verdict.parse('Security report: x\n\nImportant\n\n- none\n\nNits (max 5)\n- a\n').clean, true);
  assert.strictEqual(verdict.parse('Verdict: clean\nFindings:\n[Important] x: y\n').clean, false);
  // The format comes from the first line: a quoted "Verdict: clean" inside a code review is ignored.
  const carried = 'Reviewer report: x\n\nImportant\n- a.js:1 [R1] real bug\n\nRequirements not covered by the diff: none\nVerdict: clean\n';
  assert.deepStrictEqual([verdict.parse(carried).format, verdict.parse(carried).clean], ['reviewer', false]);
  for (const junk of ['', 'looks good to me', 'Verdict: approved', 'LGTM\nVerdict: clean']) {
    assert.strictEqual(verdict.parse(junk).clean, false, junk);
  }
});

test('the review gate needs clean reviewer and security verdicts for the reviewed commit', () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-vd-')));
  try {
    verdict.record(d, 'x', 'review', 'h1', 'c1', RV);
    assert.match(verdict.blocker(d, 'x', 'review', 'h1', 'c1'), /no security verdict recorded/);
    verdict.record(d, 'x', 'review', 'h1', 'c1', SEC.replace('Important\n- none', 'Important\n- a.js:1 [none] leak'));
    assert.match(verdict.blocker(d, 'x', 'review', 'h1', 'c1'), /security verdict is not clean/);
    verdict.record(d, 'x', 'review', 'h1', 'c1', SEC);
    assert.strictEqual(verdict.blocker(d, 'x', 'review', 'h1', 'c1'), null);
    // New commits on the branch after the review: the verdicts no longer apply.
    assert.match(verdict.blocker(d, 'x', 'review', 'h1', 'c2'), /verdict is for commit c1, not the branch tip c2/);
    assert.match(verdict.blocker(d, 'x', 'review', 'h1', null), /not the branch tip none/);
    assert.match(verdict.blocker(d, 'x', 'review', 'h2', 'c1'), /another version of the review document/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('approve-by-policy needs a recorded clean verdict; a verdict in docs/playbook is ignored', () => withIntent((r) => {
  let c = run(r.d, 'approve-by-policy', 'intent');
  assert.notStrictEqual(c.code, 0);
  assert.match(c.err, /no doc-reviewer verdict recorded for intent/);
  // The agent writes its own "verdict" where it can write: it is never read.
  fs.writeFileSync(path.join(r.d, 'docs', 'playbook', 'x', 'review-verdict.json'), JSON.stringify({ gate: 'intent', clean: true }));
  fs.writeFileSync(path.join(r.d, 'docs', 'playbook', 'x', 'doc-review.md'), CLEAN);
  assert.match(run(r.d, 'approve-by-policy', 'intent').err, /no doc-reviewer verdict recorded/);
  assert.strictEqual(run(r.d, 'record-verdict', 'intent', '--file', report(r, DIRTY)).code, 0);
  assert.match(run(r.d, 'approve-by-policy', 'intent').err, /verdict is not clean \(critical 0, important 1/);
  assert.match(run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN), '--reviewer', 'doc-reviewer').out, /clean \(doc-reviewer\)/);
  c = run(r.d, 'approve-by-policy', 'intent');
  assert.strictEqual(c.code, 0, c.err);
  assert.match(c.out, /x: intent approved by policy/);
  const base = execFileSync('git', ['rev-parse', 'origin/main'], { cwd: r.d }).toString().trim();
  assert.strictEqual(stateOf(r.d).features.x.approvals[0].by, `policy:playbook-policy.yaml@${base}`);
  const v = run(r.d, 'evidence', 'verify');
  assert.strictEqual(v.code, 0, v.err);
  const types = run(r.d, 'evidence', 'show').out.trim().split('\n').map((l) => JSON.parse(l).type);
  assert.deepStrictEqual(types, ['feature', 'request', 'verdict', 'verdict', 'approve']);
}));

test('record-verdict refuses a report in no reviewer format, and a code verdict with no branch', () => withIntent((r) => {
  const c = run(r.d, 'record-verdict', 'intent', '--file', report(r, 'LGTM\nVerdict: clean\n'));
  assert.notStrictEqual(c.code, 0);
  assert.match(c.err, /unrecognised report/);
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

test('the policy at the feature start commit decides; one committed later does not count', () => {
  withIntent((r) => {
    run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
    // A permissive policy committed after the feature started (for example by an agent).
    fs.writeFileSync(path.join(r.d, 'playbook-policy.yaml'), POLICY);
    r.g('add', '.');
    r.g('commit', '-q', '-m', 'widen the policy');
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /the policy leaves intent to a person at L0/);
  }, '- tier: L0\n  policy: [spec]\n');
  withIntent((r) => {
    run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /no playbook-policy\.yaml on refs\/remotes\/origin\/main/);
  }, null);
  withIntent((r) => {
    run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
    run(r.d, 'risk', 'propose', 'L2');
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /leaves intent to a person at L2/);
  });
  withIntent((r) => {
    run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
    const file = path.join(r.d, '.playbook', 'state.json');
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete st.features.x.startSha;
    fs.writeFileSync(file, JSON.stringify(st));
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /no recorded start commit/);
  });
});

test('a policy committed locally before feature new does not count; no remote means no policy', () => {
  withIntent((r) => {
    // The agent commits a permissive policy on the local branch, then starts a new feature there.
    fs.writeFileSync(path.join(r.d, 'playbook-policy.yaml'), POLICY);
    r.g('add', '.');
    r.g('commit', '-q', '-m', 'widen the policy');
    assert.strictEqual(run(r.d, 'feature', 'new', 'y', '--title', 'Y').code, 0);
    fs.mkdirSync(path.join(r.d, 'docs', 'playbook', 'y'), { recursive: true });
    fs.writeFileSync(path.join(r.d, 'docs', 'playbook', 'y', 'intent.md'), 'y\n');
    assert.strictEqual(run(r.d, 'request', 'intent').code, 0);
    run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /the policy leaves intent to a person at L0/);
  }, '- tier: L0\n  policy: [spec]\n');
  withIntent((r) => {
    r.g('update-ref', '-d', 'refs/remotes/origin/main');
    run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /no remote default branch/);
  });
});

test('config remote: policy approvals read the default branch of that remote, not origin', () => withIntent((r) => {
  run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
  assert.strictEqual(run(r.d, 'config', 'set', 'remote', 'upstream').code, 0);
  assert.match(run(r.d, 'approve-by-policy', 'intent').err, /no remote default branch \(upstream\/HEAD, upstream\/main or upstream\/master\)/);
  r.g('update-ref', 'refs/remotes/upstream/main', 'origin/main');
  const c = run(r.d, 'approve-by-policy', 'intent');
  assert.strictEqual(c.code, 0, c.err);
}));

test('a policy tightened on the remote branch after the feature started applies at once', () => withIntent((r) => {
  run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
  // Someone merges a stricter policy to main; the feature branched before it.
  r.g('switch', '-q', '-c', 'tighten');
  fs.writeFileSync(path.join(r.d, 'playbook-policy.yaml'), '- tier: L0\n  policy: [release]\n');
  r.g('commit', '-q', '-am', 'tighten');
  r.g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  r.g('switch', '-q', 'main');
  const c = run(r.d, 'approve-by-policy', 'intent');
  assert.match(c.err, /not approved by policy \(at the tip of the remote default branch\): the policy leaves intent to a person/);
}));

test('a code verdict names the reviewed commit, which must still be the branch tip', () => withIntent((r) => {
  // Put the feature at the review gate directly (the earlier gates are not under test here).
  const dir = path.join(r.d, 'docs', 'playbook', 'x');
  fs.writeFileSync(path.join(dir, 'review-report.md'), 'report\n');
  r.g('switch', '-q', '-c', 'playbook/x');
  fs.writeFileSync(path.join(r.d, 'a.js'), '1\n');
  r.g('add', 'a.js');
  r.g('commit', '-q', '-m', 'code');
  const tip = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r.d }).toString().trim();
  const file = path.join(r.d, '.playbook', 'state.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  const f = st.features.x;
  for (const g of ['intent', 'spec', 'plan', 'tasks']) f.gates[g].status = 'approved';
  f.gates.review = { ...f.gates.review, status: 'awaiting-approval', hash: require('../lib/state').hashFile(path.join(dir, 'review-report.md')) };
  fs.writeFileSync(file, JSON.stringify(st));
  assert.match(run(r.d, 'record-verdict', 'review', '--file', report(r, RV)).err, /needs --sha/);
  assert.match(run(r.d, 'record-verdict', 'review', '--file', report(r, RV), '--sha', 'HEAD~1').err, /is not the tip of playbook\/x/);
  const c = run(r.d, 'record-verdict', 'review', '--file', report(r, RV), '--sha', tip);
  assert.strictEqual(c.code, 0, c.err);
  const v = JSON.parse(fs.readFileSync(verdict.file(r.d, 'x', 'review', 'reviewer'), 'utf8'));
  assert.strictEqual(v.codeSha, tip);
}));

test('a configured MCP server does not block policy approval of other gates', () => withIntent((r) => {
  fs.writeFileSync(path.join(r.d, '.mcp.json'), JSON.stringify({ mcpServers: { anything: {} } }));
  run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
  const c = run(r.d, 'approve-by-policy', 'intent');
  assert.strictEqual(c.code, 0, c.err);
}));

test('approve-by-policy fetches the remote default branch first; a failed fetch refuses (#57)', () => withIntent((r) => {
  run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
  const seen = [];
  try {
    fetchStub = (root, base, remote) => { seen.push(`${remote}/${base}`); return 'Could not resolve host'; };
    const c = run(r.d, 'approve-by-policy', 'intent');
    assert.match(c.err, /not approved by policy: git fetch origin main failed \(Could not resolve host\); the policy at the remote tip may be stale/);
    assert.deepStrictEqual(seen, ['origin/main']);
    assert.strictEqual(stateOf(r.d).features.x.gates.intent.status, 'awaiting-approval');
    // The real fetch (the PR loop's, hooks off): this repository has no origin remote, so it fails closed.
    fetchStub = (...a) => require('../lib/pr-loop').fetchBase(...a);
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /git fetch origin main failed/);
    fetchStub = () => null;
    assert.strictEqual(run(r.d, 'approve-by-policy', 'intent').code, 0);
  } finally { fetchStub = () => null; }
}));

test('approve-by-policy reads the tip policy as fetched: a tightened remote policy applies (#57)', () => withIntent((r) => {
  run(r.d, 'record-verdict', 'intent', '--file', report(r, CLEAN));
  const bare = `${r.d}-origin.git`;
  const work = `${r.d}-wt`;
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'ignore' });
  try {
    g(r.d, 'clone', '-q', '--bare', r.d, bare);
    g(r.d, 'remote', 'add', 'origin', bare);
    g(r.d, 'clone', '-q', bare, work);
    g(work, 'config', 'user.email', 't@t');
    g(work, 'config', 'user.name', 't');
    fs.writeFileSync(path.join(work, 'playbook-policy.yaml'), '- tier: L0\n  policy: [release]\n');
    g(work, 'commit', '-q', '-am', 'tighten');
    g(work, 'push', '-q', 'origin', 'main');
    fetchStub = (...a) => require('../lib/pr-loop').fetchBase(...a);
    // origin/main here is still the old tip; only the fetch brings the tighter policy in.
    assert.match(run(r.d, 'approve-by-policy', 'intent').err, /\(at the tip of the remote default branch\): the policy leaves intent to a person/);
  } finally {
    fetchStub = () => null;
    fs.rmSync(bare, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
}));

test('H1 denies approve-by-policy and record-verdict through the shell', () => {
  for (const cmd of [
    'node ~/.claude/plugins/mint-playbook/bin/playbook.js approve-by-policy intent',
    'node bin/playbook.js record-verdict intent --file r.txt',
    'node "bin/playbook.js" "approve-by-policy" release',
  ]) assert.strictEqual(guards.decideApprovalCommand(cmd), guards.DENY_REASON, cmd);
  assert.strictEqual(guards.decideApprovalCommand('git commit -m "add record-verdict"'), null);
});
