'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const state = require('../lib/state');
const guards = require('../lib/guards');

const root = path.join(__dirname, '..');
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });

const st = (review, release, by = 'human') => {
  const f = state.newFeature('x', 'X');
  f.gates.review.status = review;
  f.gates.release.status = release;
  if (release === 'approved') f.approvals.push({ gate: 'release', hash: 'sha256:x', at: '2026-01-01T00:00:00.000Z', by, tier: 'L0' });
  return { version: 1, activeFeature: 'x', features: { x: f } };
};
const dec = (toolName, toolInput, o = {}) => guards.decideRelease({
  toolName, toolInput, state: o.state || st('approved', 'approved'), slug: 'x', approvedChanges: o.ac || [],
});

test('decideRelease dev allows', () => {
  assert.strictEqual(dec('mcp__deploy-dev__release', { version: '1' }).decision, 'allow');
});
test('decideRelease staging requires threat checks before asking', () => {
  const r = dec('mcp__deploy_staging__release', { version: '1.2' });
  assert.equal(r.decision, 'deny');
});
test('decideRelease unknown env asks', () => {
  const r = dec('mcp__foo__release', { version: '1' });
  assert.deepStrictEqual(r, { decision: 'ask', reason: 'Release target not recognised (mcp__foo__release): confirm' });
});
test('decideRelease prod denies without ticket', () => {
  const r = dec('mcp__deploy-prod__release', { version: '1', ticket: 'T-1' });
  assert.strictEqual(r.decision, 'deny');
  assert.strictEqual(r.reason, 'Production needs an approved change ticket for 1 in release/approved-changes.json (release manager).');
});
test('decideRelease prod denies when gates not approved', () => {
  const r = dec('mcp__deploy-prod__release', { version: '1', ticket: 'T-1' }, { state: st('approved', 'pending'), ac: [{ ticket: 'T-1', version: '1' }] });
  assert.strictEqual(r.decision, 'deny');
  assert.match(r.reason, /review and release gates approved first \(current: review approved, release pending\)/);
});
test('decideRelease prod denies a release gate approved by policy, even with a ticket', () => {
  const ac = [{ ticket: 'T-1', version: '1' }];
  const r = dec('mcp__deploy-prod__release', { version: '1', ticket: 'T-1' }, { state: st('approved', 'approved', 'policy:playbook-policy.yaml@abc'), ac });
  assert.strictEqual(r.decision, 'deny');
  assert.match(r.reason, /approved by a person \(it was approved by policy:playbook-policy\.yaml@abc\)/);
  // A later human approval (after a reopen) is what counts.
  const s2 = st('approved', 'approved', 'policy:p@1');
  s2.features.x.approvals.push({ gate: 'release', by: 'human' });
  assert.strictEqual(dec('mcp__deploy-prod__release', { version: '1', ticket: 'T-1' }, { state: s2, ac }).decision, 'allow');
  const s3 = st('approved', 'approved');
  s3.features.x.approvals = [];
  assert.match(dec('mcp__deploy-prod__release', { version: '1', ticket: 'T-1' }, { state: s3, ac }).reason, /approved by nobody/);
});
test('decideRelease prod denies on version mismatch', () => {
  const r = dec('mcp__deploy-prod__release', { version: '2', ticket: 'T-1' }, { ac: [{ ticket: 'T-1', version: '1' }] });
  assert.strictEqual(r.decision, 'deny');
});
test('decideRelease prod allows with gates and ticket (trimmed)', () => {
  const r = dec('mcp__plugin_x_deploy_prod__release', { version: ' 1 ', ticket: 'T-1' }, { ac: [{ ticket: 'T-1', version: '1' }] });
  assert.strictEqual(r.decision, 'allow');
});

function repo() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-rel-')));
  sh(d, 'init', '-q');
  sh(d, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'i');
  return d;
}
function withRepo(withState, fn) {
  const d = repo();
  try {
    if (withState) {
      fs.mkdirSync(path.join(d, '.playbook'), { recursive: true });
      fs.writeFileSync(path.join(d, '.playbook', 'state.json'), JSON.stringify(st('approved', 'approved')));
    }
    fn(d);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
function hook(cwd, tool_name, tool_input) {
  const r = spawnSync(process.execPath, [path.join(root, 'hooks', 'release-gate.js')], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, cwd, tool_input }), encoding: 'utf8',
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

test('hook: prod allowed with approved ticket', () => withRepo(true, (d) => {
  fs.mkdirSync(path.join(d, 'release'));
  fs.writeFileSync(path.join(d, 'release', 'approved-changes.json'), JSON.stringify([{ ticket: 'T-1', version: '1.0' }]));
  const o = hook(d, 'mcp__deploy-prod__release', { version: '1.0', ticket: 'T-1' });
  assert.strictEqual(o.permissionDecision, 'allow');
}));
test('hook: staging denies missing security evidence', () => withRepo(true, (d) => {
  const o = hook(d, 'mcp__deploy-staging__release', { version: '1.0' });
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /threat-check/);
}));
test('hook: prod denied without approved-changes file', () => withRepo(true, (d) => {
  const o = hook(d, 'mcp__deploy-prod__release', { version: '1.0', ticket: 'T-1' });
  assert.strictEqual(o.permissionDecision, 'deny');
}));
test('hook: invalid approved-changes json denies prod', () => withRepo(true, (d) => {
  fs.mkdirSync(path.join(d, 'release'));
  fs.writeFileSync(path.join(d, 'release', 'approved-changes.json'), '{nope');
  assert.strictEqual(hook(d, 'mcp__deploy-prod__release', { version: '1', ticket: 'T' }).permissionDecision, 'deny');
}));
test('hook: no state is a no-op', () => withRepo(false, (d) => {
  assert.strictEqual(hook(d, 'mcp__deploy-prod__release', { version: '1.0', ticket: 'T-1' }), null);
}));

test('decideRelease asks checkTicket last, only for a production release that passed every other check', () => {
  const seen = [];
  const check = (t) => { seen.push(t); return t === 'CHG-2' ? 'Change ticket CHG-2 is "Open" in JIRA' : null; };
  const ac = [{ ticket: 'CHG-1', version: '1' }, { ticket: 'CHG-2', version: '1' }];
  const d = (tool, ti, o = {}) => guards.decideRelease({ toolName: tool, toolInput: ti, state: o.state || st('approved', 'approved'), slug: 'x', approvedChanges: ac, checkTicket: check });
  assert.strictEqual(d('mcp__deploy-prod__release', { version: '1', ticket: 'CHG-1' }).decision, 'allow');
  assert.deepStrictEqual(d('mcp__deploy-prod__release', { version: '1', ticket: 'CHG-2' }), { decision: 'deny', reason: 'Change ticket CHG-2 is "Open" in JIRA' });
  d('mcp__deploy-dev__release', { version: '1', ticket: 'CHG-1' });
  d('mcp__deploy-prod__release', { version: '1', ticket: 'CHG-1' }, { state: st('approved', 'pending') });
  d('mcp__deploy-prod__release', { version: '9', ticket: 'CHG-1' });
  assert.deepStrictEqual(seen, ['CHG-1', 'CHG-2']);
});

test('ticketCheck: off without tracker.changeStatuses; checks the JIRA status; fails closed', () => withRepo(false, (d) => {
  const { ticketCheck } = require('../hooks/release-gate');
  const { jira } = require('../lib/tracker/jira');
  const cfg = (o) => { fs.mkdirSync(path.join(d, '.playbook'), { recursive: true }); fs.writeFileSync(path.join(d, '.playbook', 'config.json'), JSON.stringify(o)); };
  cfg({ tracker: 'jira' });
  assert.strictEqual(ticketCheck(d), undefined);
  cfg({ tracker: 'jira', 'tracker.project': 'PROJ', 'tracker.changeStatuses': 'Approved, Scheduled' });
  const statuses = { 'CHG-1': 'scheduled', 'CHG-2': 'Open' };
  const exec = (req) => {
    const k = /\/issue\/([^/?]+)/.exec(req.url)[1];
    return statuses[k] ? { status: 200, text: JSON.stringify({ fields: { status: { name: statuses[k] } } }) } : { status: 404, text: '{"errorMessages":["Issue does not exist"]}' };
  };
  const vars = { JIRA_BASE_URL: 'https://jira.acme.test', JIRA_PAT: 'pat-SECRET-9' };
  const check = ticketCheck(d, { tracker: jira({ project: 'PROJ' }, { exec, vars }) });
  assert.strictEqual(check('CHG-1'), null);
  assert.strictEqual(check('CHG-2'), 'Change ticket CHG-2 is "Open" in JIRA; production needs one of: approved, scheduled.');
  assert.match(check('CHG-3'), /JIRA did not answer: .*HTTP 404 Issue does not exist/);
  const down = ticketCheck(d, { tracker: jira({ project: 'PROJ' }, { vars, exec: () => { throw new Error('connect ECONNREFUSED'); } }) });
  assert.match(down('CHG-1'), /^Production needs change ticket CHG-1 confirmed in JIRA, and JIRA did not answer: .*ECONNREFUSED/);
  cfg({ tracker: 'github', 'tracker.changeStatuses': 'Approved' });
  assert.match(ticketCheck(d)('CHG-1'), /the tracker is github; the change ticket check needs tracker jira/);
}));

test('hook: a JIRA that accepts and never answers is denied well inside the 10 s hook timeout', async () => {
  // The kernel completes the connection from the listen backlog while spawnSync blocks this process.
  const server = require('node:net').createServer(() => { /* never answers */ });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    withRepo(true, (d) => {
      fs.mkdirSync(path.join(d, 'release'));
      fs.writeFileSync(path.join(d, 'release', 'approved-changes.json'), JSON.stringify([{ ticket: 'CHG-1', version: '1.0' }]));
      fs.writeFileSync(path.join(d, '.playbook', 'config.json'), JSON.stringify({ tracker: 'jira', 'tracker.project': 'PROJ', 'tracker.changeStatuses': 'Approved' }));
      const t0 = Date.now();
      const r = spawnSync(process.execPath, [path.join(root, 'hooks', 'release-gate.js')], {
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'mcp__deploy-prod__release', cwd: d, tool_input: { version: '1.0', ticket: 'CHG-1' } }),
        encoding: 'utf8', timeout: 20000, env: { ...process.env, JIRA_BASE_URL: `http://127.0.0.1:${server.address().port}`, JIRA_PAT: 'pat-SECRET-5', JIRA_EMAIL: '', JIRA_API_TOKEN: '' },
      });
      const ms = Date.now() - t0;
      const o = JSON.parse(r.stdout).hookSpecificOutput;
      assert.strictEqual(o.permissionDecision, 'deny');
      assert.match(o.permissionDecisionReason, /JIRA did not answer: .*no answer in 4 s/);
      assert.ok(ms < 8000, `denied after ${ms} ms; the hook timeout is 10 s`);
    });
  } finally { server.close(); }
});

test('hook: an unparseable config.json denies prod', () => withRepo(true, (d) => {
  fs.mkdirSync(path.join(d, 'release'));
  fs.writeFileSync(path.join(d, 'release', 'approved-changes.json'), JSON.stringify([{ ticket: 'CHG-1', version: '1.0' }]));
  fs.writeFileSync(path.join(d, '.playbook', 'config.json'), '{"tracker.changeStatuses": "Approved",');
  const o = hook(d, 'mcp__deploy-prod__release', { version: '1.0', ticket: 'CHG-1' });
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /invalid JSON/);
}));

test('hook: with tracker.changeStatuses set and JIRA unreachable, prod is denied', () => withRepo(true, (d) => {
  fs.mkdirSync(path.join(d, 'release'));
  fs.writeFileSync(path.join(d, 'release', 'approved-changes.json'), JSON.stringify([{ ticket: 'CHG-1', version: '1.0' }]));
  fs.writeFileSync(path.join(d, '.playbook', 'config.json'), JSON.stringify({ tracker: 'jira', 'tracker.project': 'PROJ', 'tracker.changeStatuses': 'Approved' }));
  const r = spawnSync(process.execPath, [path.join(root, 'hooks', 'release-gate.js')], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'mcp__deploy-prod__release', cwd: d, tool_input: { version: '1.0', ticket: 'CHG-1' } }),
    encoding: 'utf8', env: { ...process.env, JIRA_BASE_URL: 'http://127.0.0.1:1', JIRA_PAT: 'pat-SECRET-4', JIRA_EMAIL: '', JIRA_API_TOKEN: '' },
  });
  const o = JSON.parse(r.stdout).hookSpecificOutput;
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /JIRA did not answer/);
  assert.ok(!o.permissionDecisionReason.includes('SECRET'));
}));

test('test and staging need fresh passing checks for this version, environment and commit', () => withRepo(true, d => {
  const cli = (...args) => spawnSync(process.execPath, [path.join(root, 'bin/playbook.js'), ...args],
    {cwd: d, encoding: 'utf8'});
  const check = env => cli('threat-check', env, '--version', '1.0');
  const deploy = (env, version = '1.0') => hook(d, 'mcp__deploy-' + env + '__release', {version}).permissionDecision;
  assert.equal(deploy('test'), 'deny');
  assert.equal(check('test').status, 1);
  const script = path.join(d, 'security.cjs');
  const report = {
    checkedAt: new Date().toISOString(), vendor: 'pass', kev: 'pass', dependencies: 'pass',
    regression: 'pass', tests: 3, unresolved: 0,
  };
  const emit = obj => fs.writeFileSync(script, 'console.log(' + JSON.stringify(JSON.stringify(obj)) + ')');
  assert.equal(cli('config', 'set', 'threatTest', 'node security.cjs').status, 0);
  for (const env of ['test', 'staging']) {
    emit(report);
    const run = check(env);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(deploy(env), 'ask');
    assert.equal(cli('threat-check', env, '--version', '1.0', '--verify').status, 0);
    const codex = spawnSync(process.execPath, [path.join(root, 'adapters/codex/release-gate.js')], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd: d, tool_name: 'mcp__deploy-' + env + '__release',
        tool_input: { version: '1.0' } }), encoding: 'utf8',
    });
    const decision = JSON.parse(codex.stdout).hookSpecificOutput;
    assert.equal(decision.permissionDecision, 'deny');
    assert.match(decision.permissionDecisionReason, /human confirmation/);
    assert.equal(deploy(env, '2.0'), 'deny');
    if (env === 'test') assert.equal(deploy('staging'), 'deny');
  }
  for (const patch of [{kev:'fail'}, {vendor:null}, {dependencies:'skipped'}, {regression:'fail'}, {checkedAt:'invalid'}, {tests:0}, {unresolved:1},
    {checkedAt:'2020-01-01T00:00:00Z'}, {checkedAt:'2099-01-01T00:00:00Z'}]) {
    emit({...report, ...patch});
    assert.equal(check('test').status, 1);
    assert.equal(deploy('test'), 'deny');
  }
  fs.writeFileSync(script, 'process.exit(1)');
  assert.equal(check('staging').status, 1);
  assert.equal(deploy('staging'), 'deny');
  emit(report);
  assert.equal(check('test').status, 0);
  sh(d, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'next');
  assert.equal(deploy('test'), 'deny');
}));
