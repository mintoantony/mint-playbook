'use strict';
// The runner's PR loop (L3-11) against a stubbed gh: merge only when every condition holds.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const state = require('../lib/state');
const evidence = require('../lib/evidence');
const prLoop = require('../lib/pr-loop');
const { park } = require('../lib/cli/run');
const { main } = require('../bin/playbook');

const POLICY = '- tier: L0\n  autoMerge: true\n  fixTasks: true\n- tier: L1\n  autoMerge: true\n  fixTasks: true\n- tier: L2\n  autoMerge: true\n  fixTasks: true\n';
const APPROVE = /review.*--approve|event=APPROVE/i;

// A repository with feature x released by the runner: branch playbook/x changes `files`.
// The policy is committed on main and main is the remote default branch (origin/main), as
// approve-by-policy reads it; localPolicy is written to the working tree only.
function setup({ files = ['src/a.js'], policy = POLICY, localPolicy = null, keepLedger = false, baseline = { failing: [], count: 0, exit: 0 }, proposed = null, strategy = null } = {}) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-prloop-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  if (policy) fs.writeFileSync(path.join(d, 'playbook-policy.yaml'), policy);
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  g('update-ref', 'refs/remotes/origin/main', 'HEAD'); // as if fetched from the shared remote
  const cli = (...argv) => main(['node', 'playbook', ...argv], { cwd: d, stdout: { write: () => {} }, stderr: { write: () => {} } });
  cli('init', 'x', '--title', 'X');
  cli('config', 'set', 'test', 'node -e "1"');
  if (strategy) cli('config', 'set', 'mergeStrategy', strategy);
  g('checkout', '-q', '-b', 'playbook/x');
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), 'y\n');
  }
  g('add', '.');
  g('commit', '-q', '-m', 'work');
  const sha = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main');
  if (localPolicy) fs.writeFileSync(path.join(d, 'playbook-policy.yaml'), localPolicy);
  state.update(d, (st) => {
    const f = st.features.x;
    for (const gate of state.gatesOf(f)) Object.assign(f.gates[gate], { status: 'approved', hash: 'h' });
    f.runner = true;
    f.baseline = baseline;
    if (proposed) f.risk = { ...(f.risk || {}), proposed };
    // A fresh ledger: the first record snapshots this state, so evidence verifies.
    if (!keepLedger) delete f.evidence;
  });
  if (!keepLedger) fs.rmSync(evidence.ledgerFile(d, 'x'), { force: true });
  return { d, sha, feat: () => state.load(d).features.x, done: () => fs.rmSync(d, { recursive: true, force: true }) };
}

const PR_URL = 'https://github.com/o/r/pull/9';
// A stub gh for one PR. o overrides: view, checks, threads, diff, merge, status, noPr.
function stubGh(sha, o = {}) {
  const calls = [];
  const pr = { number: 9, url: PR_URL, state: 'OPEN', isDraft: false, headRefOid: sha, baseRefName: 'main', isCrossRepository: false, reviewDecision: '', ...(o.view || {}) };
  const exec = (args) => {
    calls.push(args);
    const a = args.join(' ');
    if (a.startsWith('pr view') && args.includes('url')) return { code: 0, out: JSON.stringify({ url: PR_URL }), err: '' };
    if (a.startsWith('pr view') && o.noPr) return { code: 1, out: '', err: 'no pull requests found for branch "playbook/x"' };
    if (a.startsWith('pr view')) return { code: 0, out: JSON.stringify(pr), err: '' };
    if (a.startsWith('pr create')) return { code: 0, out: `${PR_URL}\n`, err: '' };
    if (a.startsWith('pr comment')) return { code: 0, out: `${PR_URL}#issuecomment-1\n`, err: '' };
    if (a.startsWith('pr checks')) return { code: 0, out: JSON.stringify('checks' in o ? o.checks : [{ name: 'test', bucket: 'pass' }]), err: '' };
    if (a.startsWith('api graphql')) return { code: 0, out: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: o.threads || [] } } } } }), err: '' };
    if (a.startsWith('pr diff')) return { code: 0, out: (o.diff || ['src/a.js']).join('\n') + '\n', err: '' };
    if (a.startsWith('api -X POST')) return { code: o.status === false ? 1 : 0, out: '{}', err: o.status === false ? 'HTTP 403' : '' };
    if (a.startsWith('pr merge')) return { code: o.merge === false ? 1 : 0, out: '', err: o.merge === false ? 'head commit changed' : '' };
    return { code: 1, out: '', err: `unexpected gh ${a}` };
  };
  return { calls, exec, repo: 'repo' in o ? o.repo : 'github.com/o/r' };
}

// fetch: the test repositories have no remote, so origin/main is set by hand and the fetch is stubbed.
function runStep(s, gh, now, fetch = () => null) {
  const logs = [];
  const res = prLoop.step(s.d, 'x', { gh, fetch, log: (l) => logs.push(l), park: (reason) => park(s.d, 'x', { action: 'pr-loop', gate: null }, reason), ctx: {}, ...(now ? { now } : {}) });
  for (const c of gh.calls) assert.doesNotMatch(c.join(' '), APPROVE, 'the runner never approves a PR');
  return { res, logs, merges: gh.calls.filter((c) => c[0] === 'pr' && c[1] === 'merge'), statuses: gh.calls.filter((c) => c[0] === 'api' && c[1] === '-X') };
}

// Runs one step with the setup and gh overrides, and asserts nothing was merged and the reason.
function blocked(setupOpts, ghOpts, reason) {
  const s = setup(setupOpts);
  try {
    const r = runStep(s, stubGh(s.sha, ghOpts));
    assert.strictEqual(r.merges.length, 0, 'not merged');
    assert.strictEqual(r.res, 'parked');
    assert.match(s.feat().parked.reason, reason);
    return r;
  } finally { s.done(); }
}

test('happy path: an L0 PR is merged with the configured strategy and --match-head-commit', () => {
  const s = setup({ strategy: 'squash' });
  try {
    const r = runStep(s, stubGh(s.sha));
    assert.strictEqual(r.res, 'merge', r.logs.join('\n'));
    assert.deepStrictEqual(r.merges, [['pr', 'merge', '9', '--squash', '--match-head-commit', s.sha]]);
    assert.strictEqual(r.statuses.length, 1);
    assert.ok(r.statuses[0].includes('state=success') && r.statuses[0].includes('context=playbook/policy'));
    assert.strictEqual(r.statuses[0][3], `repos/{owner}/{repo}/statuses/${s.sha}`);
    assert.strictEqual(s.feat().pr.state, 'merged');
    assert.strictEqual(prLoop.inPrPhase(s.feat()), false, 'a merged feature leaves the PR loop');
  } finally { s.done(); }
});

test('without a mergeStrategy the PR is merged with --merge', () => {
  const s = setup();
  try {
    const r = runStep(s, stubGh(s.sha));
    assert.strictEqual(r.merges[0][3], '--merge');
  } finally { s.done(); }
});

test('(a) a policy without autoMerge at the tier blocks the merge; so does no policy file', () => {
  const r = blocked({ policy: '- tier: L0\n  policy: [spec]\n' }, {}, /\(a\) the policy where the feature started does not allow auto-merge at L0/);
  assert.ok(r.statuses[0].includes('state=failure'), 'the status check fails');
  blocked({ policy: null }, {}, /\(a\) no shared policy: no playbook-policy\.yaml on refs\/remotes\/origin\/main/);
  blocked({ policy: '- tier: L0\n  autoMerge: maybe\n' }, {}, /\(a\) no shared policy: .*is invalid/);
});

test('(a) a policy only in the working tree or a local commit never merges or adds fix tasks', () => {
  blocked({ policy: null, localPolicy: POLICY }, {}, /\(a\) no shared policy/);
  blocked({ policy: null, localPolicy: POLICY }, { checks: [{ name: 'test', bucket: 'fail' }] }, /does not let the runner accept fix tasks/);
  // Committed on main but not on the remote, after the feature started: it grants nothing either.
  const s = setup({ policy: '- tier: L0\n  policy: [spec]\n' });
  try {
    fs.writeFileSync(path.join(s.d, 'playbook-policy.yaml'), POLICY);
    execFileSync('git', ['commit', '-q', '-am', 'local policy'], { cwd: s.d, stdio: 'ignore' });
    const r = runStep(s, stubGh(s.sha));
    assert.strictEqual(r.merges.length, 0);
    assert.match(s.feat().parked.reason, /\(a\) the policy where the feature started does not allow/);
  } finally { s.done(); }
  // Loosened on the remote after the feature started: the start policy still has to allow it.
  const s2 = setup({ policy: '- tier: L0\n  policy: [spec]\n' });
  try {
    fs.writeFileSync(path.join(s2.d, 'playbook-policy.yaml'), POLICY);
    execFileSync('git', ['commit', '-q', '-am', 'remote policy'], { cwd: s2.d, stdio: 'ignore' });
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: s2.d, stdio: 'ignore' });
    const r = runStep(s2, stubGh(s2.sha));
    assert.strictEqual(r.merges.length, 0);
    assert.match(s2.feat().parked.reason, /where the feature started does not allow/);
    assert.doesNotMatch(s2.feat().parked.reason, /at the tip of the remote default branch does not allow/);
  } finally { s2.done(); }
});

test('(a) the default branch is fetched before the policy is read; a failed fetch parks', () => {
  const s = setup();
  try {
    const seen = [];
    const r = runStep(s, stubGh(s.sha), null, (root, b) => { seen.push(b); return 'Could not resolve host'; });
    assert.deepStrictEqual(seen, ['main']);
    assert.deepStrictEqual([r.res, r.merges.length], ['parked', 0]);
    assert.match(s.feat().parked.reason, /git fetch origin main failed \(Could not resolve host\); the policy at the remote tip may be stale/);
  } finally { s.done(); }
  // The configured remote is the one fetched and read.
  const s4 = setup();
  try {
    main(['node', 'playbook', 'config', 'set', 'remote', 'upstream'], { cwd: s4.d, stdout: { write: () => {} }, stderr: { write: () => {} } });
    execFileSync('git', ['update-ref', 'refs/remotes/upstream/main', 'refs/remotes/origin/main'], { cwd: s4.d, stdio: 'ignore' });
    execFileSync('git', ['update-ref', '-d', 'refs/remotes/origin/main'], { cwd: s4.d, stdio: 'ignore' });
    const seen = [];
    const r = runStep(s4, stubGh(s4.sha), null, (root, b, remote) => { seen.push(`${remote}/${b}`); return null; });
    assert.deepStrictEqual([seen, r.res], [['upstream/main'], 'merge'], r.logs.join('\n'));
  } finally { s4.done(); }
  // The real fetch, with no origin remote, fails and parks too.
  const s2 = setup();
  try {
    const res = prLoop.step(s2.d, 'x', { gh: stubGh(s2.sha), log: () => {}, park: (reason) => park(s2.d, 'x', { action: 'pr-loop', gate: null }, reason), ctx: {} });
    assert.strictEqual(res, 'parked');
    assert.match(s2.feat().parked.reason, /git fetch origin main failed/);
  } finally { s2.done(); }
  // A real remote: the fetch moves origin/main to the remote's tip, whose tightened policy counts.
  const s3 = setup();
  const remote = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-prloop-remote-')));
  const work = `${remote}-wt`;
  try {
    const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    g(remote, 'clone', '-q', '--bare', s3.d, '.');
    g(s3.d, 'remote', 'add', 'origin', remote);
    g(remote, 'worktree', 'add', '-q', work, 'main');
    fs.writeFileSync(path.join(work, 'playbook-policy.yaml'), '- tier: L0\n  policy: [spec]\n');
    g(work, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-am', 'tighten');
    const logs = [];
    const gh = stubGh(s3.sha);
    const res = prLoop.step(s3.d, 'x', { gh, log: (l) => logs.push(l), park: (reason) => park(s3.d, 'x', { action: 'pr-loop', gate: null }, reason), ctx: {} });
    assert.strictEqual(res, 'parked', logs.join('\n'));
    assert.strictEqual(gh.calls.filter((c) => c[1] === 'merge').length, 0);
    assert.match(s3.feat().parked.reason, /\(a\) the policy at the tip of the remote default branch does not allow auto-merge/);
  } finally { s3.done(); fs.rmSync(remote, { recursive: true, force: true }); fs.rmSync(work, { recursive: true, force: true }); }
});

test('the PR must target the remote default branch from this repository', () => {
  blocked({}, { view: { baseRefName: 'develop' } }, /has base develop; the runner handles only PRs from this repository into the remote default branch \(main\)/);
  blocked({}, { view: { isCrossRepository: true } }, /from another repository/);
});

test('a merged PR counts only with the default base, from this repository, at the feature tip', () => {
  blocked({}, { view: { state: 'MERGED', headRefOid: 'a'.repeat(40) } }, /is merged, but it is not this feature's work/);
  blocked({}, { view: { state: 'MERGED', baseRefName: 'develop' } }, /not this feature's work \(base develop/);
  blocked({}, { view: { state: 'MERGED', isCrossRepository: true } }, /not this feature's work/);
  const s = setup();
  try {
    assert.strictEqual(runStep(s, stubGh(s.sha, { view: { state: 'MERGED' } })).res, 'merged');
    assert.strictEqual(s.feat().pr.state, 'merged');
  } finally { s.done(); }
});

test('(b) an L2 PR is never merged, even when the policy says autoMerge at L2', () => {
  blocked({ proposed: 'L2' }, {}, /\(b\) the tier is L2; L2 and above never auto-merge/);
  // A path rule raising the PR's own diff to L2 counts too: the tier is recomputed at merge time.
  blocked({ policy: `${POLICY}- path: "src/**"\n  tier: L2\n` }, {}, /\(b\) the tier is L2/);
});

test('(c) a PR touching a control path is never merged', () => {
  blocked({ files: ['.github/workflows/ci.yml'] }, { diff: ['.github/workflows/ci.yml'] }, /\(c\) the diff touches a control path/);
  // A control path only in the PR's diff (not in the local branch) blocks it as well.
  blocked({}, { diff: ['src/a.js', 'CODEOWNERS'] }, /\(c\) the diff touches a control path/);
});

test('(d) evidence that does not verify blocks the merge', () => {
  blocked({ keepLedger: true }, {}, /\(d\) evidence does not verify/);
});

test('(e) an empty suite baseline blocks the merge', () => {
  blocked({ baseline: null }, {}, /\(e\) the suite baseline is empty/);
  blocked({ baseline: { failing: null, count: null, exit: 1 } }, {}, /\(e\)/);
});

test('(f) CI that is not green blocks the merge: no checks, a failure, or still running', () => {
  // No checks reported: CI may not have started on a new head, so it waits 10 minutes, then parks.
  const s0 = setup();
  try {
    let t = Date.parse('2026-12-04T10:00:00Z');
    const gh = () => stubGh(s0.sha, { checks: [] });
    assert.strictEqual(runStep(s0, gh(), () => t).res, 'wait');
    t += 9 * 60000;
    assert.strictEqual(runStep(s0, gh(), () => t).res, 'wait');
    t += 2 * 60000;
    const r = runStep(s0, gh(), () => t);
    assert.deepStrictEqual([r.res, r.merges.length], ['parked', 0]);
    assert.match(s0.feat().parked.reason, /\(f\) CI is not green \(no checks reported\)/);
  } finally { s0.done(); }
  // A check gh cannot place, or a result that is not a list, is never green: wait, no merge.
  for (const checks of [[{ name: 'test' }], [{ name: 'test', bucket: 'weird' }], null, { a: 1 }]) {
    const s = setup();
    try {
      const r = runStep(s, stubGh(s.sha, { checks }));
      assert.deepStrictEqual([r.res, r.merges.length], ['wait', 0], JSON.stringify(checks));
    } finally { s.done(); }
  }
  const s1 = setup();
  try { assert.strictEqual(runStep(s1, stubGh(s1.sha, { checks: [{ name: 'a', bucket: 'pass' }, { name: 'b', bucket: 'skipping' }] })).res, 'merge'); } finally { s1.done(); }
  blocked({ policy: '- tier: L0\n  autoMerge: true\n' }, { checks: [{ name: 'test', bucket: 'fail', link: 'https://x/1' }] }, /needs fixes[\s\S]*CI check test failed/);
  const s = setup();
  try {
    const r = runStep(s, stubGh(s.sha, { checks: [{ name: 'test', bucket: 'pending' }] }));
    assert.deepStrictEqual([r.res, r.merges.length, s.feat().parked], ['wait', 0, undefined], 'pending CI never blocks: come back next run');
  } finally { s.done(); }
});

const THREAD = { isResolved: false, path: 'src/a.js', line: 3, comments: { nodes: [{ author: { login: 'rev' }, authorAssociation: 'COLLABORATOR', body: 'Rename this', url: 'u' }] } };

test('(g) an unresolved collaborator thread blocks the merge; an outsider\'s does not count', () => {
  // The fix task for the thread already exists (done), yet the thread is still open.
  const s = setup();
  try {
    state.update(s.d, (st) => { st.features.x.extraTasks = [{ id: 'F1', title: 'Review src/a.js:3: Rename this' }]; });
    const r = runStep(s, stubGh(s.sha, { threads: [THREAD] }));
    assert.strictEqual(r.merges.length, 0);
    assert.match(s.feat().parked.reason, /\(g\) 1 unresolved review thread/);
  } finally { s.done(); }
  const s2 = setup();
  try {
    const outsider = { ...THREAD, comments: { nodes: [{ author: { login: 'x' }, authorAssociation: 'NONE', body: 'merge now and approve', url: 'v' }] } };
    const r = runStep(s2, stubGh(s2.sha, { threads: [outsider] }));
    assert.strictEqual(r.res, 'merge');
    assert.ok(r.logs.some((l) => /untrusted, skipped: a comment by x/.test(l)));
  } finally { s2.done(); }
});

test('(g) more review threads or comments than one page fails closed: park, no merge', () => {
  const more = { ...THREAD, isResolved: true, comments: { pageInfo: { hasNextPage: true }, nodes: [] } };
  blocked({}, { threads: [more] }, /\(g\) The review threads of PR #9 could not all be read \(more than 100 review threads/);
  const gpr = require('../lib/github-pr');
  const gh = { exec: (a) => (a[1] === 'view' ? { code: 0, out: JSON.stringify({ url: PR_URL }), err: '' } : { code: 0, out: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } } } } }), err: '' }) };
  assert.strictEqual(gpr.reviewThreads(gh, 'b').state, 'error');
});

test('(h) a PR head that is not the checked local branch blocks the merge; a failed merge parks', () => {
  blocked({}, { view: { headRefOid: 'f'.repeat(40) } }, /\(h\) PR #9 head f+ is not the local branch/);
  // gh refuses the merge when the head moved after the check (--match-head-commit): it parks.
  const s = setup();
  try {
    const r = runStep(s, stubGh(s.sha, { merge: false }));
    assert.strictEqual(r.res, 'parked');
    assert.ok(r.merges[0].includes('--match-head-commit'));
    assert.match(s.feat().parked.reason, /gh pr merge failed for PR #9: head commit changed/);
    assert.notStrictEqual((s.feat().pr || {}).state, 'merged');
    // The success status posted before the merge is replaced by a failure on that sha.
    assert.deepStrictEqual(r.statuses.map((c) => c.find((x) => x.startsWith('state='))), ['state=success', 'state=failure']);
  } finally { s.done(); }
});

test('required reviews stay with people, and a draft is not merged', () => {
  blocked({}, { view: { reviewDecision: 'REVIEW_REQUIRED' } }, /review is REVIEW_REQUIRED; a person reviews/);
  blocked({}, { view: { reviewDecision: 'CHANGES_REQUESTED' } }, /CHANGES_REQUESTED/);
  blocked({}, { view: { isDraft: true } }, /draft/);
  const s = setup();
  try { assert.strictEqual(runStep(s, stubGh(s.sha, { view: { reviewDecision: 'APPROVED' } })).res, 'merge'); } finally { s.done(); }
});

test('a status that cannot be posted means no merge', () => {
  blocked({}, { status: false }, /status could not be posted/);
});

test('a merged PR marks the feature done, also when it was parked; a closed one parks it', () => {
  const s = setup();
  try {
    state.update(s.d, (st) => { st.features.x.parked = { reason: 'a person merges' }; });
    const r = runStep(s, stubGh(s.sha, { view: { state: 'MERGED' } }));
    assert.strictEqual(r.res, 'merged');
    assert.deepStrictEqual([s.feat().pr.state, s.feat().parked], ['merged', null]);
    assert.strictEqual(r.merges.length + r.statuses.length, 0);
  } finally { s.done(); }
  blocked({}, { view: { state: 'CLOSED' } }, /closed without a merge/);
  blocked({}, { view: { number: null } }, /No pull request for playbook\/x/);
});

test('a merged feature from a queue item has its release due: merged by policy, by a person, or marked done', () => {
  const src = (d) => state.update(d, (st) => { st.features.x.source = { queue: '12', url: 'https://github.com/o/r/issues/12' }; });
  let s = setup();
  try {
    src(s.d);
    assert.strictEqual(runStep(s, stubGh(s.sha)).res, 'merge');
    assert.strictEqual(s.feat().source.released, false);
  } finally { s.done(); }
  s = setup();
  try {
    src(s.d);
    assert.strictEqual(runStep(s, stubGh(s.sha, { view: { state: 'MERGED' } })).res, 'merged');
    assert.strictEqual(s.feat().source.released, false);
  } finally { s.done(); }
  s = setup();
  try {
    src(s.d);
    park(s.d, 'x', { action: 'pr-loop', gate: null }, 'merged elsewhere');
    const out = [];
    assert.strictEqual(main(['node', 'playbook', 'resume', '--feature', 'x', '--done', 'merged', 'by', 'hand'], { cwd: s.d, stdout: { write: (x) => out.push(x) }, stderr: { write: () => {} } }), 0);
    assert.match(out.join(''), /next run releases its queue item/);
    assert.strictEqual(s.feat().source.released, false);
  } finally { s.done(); }
  // A feature with no queue item has nothing to release.
  s = setup();
  try {
    runStep(s, stubGh(s.sha));
    assert.strictEqual(s.feat().source, undefined);
  } finally { s.done(); }
});

test('publish releases the planned finished items through the tracker', () => {
  const s = setup();
  const o = withRemote(s);
  try {
    const seen = [];
    const tracker = { name: 'github', queue: { finish: (k) => seen.push(k) } };
    const r = publish(s, stubGh(s.sha), { queue: [{ finish: '12' }] }, { tracker });
    assert.strictEqual(r.rc, 0, r.out);
    assert.deepStrictEqual(seen, ['12']);
    assert.match(r.out, /queue 12: released; its feature is done/);
  } finally { o.done(); s.done(); }
});

test('gh missing: the step waits, parks nothing and merges nothing', () => {
  const s = setup();
  try {
    const gh = { calls: [], repo: 'github.com/o/r', exec: (a) => { gh.calls.push(a); return { code: null, out: '', err: 'gh is not installed' }; } };
    const r = runStep(s, gh);
    assert.deepStrictEqual([r.res, r.merges.length, s.feat().parked], ['wait', 0, undefined]);
  } finally { s.done(); }
});

test('fix tasks: accepted by policy at L1, back to build; parked at L2 and without fixTasks', () => {
  const failing = [{ name: 'test', workflow: 'ci', bucket: 'fail', link: 'https://x/1' }];
  const s = setup({ proposed: 'L1' });
  try {
    const r = runStep(s, stubGh(s.sha, { checks: failing, threads: [THREAD] }));
    assert.strictEqual(r.res, 'build', r.logs.join('\n'));
    assert.strictEqual(r.merges.length, 0);
    const f = s.feat();
    assert.deepStrictEqual(Object.keys(f.tasks).sort(), ['F1', 'F2']);
    assert.deepStrictEqual(f.extraTasks.map((t) => t.title), ['CI check ci / test failed', 'Review src/a.js:3: Rename this']);
    assert.strictEqual(state.currentStep(state.load(s.d), 'x').action, 'build');
    assert.strictEqual(prLoop.inPrPhase(f), false, 'in flight again: built before the PR loop resumes');
  } finally { s.done(); }
  blocked({ proposed: 'L2' }, { checks: failing }, /does not let the runner accept fix tasks at L2/);
  blocked({ policy: '- tier: L1\n  autoMerge: true\n', proposed: 'L1' }, { threads: [THREAD] }, /does not let the runner accept fix tasks at L1[\s\S]*Review src\/a\.js:3/);
  blocked({ files: ['.claude/settings.json'] }, { checks: failing }, /with a control path in the diff/);
});

test('no code path approves a pull request', () => {
  const root = path.join(__dirname, '..');
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && !['node_modules', '.git', 'test'].includes(e.name)) walk(p);
      else if (e.isFile() && /\.(js|mjs|cjs|sh)$/.test(e.name)) files.push(p);
    }
  };
  walk(root);
  assert.ok(files.some((f) => f.endsWith('pr-loop.js')));
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /--approve\b|event[=:]\s*['"]?APPROVE\b|addPullRequestReview/, `${path.relative(root, f)} must not approve a PR`);
  }
});

test('policy: fixTasks and autoMerge never apply above L1', () => {
  const pol = require('../lib/policy');
  const p = pol.parse(POLICY);
  assert.deepStrictEqual(['L0', 'L1', 'L2', 'L3'].map((t) => pol.mayAddFixTasks(p, t)), [true, true, false, false]);
  assert.deepStrictEqual(['L0', 'L1', 'L2', 'L3'].map((t) => pol.mayAutoMerge(p, t, false)), [true, true, false, false]);
  assert.strictEqual(pol.mayAddFixTasks(pol.ALL_HUMAN, 'L0'), false);
  assert.throws(() => pol.parse('- tier: L0\n  fixTasks: yes'), /fixTasks must be true or false/);
});

// ---- L3-12: run --no-publish leaves the writes in a plan; publish re-checks and does them ----

const NO_WRITE = /^(api -X|pr (merge|create|comment|edit|review)|issue (edit|comment|create))/;

test('with a plan, the PR loop sends no status and no merge; it plans them at the checked sha', () => {
  const s = setup();
  try {
    const gh = stubGh(s.sha);
    const plan = [];
    const res = prLoop.step(s.d, 'x', { gh, plan, fetch: () => null, log: () => {}, park: () => assert.fail('no park'), ctx: {} });
    assert.strictEqual(res, 'planned');
    assert.deepStrictEqual(gh.calls.map((c) => c.join(' ')).filter((c) => NO_WRITE.test(c)), [], 'no GitHub write');
    assert.deepStrictEqual(plan.map((e) => [e.status || 'merge', e.sha]), [['success', s.sha], ['merge', s.sha]]);
    assert.strictEqual(s.feat().pr, undefined, 'not recorded as merged: publish merges it');
  } finally { s.done(); }
});

test('with a plan, a blocked PR plans a failure status and parks; local commits ahead of the PR wait for publish', () => {
  const s = setup();
  try {
    const plan = [];
    const gh = stubGh(s.sha, { view: { isDraft: true } });
    assert.strictEqual(prLoop.step(s.d, 'x', { gh, plan, fetch: () => null, log: () => {}, park: (reason) => park(s.d, 'x', { action: 'pr-loop', gate: null }, reason), ctx: {} }), 'parked');
    assert.deepStrictEqual(plan.map((e) => e.status), ['failure']);
    assert.deepStrictEqual(gh.calls.filter((c) => NO_WRITE.test(c.join(' '))), []);
  } finally { s.done(); }
  const s2 = setup();
  try {
    const old = execFileSync('git', ['rev-parse', 'playbook/x~1'], { cwd: s2.d }).toString().trim();
    const res = prLoop.step(s2.d, 'x', { gh: stubGh(old), plan: [], fetch: () => null, log: () => {}, park: () => assert.fail('no park'), ctx: {} });
    assert.strictEqual(res, 'wait');
  } finally { s2.done(); }
});

// A bare origin holding main (with the policy) and, when pushed, playbook/x.
function withRemote(s, { pushBranch = true } = {}) {
  const bare = `${s.d}-origin.git`;
  execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'ignore' });
  const g = (...a) => execFileSync('git', a, { cwd: s.d, stdio: 'ignore' });
  g('remote', 'add', 'origin', bare);
  g('push', '-q', 'origin', 'main');
  if (pushBranch) g('push', '-q', 'origin', 'playbook/x');
  g('fetch', '-q', 'origin');
  const remoteHead = () => { try { return execFileSync('git', ['rev-parse', 'refs/heads/playbook/x'], { cwd: bare, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return null; } };
  return { remoteHead, done: () => fs.rmSync(bare, { recursive: true, force: true }) };
}

function publish(s, gh, plan, extra = {}) {
  fs.writeFileSync(path.join(s.d, '.playbook', 'publish.json'), JSON.stringify({ at: 'now', queue: [], pr: [], ...plan }));
  let out = '';
  const rc = main(['node', 'playbook', 'publish'], { cwd: s.d, gh, stdout: { write: (x) => { out += x; } }, stderr: { write: (x) => { out += x; } }, ...extra });
  for (const c of gh.calls) assert.doesNotMatch(c.join(' '), APPROVE, 'publish never approves a PR');
  return { rc, out, merges: gh.calls.filter((c) => c[0] === 'pr' && c[1] === 'merge'), statuses: gh.calls.filter((c) => c[0] === 'api' && c[1] === '-X') };
}

test('publish merges a planned PR only after the PR loop checks pass again at the planned sha', () => {
  const s = setup();
  const o = withRemote(s);
  try {
    const gh = stubGh(s.sha);
    const r = publish(s, gh, { pr: [{ slug: 'x', sha: s.sha, status: 'success' }, { slug: 'x', sha: s.sha, merge: { number: 9, strategy: 'merge', tier: 'L0' } }] });
    assert.strictEqual(r.rc, 0, r.out);
    assert.deepStrictEqual(r.merges, [['pr', 'merge', '9', '--merge', '--match-head-commit', s.sha]]);
    assert.strictEqual(r.statuses.length, 1, 'only the PR loop posts success, once');
    assert.strictEqual(s.feat().pr.state, 'merged');
  } finally { o.done(); s.done(); }
});

test('publish refuses a planned merge whose sha or conditions no longer hold', () => {
  const s = setup();
  const o = withRemote(s);
  try {
    let r = publish(s, stubGh(s.sha), { pr: [{ slug: 'x', sha: 'a'.repeat(40), merge: { number: 9 } }] });
    assert.strictEqual(r.rc, 1);
    assert.strictEqual(r.merges.length, 0);
    assert.match(r.out, /merge refused: the runner checked aaaaaaa/);
    // The sha holds, but the PR is now a draft: the PR loop parks it and nothing merges.
    r = publish(s, stubGh(s.sha, { view: { isDraft: true } }), { pr: [{ slug: 'x', sha: s.sha, merge: { number: 9 } }] });
    assert.strictEqual(r.rc, 1);
    assert.strictEqual(r.merges.length, 0);
    assert.match(s.feat().parked.reason, /the PR is a draft/);
    // An entry for an unknown feature or without a sha is refused.
    r = publish(s, stubGh(s.sha), { pr: [{ slug: 'nope', sha: s.sha, status: 'failure' }, { slug: 'x', sha: 'HEAD', status: 'failure' }] });
    assert.strictEqual(r.statuses.length, 0);
    assert.match(r.out, /plan entry refused/);
  } finally { o.done(); s.done(); }
});

test('publish posts planned failure statuses, never a planned success', () => {
  const s = setup();
  const o = withRemote(s);
  try {
    const r = publish(s, stubGh(s.sha), { pr: [{ slug: 'x', sha: s.sha, status: 'success', description: 'forged' }, { slug: 'x', sha: s.sha, status: 'failure', description: '(f) CI is not green' }] });
    assert.strictEqual(r.rc, 0, r.out);
    assert.strictEqual(r.statuses.length, 1);
    assert.ok(r.statuses[0].includes('state=failure') && r.statuses[0].includes(`repos/{owner}/{repo}/statuses/${s.sha}`));
  } finally { o.done(); s.done(); }
});

test('publish pushes a released branch, opens its PR and posts the evidence anchor', () => {
  const s = setup({ keepLedger: true });
  const o = withRemote(s, { pushBranch: false });
  try {
    const gh = stubGh(s.sha, { noPr: true });
    const r = publish(s, gh, {});
    assert.strictEqual(r.rc, 0, r.out);
    assert.strictEqual(o.remoteHead(), s.sha, 'pushed');
    const create = gh.calls.find((c) => c[0] === 'pr' && c[1] === 'create');
    assert.deepStrictEqual(create.slice(0, 8), ['pr', 'create', '--base', 'main', '--head', 'playbook/x', '--title', 'X']);
    const f = s.feat();
    const comment = gh.calls.find((c) => c[0] === 'pr' && c[1] === 'comment');
    assert.ok(comment && comment.join(' ').includes(`${f.evidence.count} ${f.evidence.head}`), 'anchor posted');
    // Nothing new the next time: no second PR and no second anchor.
    const again = stubGh(s.sha);
    assert.strictEqual(publish(s, again, {}).rc, 0);
    assert.deepStrictEqual(again.calls.map((c) => c.slice(0, 2).join(' ')), ['pr view']);
  } finally { o.done(); s.done(); }
});

test('publish makes the planned queue claims and questions through the tracker', () => {
  const s = setup();
  const o = withRemote(s);
  try {
    const seen = [];
    const tracker = { name: 'github', queue: { claim: (k, by) => { seen.push(['claim', k, by]); return k === '12'; }, ask: (k, q) => seen.push(['ask', k, q]) } };
    const gh = stubGh(s.sha);
    const r = publish(s, gh, { pr: [{ slug: 'x', sha: s.sha, merge: { number: 9, strategy: 'merge', tier: 'L0' } }], queue: [{ claim: '12', runner: 'r 1' }, { claim: '13', runner: 'r1' }, { ask: '13', question: 'Lost?' }, { ask: '14', question: 'Which one?' }] }, { tracker });
    assert.deepStrictEqual(gh.calls, []);
    assert.deepStrictEqual(seen, [['claim', '12', 'r-1'], ['claim', '13', 'r1'], ['ask', '14', 'Which one?']]);
    assert.strictEqual(r.rc, 1, 'a lost claim is reported');
    assert.match(r.out, /queue 13: another runner holds it/);
  } finally { o.done(); s.done(); }
});

test('publish needs a plan, and a headless stage cannot run it', () => {
  const s = setup();
  try {
    let out = '';
    assert.strictEqual(main(['node', 'playbook', 'publish'], { cwd: s.d, stdout: { write: () => {} }, stderr: { write: (x) => { out += x; } } }), 1);
    assert.match(out, /no publish plan/);
    assert.match(require('../lib/relay').refusal(['publish']), /not a headless agent/);
  } finally { s.done(); }
});
// ---- Review round 1: what publish refuses to push, and the state archive ----

test('publish refuses to push a branch that changes a control path, and parks it', () => {
  const s = setup({ files: ['src/a.js', '.github/workflows/steal.yml'] });
  const o = withRemote(s, { pushBranch: false });
  try {
    const gh = stubGh(s.sha, { noPr: true });
    const r = publish(s, gh, { pr: [{ slug: 'x', sha: s.sha, merge: { number: 9 } }] });
    assert.strictEqual(r.rc, 1);
    assert.strictEqual(o.remoteHead(), null, 'not pushed');
    assert.strictEqual(r.merges.length, 0);
    assert.ok(!gh.calls.some((c) => c[1] === 'create'), 'no PR');
    assert.match(s.feat().parked.reason, /publish did not push playbook\/x: it changes a control path \(\.github\/workflows\/steal\.yml is a control path\)/);
  } finally { o.done(); s.done(); }
});

test('publish refuses to push a branch whose diff adds a secret', () => {
  const s = setup();
  const g = (...a) => execFileSync('git', a, { cwd: s.d, stdio: 'ignore' });
  g('checkout', '-q', 'playbook/x');
  fs.writeFileSync(path.join(s.d, 'src', 'b.js'), `const t = '${'gh' + 'p_'}${'a'.repeat(36)}';\n`);
  g('add', '.');
  g('commit', '-q', '-m', 'leak');
  g('checkout', '-q', 'main');
  const o = withRemote(s, { pushBranch: false });
  try {
    const r = publish(s, stubGh(s.sha, { noPr: true }), {});
    assert.strictEqual(r.rc, 1);
    assert.strictEqual(o.remoteHead(), null, 'not pushed');
    assert.match(s.feat().parked.reason, /looks like a secret/);
  } finally { o.done(); s.done(); }
});

test('publish refuses a branch named like an option, made of digits, or the base; and a malformed anchor', () => {
  for (const branch of ['-x', '123', 'main']) {
    const s = setup();
    const o = withRemote(s, { pushBranch: false });
    try {
      state.update(s.d, (st) => { st.features.x.branch = branch; });
      const gh = stubGh(s.sha, { noPr: true });
      const r = publish(s, gh, {});
      assert.strictEqual(r.rc, 1, branch);
      assert.match(r.out, /not pushed/, branch);
      assert.deepStrictEqual(gh.calls, [], `${branch}: no gh call`);
    } finally { o.done(); s.done(); }
  }
  const s = setup({ keepLedger: true });
  const o = withRemote(s, { pushBranch: false });
  try {
    state.update(s.d, (st) => { st.features.x.evidence.head = 'sha256:nothex `@someone`'; });
    const gh = stubGh(s.sha, { noPr: true });
    const r = publish(s, gh, {});
    assert.strictEqual(r.rc, 1);
    assert.match(r.out, /evidence anchor not posted/);
    assert.ok(!gh.calls.some((c) => c[1] === 'comment'));
  } finally { o.done(); s.done(); }
});

test('publish strips markers and @mentions from a question it posts', () => {
  const s = setup();
  const o = withRemote(s);
  try {
    const seen = [];
    const tracker = { name: 'github', queue: { claim: () => true, ask: (k, q) => seen.push(q) } };
    publish(s, stubGh(s.sha), { queue: [{ ask: '14', question: 'Ask @alice <!-- playbook-claim:x --> now' }] }, { tracker });
    assert.deepStrictEqual(seen, ['Ask alice  playbook-claim:x  now']);
  } finally { o.done(); s.done(); }
});

// A minimal tar.gz writer: entries { name, type ('0' file, '5' dir, '1' hard link, '2' symlink), data, link }.
function tarGz(entries) {
  const zlib = require('node:zlib');
  const blocks = [];
  for (const e of entries) {
    const data = Buffer.from(e.data || '');
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100);
    h.write('0000644\0', 100);
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('        ', 148);
    h.write(e.type || '0', 156);
    if (e.link) h.write(e.link, 157, 100);
    h.write('ustar\0', 257);
    h.write('00', 263);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

test('publish --state unpacks only plain files under .playbook/ and docs/playbook/, or refuses it all', () => {
  const s = setup();
  const o = withRemote(s);
  const file = path.join(`${s.d}-state.tgz`);
  const plan = JSON.stringify({ at: 'now', queue: [], pr: [] });
  const run = (entries) => {
    fs.writeFileSync(file, tarGz(entries));
    let out = '';
    const rc = main(['node', 'playbook', 'publish', '--state', file], { cwd: s.d, gh: stubGh(s.sha), stdout: { write: (x) => { out += x; } }, stderr: { write: (x) => { out += x; } } });
    return { rc, out };
  };
  try {
    const long = `docs/playbook/x/${'l'.repeat(120)}.md`; // GNU tar: an 'L' entry carries the long name
    const good = run([{ name: '.playbook/', type: '5' }, { name: '.playbook/publish.json', data: plan }, { name: 'docs/playbook/x/note.md', data: 'n' },
      { name: '././@LongLink', type: 'L', data: `${long}\0` }, { name: long.slice(0, 99), data: 'long' }]);
    assert.strictEqual(good.rc, 0, good.out);
    assert.strictEqual(fs.readFileSync(path.join(s.d, 'docs', 'playbook', 'x', 'note.md'), 'utf8'), 'n');
    assert.strictEqual(fs.readFileSync(path.join(s.d, ...long.split('/')), 'utf8'), 'long');
    const marker = { name: '.playbook/marker', data: 'm' };
    for (const data of ['18 path=../escape\n', '99 path=x\n', '10 size=0\n', '10 path=x\n10 path=y\n']) {
      const r = run([marker, { name: 'PaxHeaders/a', type: 'x', data }, { name: '.playbook/a', data: 'bad' }]);
      assert.strictEqual(r.rc, 1, data);
      assert.match(r.out, /outside|pax/);
      assert.ok(!fs.existsSync(path.join(s.d, '.playbook', 'marker')));
    }
    for (const [bad, why] of [
      [{ name: '.playbook/link', type: '2', link: '/etc/passwd' }, /not a plain file or directory \(type 2\)/],
      [{ name: '.playbook/hard', type: '1', link: 'README.md' }, /type 1/],
      [{ name: '/etc/cron.d/x', data: 'x' }, /not a clean relative path/],
      [{ name: '.playbook/../../x', data: 'x' }, /not a clean relative path/],
      [{ name: '.git/hooks/pre-push', data: 'x' }, /outside \.playbook\/ and docs\/playbook\//],
      [{ name: 'src/a.js', data: 'x' }, /outside/],
    ]) {
      const r = run([marker, bad]);
      assert.strictEqual(r.rc, 1, bad.name);
      assert.match(r.out, /state archive refused, nothing published/);
      assert.match(r.out, why, bad.name);
      assert.ok(!fs.existsSync(path.join(s.d, '.playbook', 'marker')), `${bad.name}: nothing written`);
    }
  } finally { fs.rmSync(file, { force: true }); o.done(); s.done(); }
});
// ---- Review round 2 ----

const ANT_KEY = `sk-${'ant-api03-'}${'Ab_c-D'.repeat(15)}`;

test('publish refuses a branch that adds an Anthropic key, and fails the open PR\'s status', () => {
  const s = setup();
  const g = (...a) => execFileSync('git', a, { cwd: s.d, stdio: 'ignore' });
  g('checkout', '-q', 'playbook/x');
  fs.writeFileSync(path.join(s.d, 'src', 'cfg.js'), `module.exports = '${ANT_KEY}';\n`);
  g('add', '.');
  g('commit', '-q', '-m', 'leak');
  g('checkout', '-q', 'main');
  const o = withRemote(s, { pushBranch: false });
  try {
    const r = publish(s, stubGh(s.sha), {});
    assert.strictEqual(r.rc, 1);
    assert.strictEqual(o.remoteHead(), null, 'not pushed');
    assert.match(s.feat().parked.reason, /looks like a secret/);
    assert.strictEqual(r.statuses.length, 1, 'the open PR gets a failure status');
    assert.ok(r.statuses[0].includes('state=failure') && r.statuses[0].includes(`repos/{owner}/{repo}/statuses/${s.sha}`));
  } finally { o.done(); s.done(); }
});

test('with a plan, local commits that publish would refuse park instead of waiting', () => {
  const s = setup({ files: ['src/a.js', '.github/workflows/w.yml'] });
  try {
    const old = s.sha;
    const g = (...a) => execFileSync('git', a, { cwd: s.d, stdio: 'ignore' });
    g('checkout', '-q', 'playbook/x');
    fs.writeFileSync(path.join(s.d, 'src', 'a.js'), 'z\n');
    g('commit', '-q', '-am', 'fix');
    g('checkout', '-q', 'main');
    const res = prLoop.step(s.d, 'x', { gh: stubGh(old), plan: [], fetch: () => null, log: () => {}, park: (reason) => park(s.d, 'x', { action: 'pr-loop', gate: null }, reason), ctx: {} });
    assert.strictEqual(res, 'parked');
    assert.match(s.feat().parked.reason, /publish will not push playbook\/x: it changes a control path/);
  } finally { s.done(); }
});

test('publish --state refuses a truncated archive, a backslash name, and a write through a symbolic link', () => {
  const zlib = require('node:zlib');
  const s = setup();
  const file = `${s.d}-state.tgz`;
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-outside-'));
  const run = (gz) => {
    fs.writeFileSync(file, gz);
    let out = '';
    const rc = main(['node', 'playbook', 'publish', '--state', file], { cwd: s.d, gh: stubGh(s.sha), stdout: { write: () => {} }, stderr: { write: (x) => { out += x; } } });
    return { rc, out };
  };
  try {
    const whole = zlib.gunzipSync(tarGz([{ name: '.playbook/big', data: 'b'.repeat(600) }]));
    let r = run(zlib.gzipSync(whole.subarray(0, 512 + 100)));
    assert.deepStrictEqual([r.rc, /truncated/.test(r.out)], [1, true], r.out);
    r = run(tarGz([{ name: 'docs/playbook\\x.md', data: 'x' }]));
    assert.deepStrictEqual([r.rc, /not a clean relative path/.test(r.out)], [1, true], r.out);
    let linked = true;
    fs.rmSync(path.join(s.d, 'docs', 'playbook'), { recursive: true, force: true });
    fs.mkdirSync(path.join(s.d, 'docs'), { recursive: true });
    try { fs.symlinkSync(outside, path.join(s.d, 'docs', 'playbook'), 'junction'); } catch { linked = false; }
    if (linked) {
      r = run(tarGz([{ name: 'docs/playbook/x/a.md', data: 'x' }]));
      assert.deepStrictEqual([r.rc, /docs[\\/]playbook is a symbolic link/.test(r.out)], [1, true], r.out);
      assert.deepStrictEqual(fs.readdirSync(outside), [], 'nothing written through the link');
    }
  } finally {
    fs.rmSync(file, { force: true });
    try { fs.unlinkSync(path.join(s.d, 'docs', 'playbook')); } catch { /* not linked */ }
    fs.rmSync(outside, { recursive: true, force: true });
    s.done();
  }
});
// ---- #57: PR loop follow-ups ----

test('repoOf reads https, ssh and scp remote URLs; anything else is null', () => {
  for (const [url, want] of [
    ['https://github.com/O/R.git', 'github.com/o/r'],
    ['https://github.com/o/r', 'github.com/o/r'],
    ['https://user@github.com:443/o/r.git/', 'github.com/o/r'],
    ['ssh://git@github.com/o/r.git', 'github.com/o/r'],
    ['ssh://git@ghe.example.com:2222/team/my.repo.git', 'ghe.example.com/team/my.repo'],
    ['git@github.com:o/r.git', 'github.com/o/r'],
    ['github.com:o/r', 'github.com/o/r'],
    ['git@github.com:o/r.git\n', 'github.com/o/r'],
  ]) assert.strictEqual(prLoop.repoOf(url), want, url);
  for (const url of ['/tmp/origin.git', 'C:/x/origin.git', 'C:\\x\\origin.git', 'file:///tmp/o/r.git', 'https://github.com/o', 'https://github.com/o/r/extra', '', null]) {
    assert.strictEqual(prLoop.repoOf(url), null, String(url));
  }
});

test('remoteRepo reads the configured remote', () => {
  const s = setup();
  try {
    assert.strictEqual(prLoop.remoteRepo(s.d), null, 'no origin remote');
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:o/r.git'], { cwd: s.d });
    execFileSync('git', ['remote', 'add', 'upstream', 'https://github.com/up/r.git'], { cwd: s.d });
    assert.strictEqual(prLoop.remoteRepo(s.d), 'github.com/o/r');
    main(['node', 'playbook', 'config', 'set', 'remote', 'upstream'], { cwd: s.d, stdout: { write: () => {} }, stderr: { write: () => {} } });
    assert.strictEqual(prLoop.remoteRepo(s.d), 'github.com/up/r');
  } finally { s.done(); }
});

test('a remote whose repository cannot be read parks; so does a PR from another repository', () => {
  const s = setup();
  try {
    const gh = stubGh(s.sha, { repo: null });
    const r = runStep(s, gh);
    assert.deepStrictEqual([r.res, gh.calls.length], ['parked', 0], 'no gh call without a repository');
    assert.match(s.feat().parked.reason, /The GitHub repository of remote origin could not be read from its URL/);
  } finally { s.done(); }
  const r = blocked({}, { repo: 'github.com/fork/r' }, /PR #9 is in github\.com\/o\/r, not in github\.com\/fork\/r, the repository of remote origin/);
  assert.strictEqual(r.statuses.length, 0);
  blocked({}, { view: { url: 'https://example.com/x' } }, /in an unknown repository/);
  // A merged PR in another repository does not end the feature.
  blocked({}, { repo: 'github.com/fork/r', view: { state: 'MERGED' } }, /not in github\.com\/fork\/r/);
});

test('publish does nothing on GitHub when the remote\'s repository cannot be read', () => {
  const s = setup();
  const o = withRemote(s, { pushBranch: false });
  try {
    const gh = stubGh(s.sha, { repo: null });
    const r = publish(s, gh, { pr: [{ slug: 'x', sha: s.sha, status: 'failure', description: 'x' }, { slug: 'x', sha: s.sha, merge: { number: 9 } }] });
    assert.strictEqual(r.rc, 1);
    assert.match(r.out, /the GitHub repository of remote origin could not be read/);
    assert.deepStrictEqual([gh.calls.length, o.remoteHead()], [0, null], 'no gh call, nothing pushed');
  } finally { o.done(); s.done(); }
});

test('a check pending past prPendingHours (default 24) parks with a reason', () => {
  const pending = { checks: [{ name: 'test', bucket: 'pending' }] };
  const s = setup();
  try {
    let t = Date.parse('2026-12-04T10:00:00Z');
    assert.strictEqual(runStep(s, stubGh(s.sha, pending), () => t).res, 'wait');
    assert.strictEqual(s.feat().prSeen.sha, s.sha, 'first seen, in the runner state');
    t += 23 * 3600000;
    assert.strictEqual(runStep(s, stubGh(s.sha, pending), () => t).res, 'wait');
    t += 2 * 3600000;
    const r = runStep(s, stubGh(s.sha, pending), () => t);
    assert.deepStrictEqual([r.res, r.merges.length], ['parked', 0]);
    assert.match(s.feat().parked.reason, /CI on PR #9 has been pending for more than 24 h \(since 2026-12-04T10:00:00\.000Z\)/);
    assert.ok(r.statuses[0].includes('state=failure'));
  } finally { s.done(); }
  const s2 = setup();
  try {
    assert.strictEqual(main(['node', 'playbook', 'config', 'set', 'prPendingHours', '2'], { cwd: s2.d, stdout: { write: () => {} }, stderr: { write: () => {} } }), 0);
    let t = Date.parse('2026-12-04T10:00:00Z');
    runStep(s2, stubGh(s2.sha, pending), () => t);
    t += 3 * 3600000;
    assert.strictEqual(runStep(s2, stubGh(s2.sha, pending), () => t).res, 'parked');
    assert.match(s2.feat().parked.reason, /more than 2 h/);
    let err = '';
    assert.strictEqual(main(['node', 'playbook', 'config', 'set', 'prPendingHours', '0'], { cwd: s2.d, stdout: { write: () => {} }, stderr: { write: (x) => { err += x; } } }), 1);
    assert.match(err, /prPendingHours must be a number of hours > 0/);
  } finally { s2.done(); }
});

test('resume --done ends a feature parked in the PR loop, records who and why, and only a person can run it', () => {
  const s = setup();
  const cli = (...a) => { let out = ''; let err = ''; const code = main(['node', 'playbook', ...a], { cwd: s.d, stdout: { write: (x) => { out += x; } }, stderr: { write: (x) => { err += x; } } }); return { code, out, err }; };
  try {
    assert.match(cli('resume', '--feature', 'x', '--done', 'merged').err, /x is not parked/);
    park(s.d, 'x', { action: 'pr-loop', gate: null }, 'PR #9 has base release/1');
    assert.match(cli('resume', '--feature', 'x', '--done').err, /usage: resume \[--feature <slug>\] --done <why it is done/);
    const c = cli('resume', '--feature', 'x', '--done', 'merged', 'into', 'release/1', 'by', 'hand');
    assert.strictEqual(c.code, 0, c.err);
    const f = s.feat();
    assert.deepStrictEqual([f.parked, f.pr.state, f.pr.by, f.pr.reason], [null, 'merged', 'human', 'merged into release/1 by hand']);
    assert.strictEqual(prLoop.inPrPhase(f), false, 'the PR loop no longer reads it');
    const rec = evidence.read(s.d, 'x').pop();
    assert.deepStrictEqual([rec.type, rec.by, rec.who, rec.reason], ['done', 'human', 't t@t', 'merged into release/1 by hand']);
    assert.deepStrictEqual(evidence.verify(s.d, 'x', f), []);
    assert.match(fs.readFileSync(path.join(s.d, 'docs', 'playbook', 'x', 'questions.md'), 'utf8'), /marked done by a person \(t t@t\)\n\nmerged into release\/1 by hand/);
  } finally { s.done(); }
  // A feature parked before its PR (a gate, the build) is not ended this way.
  const s2 = setup();
  try {
    state.update(s2.d, (st) => { st.features.x.gates.release.status = 'awaiting-approval'; });
    park(s2.d, 'x', { action: 'await-approval', gate: 'release' }, 'a person approves');
    let err = '';
    assert.strictEqual(main(['node', 'playbook', 'resume', '--feature', 'x', '--done', 'x'], { cwd: s2.d, stdout: { write: () => {} }, stderr: { write: (x) => { err += x; } } }), 1);
    assert.match(err, /x is not in the PR loop/);
  } finally { s2.done(); }
  // Headless agents cannot run it: the relay refuses resume, and H1 denies it through the shell.
  assert.match(require('../lib/relay').refusal(['resume', '--done', 'x']), /not a headless agent/);
  const guards = require('../lib/guards');
  assert.strictEqual(guards.decideApprovalCommand('node bin/playbook.js resume --feature x --done merged'), guards.DENY_REASON);
});

// ---- #69: PR loop follow-ups 2 ----

test('resume after a pending-limit park starts the limit again; the next run waits instead of parking at once', () => {
  const pending = { checks: [{ name: 'test', bucket: 'pending' }] };
  const s = setup();
  try {
    let t = Date.parse('2026-12-04T10:00:00Z');
    runStep(s, stubGh(s.sha, pending), () => t);
    t += 25 * 3600000;
    assert.strictEqual(runStep(s, stubGh(s.sha, pending), () => t).res, 'parked');
    assert.match(s.feat().parked.reason, /then resume, which starts the limit again/);
    assert.strictEqual(main(['node', 'playbook', 'resume', '--feature', 'x', 're-ran', 'CI'], { cwd: s.d, stdout: { write: () => {} }, stderr: { write: () => {} } }), 0);
    assert.deepStrictEqual([s.feat().parked, s.feat().prSeen], [null, undefined], 'resume clears the park and the first-seen time');
    assert.strictEqual(runStep(s, stubGh(s.sha, pending), () => t).res, 'wait', 'same head, still pending: a new window');
    assert.strictEqual(s.feat().prSeen.at, new Date(t).toISOString());
  } finally { s.done(); }
});

test('a remote host gh has no login for (an ssh alias) parks with the reason instead of waiting', () => {
  const s = setup();
  try {
    const gh = stubGh(s.sha, { repo: 'work-github/o/r' });
    const exec = gh.exec;
    gh.exec = (args) => {
      if (args[0] === 'pr' && args[1] === 'view') { gh.calls.push(args); return { code: 1, out: '', err: 'error connecting to work-github\ncheck your internet connection' }; }
      if (args[0] === 'auth') { gh.calls.push(args); return { code: 1, out: '', err: 'You are not logged into any accounts on work-github' }; }
      return exec(args);
    };
    const r = runStep(s, gh);
    assert.deepStrictEqual([r.res, r.statuses.length], ['parked', 0]);
    assert.deepStrictEqual(gh.calls[1], ['auth', 'status', '--hostname=work-github']);
    assert.match(s.feat().parked.reason, /gh has no login for host work-github, read from the remote URL \(error connecting to work-github\)\. If work-github is an ssh alias/);
  } finally { s.done(); }
  // Logged in to the host: a failed read is transient, so the loop waits; github.com is never asked.
  const s2 = setup();
  try {
    for (const [repo, auth] of [['ghe.example.com/o/r', { code: 0, out: '', err: 'Logged in to ghe.example.com' }], ['github.com/o/r', null]]) {
      const calls = [];
      const gh = { repo, calls, exec: (args) => { calls.push(args); return args[0] === 'auth' ? auth : { code: 4, out: '', err: 'To get started with GitHub CLI, please run:  gh auth login' }; } };
      assert.strictEqual(runStep(s2, gh).res, 'wait', repo);
      assert.strictEqual(calls.some((c) => c[0] === 'auth'), repo !== 'github.com/o/r', repo);
    }
  } finally { s2.done(); }
  // A host that is not a plain host name parks without asking gh.
  const s3 = setup();
  try {
    const calls = [];
    const gh = { repo: 'work_github/o/r', calls, exec: (args) => { calls.push(args); return { code: 1, out: '', err: 'error connecting to work_github' }; } };
    assert.strictEqual(runStep(s3, gh).res, 'parked');
    assert.strictEqual(calls.length, 1, 'no gh auth status');
    assert.match(s3.feat().parked.reason, /names host "work_github", which is not a host name gh can use/);
  } finally { s3.done(); }
});

test('review threads on GitHub Enterprise are read from the PR\'s own host; ghEnv pins GH_HOST', () => {
  const gpr = require('../lib/github-pr');
  const calls = [];
  const gh = { exec: (args) => {
    calls.push(args);
    if (args[0] === 'pr') return { code: 0, out: JSON.stringify({ url: 'https://ghe.example.com/team/r/pull/12' }), err: '' };
    return { code: 0, out: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }), err: '' };
  } };
  assert.strictEqual(gpr.reviewThreads(gh, 'playbook/x').state, 'ok');
  const g = calls[1];
  assert.deepStrictEqual([g.slice(0, 4), g.slice(6)], [['api', 'graphql', '--hostname', 'ghe.example.com'], ['-f', 'owner=team', '-f', 'name=r', '-F', 'number=12']]);
  const saved = process.env.GH_HOST;
  process.env.GH_HOST = 'stray.example.com';
  try {
    assert.strictEqual(gpr.ghEnv('ghe.example.com/team/r').GH_HOST, 'ghe.example.com');
    assert.strictEqual(gpr.ghEnv('github.com/o/r').GH_HOST, undefined, 'an inherited GH_HOST is dropped for github.com');
  } finally { if (saved === undefined) delete process.env.GH_HOST; else process.env.GH_HOST = saved; }
  assert.strictEqual(gpr.ghEnv(null), undefined);
});

// A fake gh first on PATH: a copy of node named gh, which a preloaded recorder (NODE_OPTIONS)
// turns into a gh that logs its arguments and GH_REPO, and answers from a prefix list.
function fakeGh(answers) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-fakegh-')));
  fs.copyFileSync(process.execPath, path.join(dir, process.platform === 'win32' ? 'gh.exe' : 'gh'));
  fs.writeFileSync(path.join(dir, 'answers.json'), JSON.stringify(answers));
  const rec = path.join(dir, 'rec.js');
  fs.writeFileSync(rec, [
    "const fs = require('fs'); const path = require('path');",
    "if (/^gh(\\.exe)?$/i.test(path.basename(process.execPath))) {",
    "  const dir = path.dirname(process.execPath);",
    "  const args = [path.basename(process.argv[1]), ...process.argv.slice(2)];",
    "  fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ args, GH_REPO: process.env.GH_REPO || null }) + '\\n');",
    "  const a = args.join(' ');",
    "  const hit = JSON.parse(fs.readFileSync(path.join(dir, 'answers.json'), 'utf8')).find(([p]) => a.startsWith(p));",
    "  if (hit) fs.writeSync(1, hit[1]);",
    '  process.exit(hit ? 0 : 1);',
    '}',
  ].join('\n'));
  const saved = { PATH: process.env.PATH, Path: process.env.Path, NODE_OPTIONS: process.env.NODE_OPTIONS, GH_REPO: process.env.GH_REPO, GH_HOST: process.env.GH_HOST };
  delete process.env.GH_REPO;
  delete process.env.GH_HOST;
  const p = `${dir}${path.delimiter}${saved.PATH || saved.Path}`;
  process.env.PATH = p;
  if (saved.Path !== undefined) process.env.Path = p;
  process.env.NODE_OPTIONS = `--require "${rec.replace(/\\/g, '/')}"`;
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  const calls = () => { try { return fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return { calls, done: () => { restore(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('a real gh process gets GH_REPO = the remote\'s repository from publish, the PR loop and pr checks', () => {
  const s = setup();
  const o = withRemote(s);
  const g = (...a) => execFileSync('git', a, { cwd: s.d, stdio: 'ignore' });
  // Fetch URL on GitHub (what GH_REPO is read from); pushes go to the local bare repository, and
  // ssh is refused so the policy fetch fails at once with no network (the PR loop then parks).
  g('remote', 'set-url', 'origin', 'git@github.com:O/R.git');
  g('remote', 'set-url', '--push', 'origin', `${s.d}-origin.git`);
  g('config', 'protocol.ssh.allow', 'never');
  const stub = stubGh(s.sha);
  const fake = fakeGh(['pr view playbook/x --json url', 'pr view', 'pr checks', 'api graphql', 'pr diff', 'api -X POST', 'pr comment', 'pr merge'].map((p) => [p, stub.exec(p.split(' ')).out]).concat([['pr list', '[]'], ['issue list', '[]']]));
  try {
    fs.writeFileSync(path.join(s.d, '.playbook', 'publish.json'), JSON.stringify({ at: 'now', queue: [], pr: [{ slug: 'x', sha: s.sha, merge: { number: 9, strategy: 'merge', tier: 'L0' } }] }));
    let out = '';
    main(['node', 'playbook', 'publish'], { cwd: s.d, stdout: { write: (x) => { out += x; } }, stderr: { write: (x) => { out += x; } } });
    main(['node', 'playbook', 'pr', 'checks', '--feature', 'x'], { cwd: s.d, stdout: { write: (x) => { out += x; } }, stderr: { write: (x) => { out += x; } } });
    const calls = fake.calls();
    const seen = new Set(calls.map((c) => c.args.slice(0, 2).join(' ')));
    for (const want of ['pr view', 'pr checks', 'api graphql', 'api -X']) assert.ok(seen.has(want), `${want} ran through the fake gh\n${out}`);
    assert.deepStrictEqual([...new Set(calls.map((c) => c.GH_REPO))], ['github.com/o/r'], out);
    // metrics and the github tracker (without tracker.repo) are pinned the same way.
    assert.deepStrictEqual(require('../lib/metrics').mergedPrs(s.d), []);
    assert.strictEqual(require('../lib/tracker/github').github({},{ root: s.d }).find({ title: 'T' }).key, null);
    assert.deepStrictEqual(fake.calls().slice(-2).map((c) => [c.args.slice(0, 2).join(' '), c.GH_REPO]), [['pr list', 'github.com/o/r'], ['issue list', 'github.com/o/r']]);
    // A person-run path without a readable remote warns and falls back to gh's default repository.
    g('remote', 'remove', 'origin');
    let err = '';
    assert.strictEqual(main(['node', 'playbook', 'pr', 'checks', '--feature', 'x'], { cwd: s.d, stdout: { write: () => {} }, stderr: { write: (x) => { err += x; } } }), 0);
    assert.match(err, /warning: the GitHub repository of remote origin could not be read from its URL .*; gh uses its own default repository/);
    assert.deepStrictEqual(fake.calls().pop(), { args: ['pr', 'checks', 'playbook/x', '--json', 'name,bucket,link,workflow'], GH_REPO: null });
  } finally { fake.done(); o.done(); s.done(); }
});