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
function setup({ files = ['src/a.js'], policy = POLICY, keepLedger = false, baseline = { failing: [], count: 0, exit: 0 }, proposed = null, strategy = null } = {}) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-prloop-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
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
  if (policy) fs.writeFileSync(path.join(d, 'playbook-policy.yaml'), policy);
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
  const pr = { number: 9, url: PR_URL, state: 'OPEN', isDraft: false, headRefOid: sha, reviewDecision: '', ...(o.view || {}) };
  const exec = (args) => {
    calls.push(args);
    const a = args.join(' ');
    if (a.startsWith('pr view') && args.includes('url')) return { code: 0, out: JSON.stringify({ url: PR_URL }), err: '' };
    if (a.startsWith('pr view')) return { code: 0, out: JSON.stringify(pr), err: '' };
    if (a.startsWith('pr checks')) return { code: 0, out: JSON.stringify(o.checks || [{ name: 'test', bucket: 'pass' }]), err: '' };
    if (a.startsWith('api graphql')) return { code: 0, out: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: o.threads || [] } } } } }), err: '' };
    if (a.startsWith('pr diff')) return { code: 0, out: (o.diff || ['src/a.js']).join('\n') + '\n', err: '' };
    if (a.startsWith('api -X POST')) return { code: o.status === false ? 1 : 0, out: '{}', err: o.status === false ? 'HTTP 403' : '' };
    if (a.startsWith('pr merge')) return { code: o.merge === false ? 1 : 0, out: '', err: o.merge === false ? 'head commit changed' : '' };
    return { code: 1, out: '', err: `unexpected gh ${a}` };
  };
  return { calls, exec };
}

function runStep(s, gh) {
  const logs = [];
  const res = prLoop.step(s.d, 'x', { gh, log: (l) => logs.push(l), park: (reason) => park(s.d, 'x', { action: 'pr-loop', gate: null }, reason), ctx: {} });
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
  const r = blocked({ policy: '- tier: L0\n  policy: [spec]\n' }, {}, /\(a\) the policy does not allow auto-merge at L0/);
  assert.ok(r.statuses[0].includes('state=failure'), 'the status check fails');
  blocked({ policy: null }, {}, /\(a\)/);
  blocked({ policy: '- tier: L0\n  autoMerge: maybe\n' }, {}, /\(a\) the policy file is invalid/);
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
  blocked({}, { checks: [] }, /\(f\) CI is not green \(no checks reported\)/);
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
