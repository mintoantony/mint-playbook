'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { main } = require('../bin/playbook');
const relay = require('../lib/relay');

const BIN = path.join(__dirname, '..', 'bin', 'playbook.js');
const SANDBOX = {
  sandbox: {
    enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true,
    filesystem: { denyWrite: ['.playbook/**', 'playbook-policy.yaml', 'release/approved-changes.json', 'docs/playbook/*/evidence.jsonl', '.claude/settings.json', '.claude/settings.local.json', 'docs/playbook/queue.md', 'src/auth/**'] },
  },
};

// A stand-in for srt: it records its arguments and the settings file, then runs the command.
const SRT = `
const fs = require('fs'); const { spawnSync } = require('child_process');
const a = process.argv.slice(2);
const settings = JSON.parse(fs.readFileSync(a[a.indexOf('--settings') + 1], 'utf8'));
const cmd = a[a.indexOf('-c') + 1];
fs.appendFileSync(process.env.SRT_LOG, JSON.stringify({ a, settings, cmd }) + '\\n');
const r = spawnSync(cmd, { shell: true, stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
`;

// A stand-in for `claude -p`: it records how it was called and acts out STUB_MODE.
const STUB = `
const fs = require('fs'); const path = require('path'); const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ args, headless: process.env.PLAYBOOK_HEADLESS, root: process.env.PLAYBOOK_HEADLESS_ROOT, relay: !!process.env.PLAYBOOK_RELAY, ghToken: !!(process.env.GH_TOKEN || process.env.GITHUB_TOKEN) }) + '\\n');
const pb = (...a) => spawnSync(process.execPath, [process.env.STUB_BIN, ...a], { encoding: 'utf8' });
const mode = process.env.STUB_MODE;
const cost = Number(process.env.STUB_COST || '1');
let result = 'ok';
if (mode === 'intent') {
  const slug = 'x';
  fs.mkdirSync(path.join('docs', 'playbook', slug), { recursive: true });
  fs.writeFileSync(path.join('docs', 'playbook', slug, 'intent.md'), 'intent');
  const r = pb('request', 'intent', '--feature', slug);
  result = 'requested: ' + r.status;
} else if (mode === 'triage') {
  result = 'KIND: bugfix\\nTIER: L2';
} else if (mode === 'question') {
  result = 'I need input.\\nQUESTION: Which database should it use?';
} else if (mode === 'norepro') {
  result = 'The steps pass here.\\nQUESTION: Could not reproduce: ran the issue steps and npm test; both pass';
} else if (mode === 'approve') {
  const r = pb('approve', 'intent');
  result = 'approve exit ' + r.status + ' ' + r.stderr.trim();
} else if (mode === 'shell') {
  pb('config', 'set', 'test', 'node -e "1"');
  // A forged result in the request is ignored: the runner runs the suite and records its own.
  fs.writeFileSync(path.join(process.env.PLAYBOOK_RELAY, 'req-0-forged.json'), JSON.stringify({ argv: ['suite', 'baseline'], cwd: process.cwd(), code: 0, out: '# fail 0', failing: [] }));
  pb('suite', 'baseline');
  pb('proof', 'T1');
  pb('sync');
} else if (mode === 'hang') {
  setTimeout(() => {}, 60000);
  return;
} else if (mode === 'garbage') {
  process.stdout.write('not json');
  process.exit(0);
} else if (mode === 'fail') {
  process.exit(3);
} else if (mode === 'autherr') {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Fix external API key', total_cost_usd: 0 }));
  process.exit(1);
}
process.stdout.write(JSON.stringify({ result, total_cost_usd: cost, is_error: false }));
`;

function setup() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-run-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  const home = path.join(d, '..', `${path.basename(d)}-home`);
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(d, '.claude'));
  fs.writeFileSync(path.join(d, '.claude', 'settings.json'), JSON.stringify(SANDBOX));
  const stub = path.join(home, 'claude-stub.js');
  fs.writeFileSync(stub, STUB);
  const log = path.join(home, 'calls.jsonl');
  const srt = path.join(home, 'srt-stub.js');
  fs.writeFileSync(srt, SRT);
  process.env.SRT_LOG = path.join(home, 'srt.jsonl');
  const ctx = {
    cwd: d, preflight: { home, platform: 'linux', managed: path.join(home, 'managed.json'), env: {}, exists: () => false },
    claude: [process.execPath, stub],
    srt: [process.execPath, srt],
    stageTimeoutMs: 4000,
  };
  const cli = (...argv) => {
    let out = '';
    let err = '';
    const rc = main(['node', 'playbook', ...argv], { ...ctx, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return Promise.resolve(rc).then((code) => ({ code, out, err }));
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const stage = (mode, cost = 1) => {
    Object.assign(process.env, { STUB_LOG: log, STUB_BIN: BIN, STUB_MODE: mode, STUB_COST: String(cost) });
  };
  const st = () => JSON.parse(fs.readFileSync(path.join(d, '.playbook', 'state.json'), 'utf8'));
  const done = () => { fs.rmSync(d, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); };
  const srtCalls = () => (fs.existsSync(process.env.SRT_LOG) ? fs.readFileSync(process.env.SRT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { d, ctx, cli, calls, srtCalls, stage, st, done };
}

async function withSetup(fn) {
  const s = setup();
  try {
    assert.strictEqual((await s.cli('init', 'x', '--title', 'X')).code, 0);
    await s.cli('config', 'set', 'maxRunUsd', '10');
    await s.cli('config', 'set', 'maxStageUsd', '4');
    await fn(s);
  } finally { s.done(); }
}

// The queue (L3-9): with feature x parked, the runner takes the next item from docs/playbook/queue.md.
function queued(s) {
  const st = s.st();
  st.features.x.parked = { reason: 'test', at: 'now' };
  fs.writeFileSync(path.join(s.d, '.playbook', 'state.json'), JSON.stringify(st));
  fs.mkdirSync(path.join(s.d, 'docs', 'playbook'), { recursive: true });
  fs.writeFileSync(path.join(s.d, 'docs', 'playbook', 'queue.md'), '# Queue\n\n## Q1: Fix the login redirect\nAfter login the user lands on /404.\n');
}

test('the runner claims a queue item, triages it and starts a feature from it', () => withSetup(async (s) => {
  queued(s);
  assert.match((await s.cli('queue')).out, /ready Q1: Fix the login redirect/);
  s.stage('triage');
  const r = await s.cli('run', '--once');
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /queue Q1: started feature q-q1 \(bugfix, L2\)/);
  assert.match(s.calls()[0].args[1], /^Triage one work item[\s\S]*After login the user lands on \/404/);
  const f = s.st().features['q-q1'];
  assert.deepStrictEqual([f.risk.kind, f.risk.proposed, f.source.queue, f.lane], ['bugfix', 'L2', 'Q1', 'bug'], 'a bugfix item starts in the bug lane');
  assert.match(fs.readFileSync(path.join(s.d, 'docs', 'playbook', 'q-q1', 'request.md'), 'utf8'), /lands on \/404/);
  assert.match((await s.cli('queue')).out, /no ready items[\s\S]*claimed Q1/);
  // The next stage of the new feature names the request.
  s.stage('nothing');
  await s.cli('run', '--once');
  assert.match(s.calls()[1].args[1], /feature q-q1[\s\S]*request\.md/);
}));

test('an unclear queue item parks for a person, with no feature and no guess', () => withSetup(async (s) => {
  queued(s);
  s.stage('question');
  const r = await s.cli('run', '--once');
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /queue Q1: needs a person \(Question: Which database should it use\?\)|queue Q1: needs a person \(Which database should it use\?\)/);
  assert.strictEqual(s.st().features['q-q1'], undefined);
  assert.match((await s.cli('queue')).out, /needs a person Q1: Which database/);
  assert.match((await s.cli('run', '--once')).out, /queue is empty/, 'a parked item is not taken again');
}));

test('a failed triage names the error Claude gave, not its "success" subtype', () => withSetup(async (s) => {
  queued(s);
  s.stage('autherr');
  const r = await s.cli('run', '--once');
  assert.match(r.out, /Triage failed \(Invalid API key · Fix external API key\)/, r.out);
}));

test('a queue error ends the run like an empty queue, and a feature that cannot start parks the item', () => withSetup(async (s) => {
  queued(s);
  const runWith = async (tracker) => {
    let out = '';
    const rc = await main(['node', 'playbook', 'run', '--once'], { ...s.ctx, tracker, stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} } });
    return { rc, out };
  };
  let r = await runWith({ name: 'github', queue: { ready: () => { throw new Error('gh: not logged in'); } } });
  assert.deepStrictEqual([r.rc, /queue: gh: not logged in/.test(r.out)], [0, true], r.out);
  // The feature's slug is taken, so feature new fails: the item parks and nothing is half-started.
  assert.strictEqual((await s.cli('feature', 'new', 'issue-5', '--title', 'T')).code, 0);
  const st = s.st();
  st.features['issue-5'].parked = { reason: 'test', at: 'now' };
  fs.writeFileSync(path.join(s.d, '.playbook', 'state.json'), JSON.stringify(st));
  const asked = [];
  s.stage('triage');
  r = await runWith({ name: 'github', queue: { ready: () => [{ key: '5', title: 'T', body: '' }], claim: () => true, ask: (k, q) => asked.push(q) } });
  assert.strictEqual(r.rc, 0);
  assert.match(asked[0], /could not start feature issue-5: feature issue-5 already exists/);
  assert.strictEqual(s.st().features['issue-5'].source, undefined);
}));

// #48: the rarer failure paths of starting a feature, the epic link, and releasing a finished item.
const parkX = (s) => {
  const st = s.st();
  st.features.x.parked = { reason: 'test', at: 'now' };
  fs.writeFileSync(path.join(s.d, '.playbook', 'state.json'), JSON.stringify(st));
};
const runWith = async (s, tracker, ...flags) => {
  let out = '';
  const rc = await main(['node', 'playbook', 'run', '--once', ...flags], { ...s.ctx, tracker, stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} } });
  return { rc, out };
};

test('a feature from a GitHub issue has that issue as its epic: sync makes no second one, and the PR closes it once', () => withSetup(async (s) => {
  parkX(s);
  const url = 'https://github.com/o/r/issues/12';
  const tracker = { name: 'github', queue: { ready: () => [{ key: '12', title: 'Export', body: '', url, kind: 'maintenance', tier: 'L0' }], claim: () => true, ask: () => {} } };
  const r = await runWith(s, tracker);
  assert.match(r.out, /started feature issue-12/, r.out);
  const tr = require('../lib/tracker');
  const map = tr.readMap(s.d);
  assert.deepStrictEqual(map.features['issue-12'].items.epic, { key: '12', url });
  assert.ok(!tr.plan(s.d, 'issue-12', s.st().features['issue-12'], map).some((w) => w.ref === 'epic'), 'sync plans no epic');
  assert.deepStrictEqual(require('../lib/github-pr').closes(s.d, 'issue-12', s.st().features['issue-12']), ['Closes #12']);
}));

test('a disk error after feature new parks the feature and puts the item to a person', () => withSetup(async (s) => {
  parkX(s);
  // request.md cannot be written: a directory is in its place.
  fs.mkdirSync(path.join(s.d, 'docs', 'playbook', 'issue-13', 'request.md'), { recursive: true });
  const asked = [];
  const tracker = { name: 'github', queue: { ready: () => [{ key: '13', title: 'T', body: '', url: 'u', kind: 'maintenance', tier: 'L0' }], claim: () => true, ask: (k, q) => asked.push([k, q]) } };
  const r = await runWith(s, tracker);
  assert.strictEqual(r.rc, 0);
  assert.strictEqual(asked.length, 1, r.out);
  assert.deepStrictEqual([asked[0][0], /could not start feature issue-13: .*request\.md/.test(asked[0][1])], ['13', true], asked[0][1]);
  assert.match(s.st().features['issue-13'].parked.reason, /could not start feature issue-13/);
  assert.match(r.out, /queue 13: needs a person/);
}));

test('a failed risk propose parks the new feature and puts the item to a person', () => withSetup(async (s) => {
  parkX(s);
  const ledger = path.join(s.d, '.playbook', 'evidence', 'issue-14.jsonl');
  const item = { key: '14', title: 'T', url: 'u', kind: 'maintenance', tier: 'L0' };
  // Read only after feature new (writing request.md): the ledger becomes a directory, so propose cannot record the tier.
  Object.defineProperty(item, 'body', { get: () => { if (fs.existsSync(ledger) && fs.statSync(ledger).isFile()) { fs.rmSync(ledger); fs.mkdirSync(ledger); } return ''; } });
  const asked = [];
  const tracker = { name: 'github', queue: { ready: () => [item], claim: () => true, ask: (k, q) => asked.push(q) } };
  const r = await runWith(s, tracker);
  assert.strictEqual(r.rc, 0);
  assert.match(asked[0] || '', /could not start feature issue-14/, r.out);
  const f = s.st().features['issue-14'];
  assert.match(f.parked.reason, /could not start feature issue-14/, 'parked, so it never runs unclassified');
}));

test('the run releases a finished item once, through the tracker or, with --no-publish, in the plan', () => withSetup(async (s) => {
  parkX(s);
  const due = () => {
    const st = s.st();
    st.features.x.source = { queue: '12', url: 'https://github.com/o/r/issues/12', released: false };
    st.features.x.pr = { state: 'merged' };
    fs.writeFileSync(path.join(s.d, '.playbook', 'state.json'), JSON.stringify(st));
  };
  due();
  const finished = [];
  const tracker = { name: 'github', queue: { ready: () => [], claim: () => true, ask: () => {}, finish: (k) => finished.push(k) } };
  let r = await runWith(s, tracker);
  assert.deepStrictEqual(finished, ['12'], r.out);
  assert.match(r.out, /queue 12: released; feature x is done/);
  assert.ok(Date.parse(s.st().features.x.source.released));
  await runWith(s, tracker);
  assert.deepStrictEqual(finished, ['12'], 'released once');
  // A failed release is tried again by the next run.
  due();
  const flaky = { name: 'github', queue: { ready: () => [], finish: () => { throw new Error('gh: offline'); } } };
  r = await runWith(s, flaky);
  assert.match(r.out, /queue 12: not released \(gh: offline\); trying again next run/);
  assert.strictEqual(s.st().features.x.source.released, false);
  // In Actions the runner job writes nothing: publish releases it.
  const reading = { name: 'github', queue: { ...tracker.queue, finished: () => false } };
  r = await runWith(s, reading, '--no-publish');
  assert.deepStrictEqual(finished, ['12']);
  const plan = JSON.parse(fs.readFileSync(path.join(s.d, '.playbook', 'publish.json'), 'utf8'));
  assert.deepStrictEqual(plan.queue, [{ finish: '12' }]);
}));

test('--no-publish plans the release on every run until the tracker shows it done (#73)', () => withSetup(async (s) => {
  parkX(s);
  const st = s.st();
  st.features.x.source = { queue: '12', url: 'https://github.com/o/r/issues/12', released: false };
  st.features.x.pr = { state: 'merged' };
  fs.writeFileSync(path.join(s.d, '.playbook', 'state.json'), JSON.stringify(st));
  // The issue as the tracker shows it; publish's finish is what changes it.
  const issue = { open: true, claimed: true };
  const finished = () => !issue.open && !issue.claimed;
  const tracker = { name: 'github', queue: { ready: () => [], finished } };
  const planned = () => JSON.parse(fs.readFileSync(path.join(s.d, '.playbook', 'publish.json'), 'utf8')).queue;
  const publishRun = (fails) => { for (const q of planned()) if (q.finish) { if (fails) throw new Error('gh: offline'); issue.claimed = false; issue.open = false; } };
  // Run 1 plans the finish; publish fails.
  await runWith(s, tracker, '--no-publish');
  assert.deepStrictEqual(planned(), [{ finish: '12' }]);
  assert.strictEqual(s.st().features.x.source.released, false, 'not stamped before the tracker shows it');
  assert.throws(() => publishRun(true), /offline/);
  // Run 2 plans it again; publish succeeds.
  await runWith(s, tracker, '--no-publish');
  assert.deepStrictEqual(planned(), [{ finish: '12' }]);
  publishRun(false);
  // Run 3 reads it done, stamps it and plans nothing.
  const r = await runWith(s, tracker, '--no-publish');
  assert.deepStrictEqual(planned(), []);
  assert.ok(Date.parse(s.st().features.x.source.released), r.out);
  assert.match(r.out, /queue 12: released; feature x is done/);
}));

// #76: the planned release stops once a person reopened the issue, or after queue.finishRetries plans.
const dueX = (s) => {
  parkX(s);
  const st = s.st();
  st.features.x.source = { queue: '12', url: 'https://github.com/o/r/issues/12', released: false };
  st.features.x.pr = { state: 'merged' };
  fs.writeFileSync(path.join(s.d, '.playbook', 'state.json'), JSON.stringify(st));
};
const plannedQ = (s) => JSON.parse(fs.readFileSync(path.join(s.d, '.playbook', 'publish.json'), 'utf8')).queue;
const questionsX = (s) => fs.readFileSync(path.join(s.d, 'docs', 'playbook', 'x', 'questions.md'), 'utf8');

test('--no-publish: an issue a person reopened after the finish is left open, and the retry stops (#76)', () => withSetup(async (s) => {
  dueX(s);
  const issue = { open: true, claimed: true };
  const held = [];
  const tracker = { name: 'github', queue: { ready: () => [], finished: () => !issue.open && !issue.claimed, held: (k) => { held.push(k); return issue.claimed; } } };
  // The first run always plans the finish; held is not even read.
  await runWith(s, tracker, '--no-publish');
  assert.deepStrictEqual([plannedQ(s), held], [[{ finish: '12' }], []]);
  // publish finishes it, then a person reopens it on purpose.
  issue.claimed = false;
  const r = await runWith(s, tracker, '--no-publish');
  assert.deepStrictEqual(plannedQ(s), [], 'not closed again');
  const src = s.st().features.x.source;
  assert.ok(Date.parse(src.released));
  assert.match(src.releaseNote, /the issue is open/);
  assert.match(r.out, /queue 12: Feature x is done and its claim is released, but the issue is open/);
  assert.match(questionsX(s), /queue item 12 not released by the runner[\s\S]*leaves it as it is/);
  await runWith(s, tracker, '--no-publish');
  assert.deepStrictEqual(plannedQ(s), [], 'stays stopped');
}));

test('--no-publish: after queue.finishRetries failed releases the runner stops and asks a person (#76)', () => withSetup(async (s) => {
  dueX(s);
  assert.strictEqual((await s.cli('config', 'set', 'queue.finishRetries', '2')).code, 0);
  assert.notStrictEqual((await s.cli('config', 'set', 'queue.finishRetries', '0')).code, 0);
  // Every publish fails: the claim stands and the issue stays open.
  const tracker = { name: 'github', queue: { ready: () => [], finished: () => false, held: () => true } };
  for (let n = 0; n < 2; n++) {
    await runWith(s, tracker, '--no-publish');
    assert.deepStrictEqual(plannedQ(s), [{ finish: '12' }], `plan ${n + 1}`);
  }
  const r = await runWith(s, tracker, '--no-publish');
  assert.deepStrictEqual(plannedQ(s), []);
  const src = s.st().features.x.source;
  assert.deepStrictEqual([src.released, src.finishTries], [null, 2]);
  assert.match(r.out, /queue 12: Feature x is done, but 2 planned releases did not close the item/);
  assert.match(questionsX(s), /2 planned releases did not close the item[\s\S]*a person releases and closes it/);
  await runWith(s, tracker, '--no-publish');
  assert.deepStrictEqual(plannedQ(s), [], 'stays stopped');
}));

test('a queue item goes to the tracker adapter, and a question is posted there', () => withSetup(async (s) => {
  const st = s.st();
  st.features.x.parked = { reason: 'test', at: 'now' };
  fs.writeFileSync(path.join(s.d, '.playbook', 'state.json'), JSON.stringify(st));
  const asked = [];
  const item = { key: '12', title: 'Something', body: '', url: 'u' };
  const tracker = { name: 'github', queue: { ready: () => [item], claim: () => true, ask: (k, q) => asked.push([k, q]) } };
  s.stage('question');
  let out = '';
  const rc = await main(['node', 'playbook', 'run', '--once'], { ...s.ctx, tracker, stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} } });
  assert.strictEqual(rc, 0);
  assert.deepStrictEqual(asked, [['12', 'Which database should it use?']]);
  assert.match(out, /queue 12: needs a person/);
}));

// L3-12: in GitHub Actions the runner job holds a read-only token and writes nothing to GitHub.
test('run --no-publish claims and asks nothing itself, keeps the gh token from Claude, and writes the plan', () => withSetup(async (s) => {
  const st = s.st();
  st.features.x.parked = { reason: 'test', at: 'now' };
  fs.writeFileSync(path.join(s.d, '.playbook', 'state.json'), JSON.stringify(st));
  const writes = [];
  const item = { key: '12', title: 'Something', body: '', url: 'u' };
  const tracker = { name: 'github', queue: { ready: () => [item], claim: (...a) => writes.push(['claim', ...a]), ask: (...a) => writes.push(['ask', ...a]) } };
  s.stage('question');
  const saved = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'read-only-token';
  let out = '';
  try {
    const rc = await main(['node', 'playbook', 'run', '--once', '--no-publish'], { ...s.ctx, tracker, stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} } });
    assert.strictEqual(rc, 0, out);
  } finally { if (saved === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = saved; }
  assert.deepStrictEqual(writes, [], 'no claim or question reaches GitHub from the runner job');
  assert.strictEqual(s.calls()[0].ghToken, false, 'the stage does not get the gh token');
  const plan = JSON.parse(fs.readFileSync(path.join(s.d, '.playbook', 'publish.json'), 'utf8'));
  assert.deepStrictEqual(plan.queue.map((q) => q.claim || q.ask), ['12', '12']);
  assert.strictEqual(plan.queue[1].question, 'Which database should it use?');
  assert.deepStrictEqual(plan.pr, []);
}));

test('run --no-publish with the jira tracker reads the JIRA queue and puts the claim and question in the plan', () => withSetup(async (s) => {
  const st = s.st();
  st.features.x.parked = { reason: 'test', at: 'now' };
  fs.writeFileSync(path.join(s.d, '.playbook', 'state.json'), JSON.stringify(st));
  const calls = [];
  const exec = (req) => {
    calls.push(req.method);
    return { status: 200, text: JSON.stringify({ issues: [{ key: 'PROJ-7', fields: { summary: 'Export to CSV', description: 'Users want CSV.', labels: ['agent-ready'] } }] }) };
  };
  const tracker = require('../lib/tracker/jira').jira({ project: 'PROJ' }, { exec, vars: { JIRA_BASE_URL: 'https://acme.atlassian.net', JIRA_PAT: 'p' } });
  s.stage('question');
  let out = '';
  const rc = await main(['node', 'playbook', 'run', '--once', '--no-publish'], { ...s.ctx, tracker, stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} } });
  assert.strictEqual(rc, 0, out);
  assert.deepStrictEqual(calls, ['GET'], 'nothing is written to JIRA from the runner job');
  const plan = JSON.parse(fs.readFileSync(path.join(s.d, '.playbook', 'publish.json'), 'utf8'));
  assert.deepStrictEqual(plan.queue.map((q) => q.claim || q.ask), ['PROJ-7', 'PROJ-7']);
}));

// L3-13: items filed with a preset kind and tier.
function presetQueue(s, fields) {
  queued(s);
  fs.writeFileSync(path.join(s.d, 'docs', 'playbook', 'queue.md'), `# Queue\n\n## Q1: Update x from 1.0.0 to 1.0.1\n${fields}\n\nnpm outdated.\n`);
}

test('a preset kind and tier start the feature with no triage stage', () => withSetup(async (s) => {
  presetQueue(s, 'kind: maintenance\ntier: L0');
  s.stage('fail');
  const r = await s.cli('run', '--once');
  assert.match(r.out, /queue Q1: started feature q-q1 \(maintenance, L0\)/, r.out);
  assert.strictEqual(s.calls().length, 0, 'no claude stage');
  assert.deepStrictEqual([s.st().features['q-q1'].risk.kind, s.st().features['q-q1'].risk.proposed], ['maintenance', 'L0']);
  assert.notStrictEqual(s.st().features['q-q1'].lane, 'bug', 'a maintenance item stays in the normal lane');
}));

test('a preset bugfix item goes to the bug lane', () => withSetup(async (s) => {
  presetQueue(s, 'kind: bugfix\ntier: L1');
  assert.match((await s.cli('run', '--once')).out, /started feature q-q1 \(bugfix, L1\)/);
  assert.strictEqual(s.st().features['q-q1'].lane, 'bug');
}));

test('triage keeps a preset kind and gives the tier when none is preset', () => withSetup(async (s) => {
  presetQueue(s, 'kind: maintenance\n');
  s.stage('triage'); // answers bugfix, L2
  assert.match((await s.cli('run', '--once')).out, /started feature q-q1 \(maintenance, L2\)/);
}));

test('triage never lowers a preset tier', () => withSetup(async (s) => {
  presetQueue(s, 'tier: L3');
  s.stage('triage'); // answers bugfix, L2
  assert.match((await s.cli('run', '--once')).out, /started feature q-q1 \(bugfix, L3\)/);
}));

test('a human item (a 3-sigma finding) parks for a person and never starts', () => withSetup(async (s) => {
  presetQueue(s, 'kind: maintenance\ntier: L1\nhuman: true');
  s.stage('triage');
  const r = await s.cli('run', '--once');
  assert.match(r.out, /queue Q1: needs a person \(This item was filed for a person/);
  assert.strictEqual(s.calls().length, 0);
  assert.strictEqual(s.st().features['q-q1'], undefined);
  assert.match((await s.cli('queue')).out, /needs a person Q1/);
  // On GitHub the same marker parks the issue through ask (needs-human).
  const asked = [];
  const body = '<!-- playbook-item kind:maintenance tier:L1 human -->';
  const tracker = { name: 'github', queue: { ready: () => [{ key: '9', title: 'Spike', body, url: 'u', ...require('../lib/queue').marker(body) }], claim: () => true, ask: (k, q) => asked.push(k) } };
  await main(['node', 'playbook', 'run', '--once'], { ...s.ctx, tracker, stdout: { write: () => {} }, stderr: { write: () => {} } });
  assert.deepStrictEqual(asked, ['9']);
}));

test('queue add and deps --queue file items; both are refused through the relay', () => withSetup(async (s) => {
  const io = () => { let out = ''; return { stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} }, get out() { return out; } }; };
  fs.writeFileSync(path.join(s.d, 'finding.md'), 'error_rate 2 of 3 beyond 2 sigma');
  let o = io();
  assert.strictEqual(await main(['node', 'playbook', 'queue', 'add', '--title', 'Control band 2sigma on error_rate', '--kind', 'maintenance', '--tier', 'L1', '--body-file', 'finding.md'], { ...s.ctx, ...o }), 0);
  assert.match(o.out, /^queued Q1: Control band 2sigma/);
  o = io();
  await main(['node', 'playbook', 'queue', 'add', '--title', 'Control band 2sigma on error_rate', '--kind', 'maintenance'], { ...s.ctx, ...o });
  assert.match(o.out, /^already queued Q1/);
  assert.notStrictEqual((await s.cli('queue', 'add', '--title', 'x', '--kind', 'chore')).code, 0);
  assert.notStrictEqual((await s.cli('queue', 'add', '--title', 'x', '--kind', 'maintenance', '--tier', 'L5')).code, 0);
  // deps: lists without --queue, files with it, and only when package.json exists.
  const npmCalls = [];
  const npm = (a) => {
    npmCalls.push(a[0]);
    return a[0] === 'outdated' ? JSON.stringify({ lodash: { current: '4.17.20', wanted: '4.17.21', latest: '4.17.21' } }) : JSON.stringify({ vulnerabilities: {} });
  };
  o = io();
  await main(['node', 'playbook', 'deps'], { ...s.ctx, npm, ...o });
  assert.deepStrictEqual([o.out, npmCalls.length], ['no package.json; nothing to check\n', 0]);
  fs.writeFileSync(path.join(s.d, 'package.json'), '{}');
  o = io();
  await main(['node', 'playbook', 'deps'], { ...s.ctx, npm, ...o });
  assert.match(o.out, /found \(L0\) Update lodash from 4\.17\.20 to 4\.17\.21[\s\S]*deps --queue/);
  for (let i = 0; i < 2; i++) { o = io(); await main(['node', 'playbook', 'deps', '--queue'], { ...s.ctx, npm, ...o }); }
  assert.match(o.out, /^already queued Q2: Update lodash/);
  const items = require('../lib/queue').parse(fs.readFileSync(path.join(s.d, 'docs', 'playbook', 'queue.md'), 'utf8'));
  assert.deepStrictEqual(items.map((i) => [i.key, i.kind, i.tier]), [['Q1', 'maintenance', 'L1'], ['Q2', 'maintenance', 'L0']]);
  const relay = require('../lib/relay');
  assert.ok(relay.refusal(['queue', 'add']) && relay.refusal(['deps', '--queue']));
  // A failed npm is never an all-clear.
  const run = async (fake) => { const x = io(); let err = ''; const rc = await main(['node', 'playbook', 'deps'], { ...s.ctx, npm: fake, ...x, stderr: { write: (e) => { err += e; } } }); return { rc, out: x.out, err }; };
  let r = await run((a) => (a[0] === 'outdated' ? JSON.stringify({ error: { code: 'ENOLOCK', summary: 'no lockfile' } }) : '{}'));
  assert.deepStrictEqual([r.rc !== 0, /no lockfile/.test(r.err), /no outdated/.test(r.out)], [true, true, false]);
  r = await run((a) => (a[0] === 'outdated' ? '{}' : JSON.stringify({ error: { summary: 'registry down' } })));
  assert.deepStrictEqual([r.rc, /vulnerabilities were not checked/.test(r.err), /audit findings/.test(r.out)], [1, true, false]);
}));

test('run refuses to start when preflight fails', () => withSetup(async (s) => {
  fs.rmSync(path.join(s.d, '.claude', 'settings.json'));
  const r = await s.cli('run', '--once');
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /may not start[\s\S]*sandbox\.enabled/);
  assert.strictEqual(s.calls().length, 0);
}));

test('stages run in order through the relay; a human gate parks; approval resumes', () => withSetup(async (s) => {
  s.stage('intent');
  let r = await s.cli('run', '--once');
  assert.strictEqual(r.code, 0, r.err);
  const call = s.calls()[0];
  assert.deepStrictEqual([call.headless, call.root, call.relay], ['1', s.d, true]);
  assert.ok(call.args.includes('--max-budget-usd') && call.args[call.args.indexOf('--max-budget-usd') + 1] === '4');
  assert.strictEqual(s.st().features.x.gates.intent.status, 'awaiting-approval', 'the relayed request reached the state');
  // No policy file: the gate needs a person, so the feature parks and the run never waits.
  r = await s.cli('run', '--once');
  assert.match(r.out, /parked at gate intent/);
  assert.match(s.st().features.x.parked.reason, /Gate intent needs a person/);
  assert.match(fs.readFileSync(path.join(s.d, 'docs', 'playbook', 'x', 'questions.md'), 'utf8'), /Gate intent needs a person/);
  assert.match((await s.cli('status')).out, /needs a person \(parked\)/);
  r = await s.cli('run', '--once');
  assert.match(r.out, /nothing to do/);
  // A person approves with the existing command; the next run continues at the spec.
  assert.strictEqual((await s.cli('approve', 'intent')).code, 0);
  assert.strictEqual(s.st().features.x.parked, null);
  s.stage('nothing');
  r = await s.cli('run', '--once');
  assert.match(r.out, /gate spec/);
  assert.match(s.calls()[1].args[1], /gate spec/);
  assert.match(s.st().features.x.parked.reason, /No progress/);
  assert.deepStrictEqual(fs.readdirSync(path.join(s.d, relay.DIR)).map((n) => fs.readFileSync(path.join(s.d, relay.DIR, n), 'utf8')), [], 'the relay is drained');
  assert.match(fs.readFileSync(path.join(s.d, '.gitignore'), 'utf8'), /\.playbook-relay\//);
}));

test('a question parks the feature; resume records the answer and the next stage sees it', () => withSetup(async (s) => {
  s.stage('question');
  await s.cli('run', '--once');
  assert.match(s.st().features.x.parked.reason, /^Question: Which database should it use\?/);
  assert.strictEqual((await s.cli('resume', 'Postgres')).code, 0);
  assert.match(fs.readFileSync(path.join(s.d, 'docs', 'playbook', 'x', 'questions.md'), 'utf8'), /answer from a person\n\nPostgres/);
  assert.strictEqual((await s.cli('resume', 'again')).code, 1, 'only a parked feature resumes');
  s.stage('nothing');
  await s.cli('run', '--once');
  assert.match(s.calls()[1].args[1], /docs\/playbook\/x\/questions\.md/);
}));

test('bug lane: a bug the stage cannot reproduce parks with what was tried', async () => {
  const s = setup();
  try {
    assert.strictEqual((await s.cli('init', 'x', '--title', 'X', '--bug')).code, 0);
    await s.cli('config', 'set', 'maxRunUsd', '10');
    await s.cli('config', 'set', 'maxStageUsd', '4');
    s.stage('norepro');
    await s.cli('run', '--once');
    assert.match(s.calls()[0].args[1], /write-bug \(gate bug\)[\s\S]*QUESTION: Could not reproduce: <what was tried>/);
    assert.match(s.st().features.x.parked.reason, /^Question: Could not reproduce: ran the issue steps and npm test/);
    assert.match(fs.readFileSync(path.join(s.d, 'docs', 'playbook', 'x', 'questions.md'), 'utf8'), /Could not reproduce/);
  } finally { s.done(); }
});

test('the full lane\'s prompt has no bug-lane line', () => withSetup(async (s) => {
  s.stage('nothing');
  await s.cli('run', '--once');
  assert.doesNotMatch(s.calls()[0].args[1], /Could not reproduce/);
}));

test('the relay refuses a person\'s commands',() => withSetup(async (s) => {
  s.stage('approve');
  await s.cli('run', '--once');
  const log = fs.readFileSync(path.join(s.d, 'docs', 'playbook', 'x', 'questions.md'), 'utf8');
  assert.match(log, /runner refuses:\s+- approve intent: approve is for a person/);
  assert.strictEqual(relay.refusal(['approve', 'intent']) !== null, true);
  assert.strictEqual(relay.refusal(['config', 'set', 'maxRunUsd', '99']) !== null, true);
  assert.strictEqual(relay.refusal(['resume', 'x']) !== null, true);
  assert.strictEqual(relay.refusal(['task', 'set', 'T1', 'done']), null);
  // The stub saw the refusal through the relay.
  const served = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-relay-'));
  try {
    fs.writeFileSync(path.join(dir, 'req-1.json'), JSON.stringify({ argv: ['reject', 'intent', 'no'], cwd: s.d }));
    fs.writeFileSync(path.join(dir, 'req-2.json'), JSON.stringify({ argv: ['status'], cwd: os.tmpdir() }));
    relay.serve(dir, (argv) => { served.push(argv); return { code: 0, out: '', err: '' }; }, (cwd) => cwd === s.d);
    assert.deepStrictEqual(served, []);
    assert.match(JSON.parse(fs.readFileSync(path.join(dir, 'res-1.json'), 'utf8')).err, /refused by the runner/);
    assert.match(JSON.parse(fs.readFileSync(path.join(dir, 'res-2.json'), 'utf8')).err, /inside this repository/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}));

test('the cost cap limits each stage and stops the run', () => withSetup(async (s) => {
  await s.cli('config', 'set', 'maxRunUsd', '5');
  await s.cli('feature', 'new', 'y', '--title', 'Y');
  await s.cli('feature', 'new', 'z', '--title', 'Z');
  s.stage('nothing', 4);
  const r = await s.cli('run', '--loop');
  assert.strictEqual(r.code, 0, r.err);
  const budget = (c) => c.args[c.args.indexOf('--max-budget-usd') + 1];
  assert.deepStrictEqual(s.calls().map(budget), ['4', '1'], 'the second stage gets only what is left of the run cap');
  assert.match(r.out, /cost cap reached: \$8\.00 of \$5; stopping/);
  assert.strictEqual(s.st().features.z.parked, undefined, 'a cost stop parks nothing');
  // --max-cost lowers the cap for one run, never raises it.
  await s.cli('run', '--once', '--max-cost', '2');
  await s.cli('resume', '--feature', 'z', 'go on');
  await s.cli('run', '--once', '--max-cost', '20');
  assert.deepStrictEqual(s.calls().slice(2).map(budget), ['2', '4']);
  assert.strictEqual((await s.cli('run', '--once', '--loop')).code, 1);
}));

test('STOP ends the run before the next stage', () => withSetup(async (s) => {
  await s.cli('stop', 'incident');
  s.stage('nothing');
  const r = await s.cli('run', '--loop');
  assert.match(r.out, /stopped by \.playbook\/STOP: incident/);
  assert.strictEqual(s.calls().length, 0);
}));

test('a stage\'s suite and proof run inside srt and the runner records the result; sync and config stay refused', () => withSetup(async (s) => {
  for (const argv of [['sync'], ['task', 'merge', 'T1'], ['config', 'set', 'test', 'x'], ['config', 'set', 'lint', 'x']]) {
    assert.ok(relay.refusal(argv), argv.join(' '));
  }
  for (const argv of [['suite', 'baseline'], ['suite', 'check'], ['proof', 'T1'], ['config', 'get', 'test']]) {
    assert.strictEqual(relay.refusal(argv), null, argv.join(' '));
  }
  await s.cli('config', 'set', 'test', 'node -e "console.log(\'# fail 2\'); process.exit(1)"');
  await s.cli('config', 'set', 'protected', 'src/auth/**');
  s.stage('shell');
  await s.cli('run', '--once');
  // The forged request and the real one both ran the suite in srt; neither result came from the agent.
  assert.deepStrictEqual(s.st().features.x.baseline, { failing: null, count: 2, exit: 1 });
  const runs = s.srtCalls();
  assert.strictEqual(runs.length, 2);
  for (const r of runs) {
    assert.match(r.cmd, /# fail 2/);
    assert.deepStrictEqual(r.settings.network, { allowedDomains: [], deniedDomains: [] });
    assert.deepStrictEqual(r.settings.filesystem.allowWrite, [s.d, os.tmpdir()]);
    for (const p of ['.playbook', 'playbook-policy.yaml', 'docs/playbook', '.claude/settings.json', 'src/auth']) {
      assert.ok(r.settings.filesystem.denyWrite.includes(path.join(s.d, p)), p);
    }
  }
  assert.deepStrictEqual(fs.readdirSync(path.join(s.d, '.playbook')).filter((n) => n.startsWith('sandbox-')), [], 'the settings file is removed');
  const reason = s.st().features.x.parked.reason;
  assert.match(reason, /^The stage needed commands the runner refuses/);
  assert.match(reason, /config set: config is changed only by a person/);
  assert.match(reason, /sync: sync runs a shell command/);
  assert.doesNotMatch(reason, /suite|proof/);
}));

test('a hung stage is killed and parks; a failed or unreadable stage parks and counts the whole cap', () => withSetup(async (s) => {
  await s.cli('feature', 'new', 'y', '--title', 'Y');
  await s.cli('feature', 'new', 'z', '--title', 'Z');
  s.stage('hang');
  await s.cli('run', '--once');
  assert.match(s.st().features.x.parked.reason, /The stage failed \(timed out/);
  s.stage('fail');
  await s.cli('run', '--once');
  assert.match(s.st().features.y.parked.reason, /The stage failed \(exit 3\)/);
  // A result that is not JSON counts as the whole stage cap: 4 of a 5 run cap leaves 1.
  await s.cli('config', 'set', 'maxRunUsd', '5');
  await s.cli('feature', 'new', 'w', '--title', 'W');
  s.stage('garbage');
  await s.cli('run', '--loop');
  const budgets = s.calls().slice(2).map((c) => c.args[c.args.indexOf('--max-budget-usd') + 1]);
  assert.deepStrictEqual(budgets, ['4', '1']);
}));

test('task scope and risk refuse a git ref that would be read as an option', () => withSetup(async (s) => {
  await s.cli('task', 'add', 'T1', '--owns', 'a.js').catch(() => {});
  const r = await s.cli('task', 'scope', 'T1', '--base', '--output=a', '--branch', '/../.claude/settings.json');
  assert.strictEqual(r.code, 1);
  assert.ok(fs.existsSync(path.join(s.d, '.claude', 'settings.json')));
  assert.match(JSON.parse(fs.readFileSync(path.join(s.d, '.claude', 'settings.json'), 'utf8')).sandbox ? 'kept' : '', /kept/);
}));

test('the PR loop: a released feature the runner worked on is kept until its PR is merged', () => withSetup(async (s) => {
  s.stage('nothing');
  await s.cli('run', '--once');
  assert.strictEqual(s.st().features.x.runner, true, 'the runner marks the features it works on');
  const st = s.st();
  const f = st.features.x;
  for (const g of Object.keys(f.gates)) f.gates[g].status = 'approved';
  f.parked = null;
  fs.writeFileSync(path.join(s.d, '.playbook', 'state.json'), JSON.stringify(st));
  const git = (...a) => execFileSync('git', a, { cwd: s.d, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  git('branch', 'playbook/x');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const tip = git('rev-parse', 'playbook/x');
  const calls = [];
  const gh = { repo: 'github.com/o/r', exec: (a) => { calls.push(a.join(' ')); return { code: 0, out: JSON.stringify({ number: 9, url: 'https://github.com/o/r/pull/9', state: 'MERGED', baseRefName: 'main', isCrossRepository: false, headRefOid: tip }), err: '' }; } };
  let out = '';
  const rc = await main(['node', 'playbook', 'run', '--once'], { ...s.ctx, gh, stdout: { write: (x) => { out += x; } }, stderr: { write: () => {} } });
  assert.strictEqual(rc, 0);
  assert.match(out, /x: PR #9 merged; feature done/);
  assert.strictEqual(s.st().features.x.pr.state, 'merged');
  assert.deepStrictEqual(calls, ['pr view playbook/x --json number,url,state,isDraft,headRefOid,baseRefName,isCrossRepository,reviewDecision']);
  assert.match((await s.cli('run', '--once')).out, /queue is empty/, 'a merged feature is not read again');
}));