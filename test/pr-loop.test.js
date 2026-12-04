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
// A stub gh for one PR. o overrides: view, checks, threads, diff, merge, status.
function stubGh(sha, o = {}) {
  const calls = [];
  const pr = { number: 9, url: PR_URL, state: 'OPEN', isDraft: false, headRefOid: sha, baseRefName: 'main', isCrossRepository: false, reviewDecision: '', ...(o.view || {}) };
  const exec = (args) => {
    calls.push(args);
    const a = args.join(' ');
    if (a.startsWith('pr view') && args.includes('url')) return { code: 0, out: JSON.stringify({ url: PR_URL }), err: '' };
    if (a.startsWith('pr view')) return { code: 0, out: JSON.stringify(pr), err: '' };
    if (a.startsWith('pr checks')) return { code: 0, out: JSON.stringify('checks' in o ? o.checks : [{ name: 'test', bucket: 'pass' }]), err: '' };
    if (a.startsWith('api graphql')) return { code: 0, out: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: o.threads || [] } } } } }), err: '' };
    if (a.startsWith('pr diff')) return { code: 0, out: (o.diff || ['src/a.js']).join('\n') + '\n', err: '' };
    if (a.startsWith('api -X POST')) return { code: o.status === false ? 1 : 0, out: '{}', err: o.status === false ? 'HTTP 403' : '' };
    if (a.startsWith('pr merge')) return { code: o.merge === false ? 1 : 0, out: '', err: o.merge === false ? 'head commit changed' : '' };
    return { code: 1, out: '', err: `unexpected gh ${a}` };
  };
  return { calls, exec };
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

test('gh missing: the step waits, parks nothing and merges nothing', () => {
  const s = setup();
  try {
    const gh = { calls: [], exec: (a) => { gh.calls.push(a); return { code: null, out: '', err: 'gh is not installed' }; } };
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
