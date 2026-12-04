'use strict';
// The JIRA work queue (#5): ready, claim, ask, add, and starting a feature from a key. A fake JIRA
// behind the exec seam; no network.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { jira } = require('../lib/tracker/jira');
const q = require('../lib/queue');
const { main } = require('../bin/playbook');

const BS = String.fromCharCode(92);
const CLOUD = { JIRA_BASE_URL: 'https://acme.atlassian.net', JIRA_EMAIL: 'me@acme.test', JIRA_API_TOKEN: 'tok-SECRET-1' };
const AC = 'customfield_10050';

// Issues in memory: { key, summary, description, ac, labels, status, comments, properties, creator }.
function fakeQueue(seed = [], { beforeComment = () => {}, failPut = false, failCommentRead = false, failComment = () => false } = {}) {
  const calls = [];
  const issues = seed.map((i) => ({ labels: ['agent-ready'], status: 'To Do', comments: [], properties: {}, creator: { accountId: 'someone' }, description: '', ...i }));
  let n = 100;
  const view = (i) => ({
    key: i.key,
    fields: { summary: i.summary, description: i.description, labels: i.labels, creator: i.creator, [AC]: i.ac, status: { name: i.status, statusCategory: { key: i.status === 'Done' ? 'done' : 'new' } } },
    properties: i.properties,
  });
  const exec = (req) => {
    const u = new URL(req.url);
    const body = req.body ? JSON.parse(req.body) : undefined;
    calls.push({ method: req.method, path: u.pathname, query: u.search, jql: u.searchParams.get('jql'), body });
    const ok = (o, status = 200) => ({ status, text: JSON.stringify(o) });
    // The runner's account; a comment without an author is the runner's.
    if (u.pathname === '/rest/api/2/myself') return ok({ accountId: 'me' });
    if (/\/rest\/api\/2\/search/.test(u.pathname)) return ok({ issues: issues.filter((i) => i.labels.includes('agent-ready') && i.status !== 'Done').map(view) });
    if (req.method === 'POST' && /\/rest\/api\/2\/issue$/.test(u.pathname)) {
      const key = `PROJ-${++n}`;
      issues.push({ key, summary: body.fields.summary, description: body.fields.description, labels: body.fields.labels, status: 'To Do', comments: [], type: body.fields.issuetype.name, properties: Object.fromEntries((body.properties || []).map((p) => [p.key, p.value])), creator: { accountId: 'ci-bot' } });
      return ok({ key }, 201);
    }
    const m = /\/rest\/api\/2\/issue\/([^/]+)(\/.*)?$/.exec(u.pathname);
    const i = m && issues.find((x) => x.key === decodeURIComponent(m[1]));
    if (!i) return ok({ errorMessages: ['Issue does not exist'] }, 404);
    const sub = m[2] || '';
    if (sub === '/comment') {
      if (req.method === 'GET') return failCommentRead ? ok({ errorMessages: ['Internal error'] }, 500) : ok({ comments: i.comments.map((c) => ({ author: { accountId: 'me' }, ...c })), total: i.comments.length });
      if (failComment(body.body)) return ok({ errorMessages: ['Internal error'] }, 500);
      beforeComment(i, body.body);
      i.comments.push({ body: body.body });
      return ok({ id: String(i.comments.length) }, 201);
    }
    if (sub === '/transitions') {
      if (req.method === 'GET') return ok({ transitions: [{ id: '11', name: 'Start work', to: { name: 'In Progress' } }, { id: '31', name: 'Done', to: { name: 'Done' } }] });
      i.status = body.transition.id === '31' ? 'Done' : 'In Progress';
      return { status: 204, text: '' };
    }
    if (req.method === 'PUT') {
      if (failPut) return ok({ errorMessages: ['You do not have permission to edit issues'] }, 403);
      for (const op of body.update.labels) {
        if (op.add && !i.labels.includes(op.add)) i.labels.push(op.add); // JIRA labels are a set
        if (op.remove) i.labels = i.labels.filter((l) => l !== op.remove);
      }
      return { status: 204, text: '' };
    }
    return ok(view(i));
  };
  const writes = () => calls.filter((c) => c.method !== 'GET');
  return { calls, issues, exec, writes };
}

const adapter = (j, opts = {}) => jira({ project: 'PROJ', acceptanceField: AC, ...opts }, { exec: j.exec, vars: CLOUD, stderr: { write: () => {} } });

test('jira queue ready: open agent-ready issues become items; claimed and parked ones are left out', () => {
  const j = fakeQueue([
    { key: 'PROJ-1', summary: 'Export to CSV', description: 'Users want CSV.', ac: 'A CSV file downloads.' },
    { key: 'PROJ-2', summary: 'Taken', labels: ['agent-ready', 'in-progress'] },
    { key: 'PROJ-3', summary: 'Parked', labels: ['agent-ready', 'needs-human'] },
  ]);
  const items = adapter(j).queue.ready();
  assert.deepStrictEqual(items, [{ key: 'PROJ-1', title: 'Export to CSV', body: 'Users want CSV.\n\nAcceptance criteria:\nA CSV file downloads.', url: 'https://acme.atlassian.net/browse/PROJ-1' }]);
  const c = j.calls[0];
  assert.strictEqual(c.path, '/rest/api/2/search/jql');
  assert.strictEqual(c.jql, 'project = "PROJ" AND labels = "agent-ready" AND statusCategory != Done ORDER BY created ASC');
  assert.match(c.query, /properties=playbook-item/);
  assert.match(decodeURIComponent(c.query), /fields=summary,description,labels,creator,customfield_10050/);
});

test('jira queue ready: the project is quoted and escaped in the JQL; tracker.queueJql replaces it', () => {
  const j = fakeQueue();
  adapter(j, { project: `P" OR project = X ${BS}` }).queue.ready();
  assert.strictEqual(j.calls[0].jql, `project = "P${BS}" OR project = X ${BS}${BS}" AND labels = "agent-ready" AND statusCategory != Done ORDER BY created ASC`);
  adapter(j, { queueJql: 'filter = 10042' }).queue.ready();
  assert.strictEqual(j.calls[1].jql, 'filter = 10042');
});

test('jira queue claim: a marker comment, the in-progress label and the In Progress transition; a busy issue is not claimed', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A' }, { key: 'PROJ-2', summary: 'B', labels: ['agent-ready', 'needs-human'] }]);
  const a = adapter(j);
  assert.strictEqual(a.queue.claim('PROJ-1', 'runner-1'), true);
  const i = j.issues[0];
  assert.match(i.comments[0].body, /\[playbook-claim:runner-1\]/);
  assert.ok(!/<!--/.test(i.comments[0].body), 'no HTML comment: JIRA would show it as text');
  assert.deepStrictEqual([i.labels, i.status], [['agent-ready', 'in-progress'], 'In Progress']);
  assert.strictEqual(a.queue.claim('PROJ-1', 'runner-2'), false, 'a claimed issue is not claimed again');
  const before = j.writes().length;
  assert.strictEqual(a.queue.claim('PROJ-2', 'runner-1'), false);
  assert.strictEqual(j.writes().length, before, 'a parked issue gets no comment');
});

test('jira queue claim race: the first claim marker wins, and the loser moves nothing', () => {
  // Another runner's claim lands just before ours.
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A' }], { beforeComment: (i, body) => { if (/runner-1/.test(body)) i.comments.push({ body: 'Claimed by a mint-playbook runner. [playbook-claim:runner-0]' }); } });
  assert.strictEqual(adapter(j).queue.claim('PROJ-1', 'runner-1'), false);
  assert.ok(!j.calls.some((c) => c.method === 'POST' && /transitions/.test(c.path)), 'the loser does not transition the issue');
  // After a release, a new claim counts again.
  const k = fakeQueue([{ key: 'PROJ-1', summary: 'A', comments: [{ body: '[playbook-claim:old]' }, { body: 'The claim is withdrawn. [playbook-release]' }] }]);
  assert.strictEqual(adapter(k).queue.claim('PROJ-1', 'runner-1'), true);
  // A runner's own withdrawal frees only its claim: the winner keeps the issue.
  const w = fakeQueue([{ key: 'PROJ-1', summary: 'A', comments: [{ body: '[playbook-claim:runner-0]' }, { body: '[playbook-claim:loser]' }, { body: '[playbook-release:loser]' }] }]);
  assert.strictEqual(adapter(w).queue.claim('PROJ-1', 'runner-1'), false);
  const v = fakeQueue([{ key: 'PROJ-1', summary: 'A', comments: [{ body: '[playbook-claim:runner-0]' }, { body: '[playbook-release:runner-0]' }] }]);
  assert.strictEqual(adapter(v).queue.claim('PROJ-1', 'runner-1'), true);
});

// Orderings of two or three runners on one issue. A runner's claim is: pre-check the labels,
// post its marker, add the label, read the comments. "Raced past the pre-check" is simulated by
// clearing the label before its claim, as if its pre-check ran before the label landed.
const CL = (r) => ({ body: `Claimed by a mint-playbook runner. [playbook-claim:${r}]` });
const RL = (r) => ({ body: `The claim is withdrawn. [playbook-release:${r}]` });
const removes = (j, from) => j.calls.slice(from).filter((c) => c.method === 'PUT' && c.body.update.labels.some((op) => op.remove));

test('jira claim ordering: A wins, B loses and withdraws without touching the label, A releases, C wins', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A' }]);
  const a = adapter(j).queue;
  const i = j.issues[0];
  assert.strictEqual(a.claim('PROJ-1', 'A'), true);
  i.labels = ['agent-ready']; // B raced past the pre-check
  const from = j.calls.length;
  assert.strictEqual(a.claim('PROJ-1', 'B'), false);
  assert.deepStrictEqual(removes(j, from), [], 'the loser never removes the label');
  assert.deepStrictEqual(i.labels, ['agent-ready', 'in-progress']);
  assert.deepStrictEqual(i.comments.slice(-1), [RL('B')], 'the loser withdraws its marker at once');
  // A still holds it: D, racing too, loses (and its claim puts back any label dropped meanwhile).
  i.labels = ['agent-ready'];
  assert.strictEqual(a.claim('PROJ-1', 'D'), false);
  assert.deepStrictEqual(i.labels, ['agent-ready', 'in-progress']);
  // A gives up: no claim is left, so the label goes and C wins.
  a.release('PROJ-1', 'A');
  assert.deepStrictEqual(i.labels, ['agent-ready']);
  assert.strictEqual(a.claim('PROJ-1', 'C'), true);
});

test('jira claim ordering: A releases before B\'s withdrawal lands; the label stays until the last claim goes', () => {
  // cA cB, A read and won, B read and lost; then A releases before B posts its withdrawal.
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A', labels: ['agent-ready', 'in-progress'], comments: [CL('A'), CL('B')] }]);
  const a = adapter(j).queue;
  const i = j.issues[0];
  a.release('PROJ-1', 'A');
  assert.deepStrictEqual(i.labels, ['agent-ready', 'in-progress'], 'B still stands, so A leaves the label');
  a.release('PROJ-1', 'B'); // B's withdrawal lands
  assert.deepStrictEqual(i.labels, ['agent-ready'], 'the last withdrawal drops it');
  assert.strictEqual(a.claim('PROJ-1', 'C'), true);
});

test('jira claim ordering: C claims between A\'s release and B\'s withdrawal; nothing is left stuck', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A', labels: ['agent-ready'], comments: [CL('A'), CL('B'), RL('A')] }]);
  const a = adapter(j).queue;
  const i = j.issues[0];
  assert.strictEqual(a.claim('PROJ-1', 'C'), false, 'B\'s marker still stands');
  assert.deepStrictEqual(i.labels, ['agent-ready', 'in-progress'], 'C leaves the label while B stands');
  a.release('PROJ-1', 'B');
  assert.deepStrictEqual(i.labels, ['agent-ready'], 'B, last to withdraw, finds no holder and drops the label');
  assert.strictEqual(a.claim('PROJ-1', 'D'), true);
});

test('jira claim ordering: a plain release frees every claim before it, never one after it', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A', labels: ['agent-ready'], comments: [CL('A'), CL('B'), { body: '[playbook-release]' }, CL('E')] }]);
  assert.strictEqual(adapter(j).queue.claim('PROJ-1', 'C'), false, 'E, after the release, holds it');
  const k = fakeQueue([{ key: 'PROJ-1', summary: 'A', labels: ['agent-ready'], comments: [CL('A'), CL('B'), { body: '[playbook-release]' }] }]);
  assert.strictEqual(adapter(k).queue.claim('PROJ-1', 'C'), true);
  // A release of one runner leaves the claims of others, before and after it.
  const m = fakeQueue([{ key: 'PROJ-1', summary: 'A', labels: ['agent-ready'], comments: [CL('A'), RL('B'), CL('B')] }]);
  assert.strictEqual(adapter(m).queue.claim('PROJ-1', 'C'), false, 'A holds it');
});

test('jira claim ordering: a label dropped under a live holder is put back by the next claim, which loses', () => {
  // A withdrawer read "no holder" just before D claimed, so its label removal took D's label.
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A', labels: ['agent-ready'], comments: [CL('B'), RL('B'), CL('D')] }]);
  const i = j.issues[0];
  assert.strictEqual(adapter(j).queue.claim('PROJ-1', 'E'), false);
  assert.deepStrictEqual(i.labels, ['agent-ready', 'in-progress']);
  assert.deepStrictEqual(i.comments.slice(-1), [RL('E')]);
});

test('jira claim ordering: a loser whose withdrawal cannot be posted returns false and leaves the winner\'s label', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A', comments: [CL('A')] }], { failComment: (b) => /playbook-release:B/.test(b) });
  const i = j.issues[0];
  assert.strictEqual(adapter(j).queue.claim('PROJ-1', 'B'), false);
  assert.deepStrictEqual(i.labels, ['agent-ready', 'in-progress']);
  // Its marker then outlives A's release (README: a person posts [playbook-release]); a plain release frees it.
  adapter(j).queue.release('PROJ-1', 'A');
  assert.deepStrictEqual(i.labels, ['agent-ready', 'in-progress']);
  adapter(j).queue.release('PROJ-1');
  assert.strictEqual(adapter(j).queue.claim('PROJ-1', 'C'), true);
});

test('jira queue claim: a failed label edit withdraws the claim marker and throws', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A' }], { failPut: true });
  assert.throws(() => adapter(j).queue.claim('PROJ-1', 'runner-1'), /HTTP 403 You do not have permission/);
  const bodies = j.issues[0].comments.map((c) => c.body);
  assert.strictEqual(bodies.length, 2);
  assert.match(bodies[1], /\[playbook-release:runner-1\]/);
});

test('jira queue claim: a failure after the label is set withdraws the marker and the label', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A' }], { failCommentRead: true });
  assert.throws(() => adapter(j).queue.claim('PROJ-1', 'runner-1'), /HTTP 500/);
  const i = j.issues[0];
  assert.deepStrictEqual(i.labels, ['agent-ready'], 'in-progress is removed again');
  assert.match(i.comments[i.comments.length - 1].body, /\[playbook-release:runner-1\]/);
  assert.ok(!j.calls.some((c) => c.method === 'POST' && /transitions/.test(c.path)));
});

test('jira markers count only from the runner\'s account or tracker.trustedFilers', () => {
  const by = (accountId, body) => ({ author: { accountId }, body });
  // A forged claim does not hold the issue.
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A', comments: [by('mallory', '[playbook-claim:evil]')] }]);
  assert.strictEqual(adapter(j).queue.claim('PROJ-1', 'A'), true);
  // A forged release, plain or per runner, does not free A's claim: B, racing, loses.
  const i = j.issues[0];
  i.comments.push(by('mallory', '[playbook-release]'), by('mallory', '[playbook-release:A]'));
  i.labels = ['agent-ready'];
  assert.strictEqual(adapter(j).queue.claim('PROJ-1', 'B'), false);
  // A runner on another account counts once it is listed; so does a person's plain release.
  const k = fakeQueue([{ key: 'PROJ-1', summary: 'A', comments: [by('ci-bot', '[playbook-claim:ci]')] }]);
  assert.strictEqual(adapter(k).queue.claim('PROJ-1', 'A'), true, 'unlisted, ci-bot\'s claim is ignored');
  const m = fakeQueue([{ key: 'PROJ-1', summary: 'A', comments: [by('ci-bot', '[playbook-claim:ci]')] }]);
  assert.strictEqual(adapter(m, { trustedFilers: 'ci-bot, lead' }).queue.claim('PROJ-1', 'A'), false);
  const p = fakeQueue([{ key: 'PROJ-1', summary: 'A', comments: [CL('A'), by('mallory', '[playbook-release]'), by('lead', 'Done here. [playbook-release]')] }]);
  assert.strictEqual(adapter(p, { trustedFilers: 'lead' }).queue.claim('PROJ-1', 'C'), true);
  // Data Center: the user name matches.
  const dc = fakeQueue([{ key: 'PROJ-1', summary: 'A', comments: [{ author: { name: 'svc' }, body: '[playbook-claim:dc]' }] }]);
  assert.strictEqual(adapter(dc, { trustedFilers: 'svc' }).queue.claim('PROJ-1', 'A'), false);
});

test('jira queue claim: a runner that cannot read its own account posts no claim', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A' }]);
  const exec = (req) => (/\/myself$/.test(new URL(req.url).pathname) ? { status: 401, text: '{}' } : j.exec(req));
  assert.throws(() => jira({ project: 'PROJ' }, { exec, vars: CLOUD }).queue.claim('PROJ-1', 'A'), /myself: HTTP 401/);
  assert.deepStrictEqual([j.issues[0].comments, j.issues[0].labels], [[], ['agent-ready']]);
});

test('jira queue finish: every claim is released and the issue moves to Done', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A' }]);
  const a = adapter(j).queue;
  assert.strictEqual(a.claim('PROJ-1', 'A'), true);
  a.finish('PROJ-1');
  const i = j.issues[0];
  assert.deepStrictEqual([i.labels, i.status], [['agent-ready'], 'Done']);
  assert.match(i.comments[i.comments.length - 1].body, /\[playbook-release\]$/);
  assert.deepStrictEqual(a.ready(), [], 'a Done issue is not ready again');
  // #73: publish may run it again; once released and Done it only reads.
  assert.strictEqual(a.finished('PROJ-1'), true);
  const n = j.writes().length;
  a.finish('PROJ-1');
  assert.strictEqual(j.writes().length, n, 'finished already: no comment, label or transition');
});

test('jira queue held: the in-progress label or a standing claim; not after finish, even when Done is out of reach (#76)', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A' }]);
  const a = adapter(j).queue;
  assert.strictEqual(a.held('PROJ-1'), false);
  assert.strictEqual(a.claim('PROJ-1', 'A'), true);
  assert.strictEqual(a.held('PROJ-1'), true);
  j.issues[0].labels = ['agent-ready'];
  assert.strictEqual(a.held('PROJ-1'), true, 'the claim comment still stands');
  // A finish whose workflow has no Done transition: the claim is gone, the issue stays open.
  j.issues[0].labels.push('in-progress');
  const exec = j.exec;
  const noDone = adapter({ exec: (req) => (/\/transitions$/.test(new URL(req.url).pathname) && req.method === 'GET' ? { status: 200, text: '{"transitions":[]}' } : exec(req)) }).queue;
  noDone.finish('PROJ-1');
  assert.deepStrictEqual([noDone.finished('PROJ-1'), noDone.held('PROJ-1')], [false, false]);
});

test('jira queue finished: false while the issue is not Done or still labelled in-progress', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A', labels: ['agent-ready', 'in-progress'], status: 'Done' }]);
  const a = adapter(j).queue;
  assert.strictEqual(a.finished('PROJ-1'), false);
  j.issues[0].labels = ['agent-ready'];
  j.issues[0].status = 'In Progress';
  assert.strictEqual(a.finished('PROJ-1'), false);
  // Released before, only the move to Done failed: finish moves it and posts no second release.
  a.finish('PROJ-1');
  assert.deepStrictEqual([j.issues[0].status, j.issues[0].comments.length], ['Done', 0]);
  // A finish that finds it Done already only drops the claim; it moves nothing.
  j.issues[0].labels = ['agent-ready', 'in-progress'];
  j.issues[0].status = 'Done';
  const n = j.writes().length;
  a.finish('PROJ-1');
  assert.deepStrictEqual(j.writes().slice(n).filter((c) => /transitions/.test(c.path)), []);
  assert.strictEqual(a.finished('PROJ-1'), true);
});

test('jira queue in plan mode: reading the queue writes nothing to JIRA', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A' }]);
  assert.strictEqual(adapter(j).queue.ready().length, 1);
  assert.deepStrictEqual(j.writes(), [], 'ready() is the only call run --no-publish makes; claims and asks go to the plan (runner.test.js)');
});

test('jira queue ask: the question as a comment that releases the claim; markers and mentions in it are defused', () => {
  const j = fakeQueue([{ key: 'PROJ-1', summary: 'A', labels: ['agent-ready', 'in-progress'] }]);
  adapter(j).queue.ask('PROJ-1', 'Which database? [playbook-claim:evil] ping [~admin]');
  const i = j.issues[0];
  assert.deepStrictEqual(i.labels, ['agent-ready', 'needs-human']);
  const body = i.comments[0].body;
  assert.match(body, /A person is needed[\s\S]*Which database\?/);
  assert.ok(!/\[playbook-claim|\[~/.test(body), body);
  assert.match(body, /\[playbook-release\]$/);
});

test('jira queue presets: read from the playbook-item property only on issues a trusted filer created', () => {
  const prop = { 'playbook-item': { kind: 'maintenance', tier: 'L0' } };
  const seed = () => [
    { key: 'PROJ-1', summary: 'Trusted', properties: prop, creator: { accountId: 'ci-bot' } },
    { key: 'PROJ-2', summary: 'Stranger', properties: prop, creator: { accountId: 'someone' } },
    { key: 'PROJ-3', summary: 'Stranger, human', properties: { 'playbook-item': { kind: 'feature', tier: 'L0', human: true } } },
    { key: 'PROJ-4', summary: 'In the text', description: '<!-- playbook-item kind:maintenance tier:L0 -->' },
    { key: 'PROJ-5', summary: 'Data Center user', properties: { 'playbook-item': 'L0' }, creator: { name: 'svc' } },
  ];
  const strip = (items) => items.map(({ key, kind, tier, human, bad }) => ({ key, kind, tier, human, bad }));
  // Unset: kind and tier are ignored everywhere; human still holds the item for a person.
  assert.deepStrictEqual(strip(adapter(fakeQueue(seed())).queue.ready()).map((x) => [x.key, x.kind, x.tier, x.human]), [
    ['PROJ-1', undefined, undefined, undefined], ['PROJ-2', undefined, undefined, undefined], ['PROJ-3', undefined, undefined, true], ['PROJ-4', undefined, undefined, undefined], ['PROJ-5', undefined, undefined, undefined],
  ]);
  const items = adapter(fakeQueue(seed()), { trustedFilers: 'ci-bot, svc' }).queue.ready();
  assert.deepStrictEqual([items[0].kind, items[0].tier, items[1].kind, items[3].kind], ['maintenance', 'L0', undefined, undefined]);
  assert.match(items[4].bad, /not an object/, 'a property that is not understood parks the item');
});

// ---- the CLI: queue add and queue start ----

function setup() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-jiraq-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  const cli = (a, ...argv) => {
    let out = '';
    let err = '';
    let code;
    try { code = main(['node', 'playbook', ...argv], { cwd: d, tracker: a, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } }); } catch (e) { code = 1; err += e.message; }
    return { code, out, err };
  };
  const st = () => JSON.parse(fs.readFileSync(path.join(d, '.playbook', 'state.json'), 'utf8'));
  return { d, cli, st, done: () => fs.rmSync(d, { recursive: true, force: true }) };
}

test('queue add with the jira tracker files a Bug labelled agent-ready, with the preset as a property; once', () => {
  const s = setup();
  try {
    const j = fakeQueue();
    const a = adapter(j);
    const body = path.join(s.d, 'finding.md');
    fs.writeFileSync(body, 'p95 latency is 3 sigma over baseline [~oncall]');
    let r = s.cli(a, 'queue', 'add', '--title', 'Latency regression on /orders', '--kind', 'bugfix', '--tier', 'L2', '--human', '--body-file', body);
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /queued PROJ-101: Latency regression on \/orders \(https:\/\/acme\.atlassian\.net\/browse\/PROJ-101\)/);
    const create = j.calls.find((c) => c.method === 'POST');
    assert.deepStrictEqual(create.body.fields.issuetype, { name: 'Bug' });
    assert.deepStrictEqual(create.body.fields.labels, ['agent-ready']);
    assert.match(create.body.fields.description, /3 sigma over baseline \( ~oncall\]/);
    assert.deepStrictEqual(create.body.properties, [{ key: 'playbook-item', value: { kind: 'bugfix', tier: 'L2', human: true } }]);
    r = s.cli(a, 'queue', 'add', '--title', 'Latency regression on /orders', '--kind', 'bugfix');
    assert.match(r.out, /already queued PROJ-101/);
    assert.strictEqual(j.issues.length, 1);
    // The issue type is configurable, and the filed item reads back with its preset when the filer is trusted.
    const k = fakeQueue();
    adapter(k, { queueType: 'Incident' }).queue.add({ title: 'Disk full', body: '', kind: 'maintenance' });
    assert.strictEqual(k.issues[0].type, 'Incident');
    assert.strictEqual(adapter(k, { trustedFilers: 'ci-bot' }).queue.ready()[0].kind, 'maintenance');
  } finally { s.done(); }
});

test('queue start PROJ-123 claims the issue and starts a feature from it; a failure releases the claim', () => {
  const s = setup();
  try {
    const j = fakeQueue([{ key: 'PROJ-123', summary: 'Export to CSV', description: 'Users want CSV.', ac: 'A CSV file downloads.', labels: [] }]);
    const a = adapter(j);
    assert.match(s.cli(a, 'queue', 'start', 'proj-123').err, /usage: queue start <KEY>/);
    const r = s.cli(a, 'queue', 'start', 'PROJ-123');
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /started feature issue-proj-123 from PROJ-123/);
    const f = s.st().features['issue-proj-123'];
    assert.deepStrictEqual([f.title, f.source], ['Export to CSV', { queue: 'PROJ-123', url: 'https://acme.atlassian.net/browse/PROJ-123' }]);
    assert.strictEqual(s.st().activeFeature, 'issue-proj-123');
    const request = fs.readFileSync(path.join(s.d, 'docs', 'playbook', 'issue-proj-123', 'request.md'), 'utf8');
    assert.match(request, /# Export to CSV[\s\S]*PROJ-123[\s\S]*Users want CSV\.[\s\S]*Acceptance criteria:\nA CSV file downloads\./);
    const i = j.issues[0];
    assert.deepStrictEqual([i.labels, i.status], [['in-progress'], 'In Progress']);
    // Taken already: nothing more starts, and the holder's claim is not released.
    const seen = i.comments.length;
    assert.match(s.cli(a, 'queue', 'start', 'PROJ-123').err, /claimed by another runner/);
    assert.deepStrictEqual([i.comments.length, i.labels], [seen, ['in-progress']]);
    // A feature that cannot start (its slug is taken) releases the claim.
    assert.strictEqual(s.cli(undefined, 'feature', 'new', 'issue-proj-124', '--title', 'Taken').code, 0);
    j.issues.push({ key: 'PROJ-124', summary: 'Other', description: '', labels: [], status: 'To Do', comments: [], properties: {}, creator: {} });
    const again = s.cli(a, 'queue', 'start', 'PROJ-124');
    assert.match(again.err, /feature issue-proj-124 already exists/);
    const k = j.issues[1];
    assert.deepStrictEqual(k.labels, []);
    assert.match(k.comments[k.comments.length - 1].body, /\[playbook-release:[^\]]+\]/);
    // Released, it can be started again (by another slug owner, or once the feature is removed).
    assert.strictEqual(adapter(j).queue.claim('PROJ-124', 'runner-9'), true);
    // A claim that throws after its label is set starts nothing and leaves no claim.
    const bad = fakeQueue([{ key: 'PROJ-200', summary: 'Flaky', labels: [] }], { failCommentRead: true });
    assert.match(s.cli(adapter(bad), 'queue', 'start', 'PROJ-200').err, /HTTP 500/);
    assert.strictEqual(s.st().features['issue-proj-200'], undefined);
    assert.deepStrictEqual(bad.issues[0].labels, []);
    // Without a JIRA queue it says so.
    assert.match(s.cli(undefined, 'queue', 'start', 'PROJ-1').err, /queue start needs tracker jira/);
  } finally { s.done(); }
});

test('queue start maps the issue as the feature\'s epic, so tracker sync creates no second one', () => {
  const s = setup();
  try {
    const j = fakeQueue([{ key: 'PROJ-123', summary: 'Export to CSV', labels: [] }]);
    const a = adapter(j);
    assert.strictEqual(s.cli(a, 'queue', 'start', 'PROJ-123').code, 0);
    const map = require('../lib/tracker').readMap(s.d);
    assert.deepStrictEqual(map.features['issue-proj-123'].items.epic, { key: 'PROJ-123', url: 'https://acme.atlassian.net/browse/PROJ-123' });
    const before = j.issues.length;
    const r = s.cli(a, 'tracker', 'sync', '--feature', 'issue-proj-123');
    assert.strictEqual(r.code, 0, r.err);
    assert.strictEqual(j.issues.length, before, 'no Epic is created');
    assert.match(s.cli(a, 'pr', 'title', '--feature', 'issue-proj-123').out, /^PROJ-123 Export to CSV/);
  } finally { s.done(); }
});

test('queue start: a failure after the feature exists parks it and releases the claim', () => {
  const s = setup();
  try {
    const j = fakeQueue([{ key: 'PROJ-9', summary: 'Nine', labels: [] }]);
    // request.md cannot be written: a directory is in its place.
    fs.mkdirSync(path.join(s.d, 'docs', 'playbook', 'issue-proj-9', 'request.md'), { recursive: true });
    const r = s.cli(adapter(j), 'queue', 'start', 'PROJ-9');
    assert.notStrictEqual(r.code, 0);
    const f = s.st().features['issue-proj-9'];
    assert.match(f.parked.reason, /could not be started from PROJ-9/);
    const i = j.issues[0];
    assert.deepStrictEqual(i.labels, []);
    assert.match(i.comments[i.comments.length - 1].body, /\[playbook-release:[^\]]+\]/);
  } finally { s.done(); }
});

test('slugFor makes a valid slug from any JIRA key, and different keys stay different', () => {
  const { validSlug } = require('../lib/cli/common');
  assert.strictEqual(q.slugFor({ key: 'PROJ-7' }, true), 'issue-proj-7');
  assert.strictEqual(q.slugFor({ key: '12' }, true), 'issue-12');
  assert.strictEqual(q.slugFor({ key: 'MY_PROJ-1' }, true), 'issue-my-proj-1');
  // JIRA project keys have no dash, so these cannot meet; the slug must be valid for feature new.
  const keys = ['MY_PROJ-1', 'MYPROJ-1', 'MY_PROJ-11', 'MY_PRO_J-1', 'A1_B-1', 'A1__B-1', 'A1B-1', 'PROJ-1'];
  const slugs = keys.map((k) => q.slugFor({ key: k }, true));
  assert.strictEqual(new Set(slugs).size, keys.length, slugs.join(' '));
  for (const s of slugs) assert.strictEqual(validSlug(s), s);
});
