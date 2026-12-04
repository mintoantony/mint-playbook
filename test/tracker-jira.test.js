'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const tr = require('../lib/tracker');
const { jira, jqlString, searchText } = require('../lib/tracker/jira');
const { main } = require('../bin/playbook');

const BS = String.fromCharCode(92);
const CLOUD = { JIRA_BASE_URL: 'https://acme.atlassian.net/', JIRA_EMAIL: 'me@acme.test', JIRA_API_TOKEN: 'tok-SECRET-1' };
const DC = { JIRA_BASE_URL: 'https://jira.acme.test/jira', JIRA_PAT: 'pat-SECRET-2' };
const TRANSITIONS = [{ id: '11', name: 'Start work', to: { name: 'In Progress' } }, { id: '31', name: 'Done', to: { name: 'Done' } }];

// A fake JIRA behind the exec seam: keeps issues in memory and records every request.
function fakeJira({ down = () => false, transitions = TRANSITIONS, statuses = {} } = {}) {
  const calls = [];
  const issues = [];
  const exec = (req) => {
    const u = new URL(req.url);
    const body = req.body ? JSON.parse(req.body) : undefined;
    calls.push({ method: req.method, path: u.pathname, jql: u.searchParams.get('jql'), body, auth: req.headers.Authorization });
    if (down(req)) throw new Error('connect ECONNREFUSED 10.0.0.1:443');
    const ok = (o, status = 200) => ({ status, text: JSON.stringify(o) });
    if (req.method === 'POST' && /\/rest\/api\/2\/issue$/.test(u.pathname)) {
      const key = `PROJ-${issues.length + 1}`;
      issues.push({ key, fields: body.fields });
      return ok({ id: String(issues.length), key }, 201);
    }
    if (/\/rest\/api\/2\/search/.test(u.pathname)) {
      const m = /parent = "([^"]+)"/.exec(u.searchParams.get('jql'));
      const hits = issues.filter((i) => !m || (i.fields.parent && i.fields.parent.key === m[1]));
      return ok({ issues: hits.map((i) => ({ key: i.key, fields: { summary: i.fields.summary } })) });
    }
    if (/\/transitions$/.test(u.pathname)) return req.method === 'GET' ? ok({ transitions }) : { status: 204, text: '' };
    if (/\/comment$/.test(u.pathname)) return ok({ id: '1' }, 201);
    const st = /\/issue\/([^/]+)$/.exec(u.pathname);
    if (req.method === 'GET' && st && statuses[st[1]]) return ok({ key: st[1], fields: { status: { name: statuses[st[1]] } } });
    return ok({ errorMessages: ['Issue does not exist'] }, 404);
  };
  const created = () => calls.filter((c) => c.method === 'POST' && /\/issue$/.test(c.path)).map((c) => c.body.fields);
  return { calls, issues, exec, created };
}

function setup() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-jira-')));
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  const cli = (adapter, ...argv) => {
    let out = '';
    let err = '';
    const code = main(['node', 'playbook', ...argv], { cwd: d, tracker: adapter, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return { code, out, err };
  };
  const docs = path.join(d, 'docs', 'playbook', 'x');
  const write = (name, text) => { fs.mkdirSync(docs, { recursive: true }); fs.writeFileSync(path.join(docs, name), text); };
  return { d, cli, write, done: () => fs.rmSync(d, { recursive: true, force: true }) };
}

const sink = () => { let s = ''; return { write: (x) => { s += x; }, text: () => s }; };

test('jira sync: an Epic, a Story per requirement, a Sub-task under the Story it covers; idempotent', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('intent.md', 'Why we import.');
    s.write('spec.md', '- **R1** — the system must import CSV\n- **R2** — report errors\n');
    const j = fakeJira();
    const a = jira({ project: 'PROJ', labels: 'team-a, q4', components: 'Backend' }, { exec: j.exec, vars: CLOUD });
    const f = { title: 'Import', tasks: { T1: { title: 'Parse CSV', covers: ['R1'] }, T2: { title: 'Docs', covers: [] } } };
    tr.sync(s.d, 'x', f, { tracker: a });
    const [epic, r1, r2, t1, t2] = j.created();
    assert.deepStrictEqual(epic, {
      project: { key: 'PROJ' }, summary: 'Import', description: 'Why we import.', issuetype: { name: 'Epic' },
      labels: ['playbook', 'team-a', 'q4'], components: [{ name: 'Backend' }],
    });
    assert.deepStrictEqual([r1.issuetype.name, r1.summary, r1.parent], ['Story', 'R1: the system must import CSV', { key: 'PROJ-1' }]);
    assert.deepStrictEqual([r2.issuetype.name, r2.parent], ['Story', { key: 'PROJ-1' }]);
    assert.deepStrictEqual([t1.issuetype.name, t1.parent], ['Sub-task', { key: 'PROJ-2' }], 'under the Story of R1');
    assert.deepStrictEqual([t2.issuetype.name, t2.parent], ['Story', { key: 'PROJ-1' }], 'no covered Story: under the Epic, never a Sub-task of an Epic');
    const items = tr.readMap(s.d).features.x.items;
    assert.deepStrictEqual(items.epic, { key: 'PROJ-1', url: 'https://acme.atlassian.net/browse/PROJ-1' });
    assert.strictEqual(items['task:T1'].key, 'PROJ-4');
    // Cloud: basic auth, and search through /search/jql.
    assert.strictEqual(j.calls[0].auth, `Basic ${Buffer.from('me@acme.test:tok-SECRET-1').toString('base64')}`);
    assert.strictEqual(j.calls[0].path, '/rest/api/2/search/jql');
    assert.strictEqual(j.calls[0].jql, 'project = "PROJ" AND labels = "playbook" AND summary ~ "Import"');
    // A second sync sends nothing.
    const before = j.calls.length;
    tr.sync(s.d, 'x', f, { tracker: a });
    assert.strictEqual(j.calls.length, before);
    // A lost map: find answers before create, so nothing is created twice.
    fs.rmSync(tr.mapFile(s.d));
    tr.sync(s.d, 'x', f, { tracker: a });
    assert.strictEqual(j.created().length, 5);
    assert.strictEqual(tr.readMap(s.d).features.x.items['task:T1'].key, 'PROJ-4');
  } finally { s.done(); }
});

test('jira find: exact summary match, JQL strings escaped', () => {
  const j = fakeJira();
  const a = jira({ project: `P"${BS}Q` }, { exec: j.exec, vars: DC });
  a.createEpic({ title: 'Import (CSV) "now"' });
  assert.deepStrictEqual(a.find({ title: 'Import (CSV) "now"' }), { key: 'PROJ-1', url: 'https://jira.acme.test/jira/browse/PROJ-1' });
  assert.deepStrictEqual(a.find({ title: 'Import' }), { key: null, url: null });
  const q = j.calls[0];
  assert.strictEqual(q.path, '/jira/rest/api/2/search', 'Data Center searches /search');
  assert.strictEqual(q.auth, 'Bearer pat-SECRET-2');
  assert.strictEqual(q.jql, `project = "P${BS}"${BS}${BS}Q" AND labels = "playbook" AND summary ~ "Import CSV now"`);
  assert.strictEqual(jqlString(`a${BS}b"c`), `"a${BS}${BS}b${BS}"c"`);
  assert.strictEqual(searchText('a:b [c] -d'), 'a b c d');
});

test('jira Data Center: a configurable epic-link field and Epic Name; long summaries are cut', () => {
  const j = fakeJira();
  const a = jira({ project: 'PROJ', epicLink: 'customfield_10008', epicName: 'customfield_10011', requirementType: 'Requirement' }, { exec: j.exec, vars: DC });
  a.createEpic({ title: 'Import' });
  a.createItem({ kind: 'requirement', title: 'R1: ' + 'x'.repeat(300), body: 'full', parent: 'PROJ-1' });
  const [epic, story] = j.created();
  assert.strictEqual(epic.customfield_10011, 'Import');
  assert.strictEqual(story.customfield_10008, 'PROJ-1');
  assert.strictEqual(story.parent, undefined);
  assert.strictEqual(story.issuetype.name, 'Requirement');
  assert.strictEqual(story.summary.length, 255);
  assert.match(j.calls.filter((c) => c.jql).at(-1).jql, /cf\[10008\] = "PROJ-1"$/);
});

test('jira events: gate news on the Epic, transitions by status name, an unknown one warns', () => {
  const j = fakeJira();
  const err = sink();
  const a = jira({ project: 'PROJ', inProgress: 'in progress' }, { exec: j.exec, vars: CLOUD, stderr: err });
  const keys = { epic: { key: 'PROJ-1' }, R1: { key: 'PROJ-2' }, 'task:T1': { key: 'PROJ-3' } };
  a.onEvent('reject', { gate: 'plan', reason: 'too vague', keys });
  a.onEvent('approve', { gate: 'tasks', keys });
  a.onEvent('task-done', { task: 'T1', keys });
  a.onEvent('release', { keys });
  const sent = j.calls.filter((c) => c.method === 'POST').map((c) => `${c.path} ${JSON.stringify(c.body)}`);
  assert.deepStrictEqual(sent, [
    '/rest/api/2/issue/PROJ-1/comment {"body":"The plan gate is rejected: too vague"}',
    '/rest/api/2/issue/PROJ-1/comment {"body":"The tasks gate is approved."}',
    '/rest/api/2/issue/PROJ-1/transitions {"transition":{"id":"11"}}',
    '/rest/api/2/issue/PROJ-3/transitions {"transition":{"id":"11"}}',
    '/rest/api/2/issue/PROJ-3/comment {"body":"Task T1 is merged into the feature branch."}',
    '/rest/api/2/issue/PROJ-3/transitions {"transition":{"id":"31"}}',
    '/rest/api/2/issue/PROJ-1/comment {"body":"Released."}',
    '/rest/api/2/issue/PROJ-1/transitions {"transition":{"id":"31"}}',
    '/rest/api/2/issue/PROJ-2/transitions {"transition":{"id":"31"}}',
  ]);
  assert.strictEqual(err.text(), '');
  // A workflow without the status: a warning, nothing moves, nothing throws.
  const b = jira({ project: 'PROJ', done: 'Shipped' }, { exec: j.exec, vars: CLOUD, stderr: err });
  assert.deepStrictEqual(b.transition('PROJ-3', 'Shipped'), { key: null, url: null });
  assert.match(err.text(), /PROJ-3 has no transition to "Shipped" \(available: Start work, Done\); left as it is/);
});

test('jira unreachable: the gate moves, the calls are pending, and the token is never printed', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('intent.md', 'why');
    s.write('spec.md', '- **R1** — import\n');
    let up = false;
    const j = fakeJira({ down: () => !up });
    const a = jira({ project: 'PROJ' }, { exec: j.exec, vars: CLOUD });
    const r = s.cli(a, 'tracker', 'sync');
    assert.strictEqual(r.code, 0);
    assert.match(r.out, /epic Import: pending/);
    assert.match(r.err, /tracker createEpic failed .*JIRA GET \/rest\/api\/2\/search\/jql: connect ECONNREFUSED/);
    assert.strictEqual(s.cli(a, 'request', 'intent').code, 0);
    assert.match(s.cli(a, 'tracker', 'pending').out, /createEpic/);
    up = true;
    assert.match(s.cli(a, 'tracker', 'sync').out, /epic Import: PROJ-1\n {2}requirement R1: import: PROJ-2/);
    // HTTP errors carry JIRA's message but never the token, even if JIRA echoes it.
    const leak = jira({ project: 'PROJ' }, { vars: CLOUD, exec: () => ({ status: 401, text: JSON.stringify({ errorMessages: ['bad token tok-SECRET-1'] }) }) });
    assert.throws(() => leak.comment('PROJ-1', 'x'), (e) => /HTTP 401 bad token \*\*\*/.test(e.message) && !e.message.includes('SECRET'));
  } finally { s.done(); }
});

test('jira: a task waits while a requirement it covers has no Story, then becomes its Sub-task', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('intent.md', 'why');
    s.write('spec.md', '- **R1** — import\n- **R2** — report\n');
    let r1down = true;
    const j = fakeJira({ down: (req) => r1down && req.method === 'POST' && JSON.parse(req.body).fields && JSON.parse(req.body).fields.summary === 'R1: import' });
    const a = jira({ project: 'PROJ' }, { exec: j.exec, vars: CLOUD });
    const f = { title: 'Import', tasks: { T1: { title: 'Parse', covers: ['R1', 'R9'] }, T2: { title: 'Docs', covers: [] } } };
    tr.sync(s.d, 'x', f, { tracker: a, stderr: sink() });
    let items = tr.readMap(s.d).features.x.items;
    assert.deepStrictEqual(Object.keys(items).sort(), ['R2', 'epic', 'task:T2'], 'T1 waits for R1; R9 is not a requirement and is ignored');
    r1down = false;
    tr.sync(s.d, 'x', f, { tracker: a });
    items = tr.readMap(s.d).features.x.items;
    const t1 = j.created().find((x) => x.summary === 'T1: Parse');
    assert.deepStrictEqual([t1.issuetype.name, t1.parent], ['Sub-task', { key: items.R1.key }]);
    assert.strictEqual(j.issues.length, 5, 'one issue each, no duplicates');
  } finally { s.done(); }
});

test('jira find: children are searched by parent without summary ~, and pages are followed', () => {
  // Cloud pages by nextPageToken.
  const cloudCalls = [];
  const pages = { '': { issues: [{ key: 'P-1', fields: { summary: 'R1: a' } }], nextPageToken: 't2' }, t2: { issues: [{ key: 'P-2', fields: { summary: 'R2: b' } }], isLast: true } };
  const c = jira({ project: 'PROJ' }, { vars: CLOUD, exec: (req) => {
    const u = new URL(req.url);
    cloudCalls.push(u.searchParams.get('jql'));
    return { status: 200, text: JSON.stringify(pages[u.searchParams.get('nextPageToken') || '']) };
  } });
  assert.strictEqual(c.find({ title: 'R2: b', parent: 'PROJ-1' }).key, 'P-2');
  assert.deepStrictEqual(cloudCalls, Array(2).fill('project = "PROJ" AND labels = "playbook" AND parent = "PROJ-1"'));
  // Data Center pages by startAt, and stops at total.
  const starts = [];
  const all = Array.from({ length: 120 }, (_, i) => ({ key: `P-${i}`, fields: { summary: `S${i}` } }));
  const d = jira({ project: 'PROJ' }, { vars: DC, exec: (req) => {
    const at = Number(new URL(req.url).searchParams.get('startAt') || 0);
    starts.push(at);
    return { status: 200, text: JSON.stringify({ issues: all.slice(at, at + 50), total: all.length }) };
  } });
  assert.strictEqual(d.find({ title: 'S110', parent: 'PROJ-1' }).key, 'P-110');
  assert.deepStrictEqual(starts, [0, 50, 100]);
  starts.length = 0;
  assert.strictEqual(d.find({ title: 'nope', parent: 'PROJ-1' }).key, null);
  assert.deepStrictEqual(starts, [0, 50, 100]);
});

test('jira: descriptions are cut to 32767 characters', () => {
  const j = fakeJira();
  jira({ project: 'PROJ' }, { exec: j.exec, vars: CLOUD }).createEpic({ title: 'Big', body: 'x'.repeat(40000) });
  assert.strictEqual(j.created()[0].description.length, 32767);
});

test('jira missing env or project: a clear error, no request sent', () => {
  const j = fakeJira();
  assert.throws(() => jira({ project: 'PROJ' }, { exec: j.exec, vars: { JIRA_BASE_URL: 'https://x' } }).createEpic({ title: 't' }),
    /JIRA needs JIRA_BASE_URL and either JIRA_EMAIL plus JIRA_API_TOKEN \(Cloud\) or JIRA_PAT \(Data Center\) in the environment/);
  assert.throws(() => jira({}, { exec: j.exec, vars: CLOUD }).find({ title: 't' }), /tracker\.project is not set/);
  // The token never travels in cleartext: plain http only to this machine.
  for (const url of ['http://jira.acme.test', 'ftp://x', 'not a url']) {
    assert.throws(() => jira({ project: 'PROJ' }, { exec: j.exec, vars: { ...DC, JIRA_BASE_URL: url } }).find({ title: 't' }), /JIRA_BASE_URL (must use https|is not a URL)/, url);
  }
  for (const url of ['http://localhost:8080', 'http://127.0.0.1:2990/jira']) {
    jira({ project: 'PROJ' }, { exec: j.exec, vars: { ...DC, JIRA_BASE_URL: url } }).find({ title: 't' });
  }
  assert.strictEqual(j.calls.length, 2);
  j.calls.length = 0;
  assert.strictEqual(j.calls.length, 0);
});

test('jira real transport: an unreachable host fails within the call, without the token', () => {
  const a = jira({ project: 'PROJ' }, { vars: { JIRA_BASE_URL: 'http://127.0.0.1:1', JIRA_PAT: 'pat-SECRET-3' } });
  assert.throws(() => a.comment('PROJ-1', 'hi'), (e) => /^JIRA POST \/rest\/api\/2\/issue\/PROJ-1\/comment: /.test(e.message) && !e.message.includes('SECRET'));
});

test('jira keys in git: pr title and pr body name the Epic and Stories; tracker pr comments the link on the Epic', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('intent.md', 'why');
    s.write('spec.md', '- **R1** — import\n');
    const j = fakeJira();
    const a = jira({ project: 'PROJ' }, { exec: j.exec, vars: CLOUD });
    assert.strictEqual(s.cli(a, 'pr', 'title').out, 'Import\n', 'no Epic yet: the title alone');
    tr.sync(s.d, 'x', { title: 'Import', tasks: { T1: { title: 'Parse', covers: ['R1'] } } }, { tracker: a });
    assert.strictEqual(s.cli(a, 'pr', 'title').out, 'PROJ-1 Import\n');
    assert.strictEqual(s.cli(a, 'pr', 'body').out, 'Refs PROJ-1\nRefs PROJ-2\n');
    const gitCli = require('../lib/cli/git');
    assert.strictEqual(gitCli.taskCommitMessage(s.d, {}, 'x', { id: 'T1', title: 'Parse' }), 'feat(x): T1 Parse\n\nRefs PROJ-3');
    const r = s.cli(a, 'tracker', 'pr', 'https://github.com/o/r/pull/9');
    assert.strictEqual(r.code, 0, r.err);
    const last = j.calls.at(-1);
    assert.deepStrictEqual([last.path, last.body], ['/rest/api/2/issue/PROJ-1/comment', { body: 'Pull request: https://github.com/o/r/pull/9' }]);
    assert.match(s.cli(a, 'tracker', 'pr', 'not-a-url').err, /usage: tracker sync/);
  } finally { s.done(); }
});

test('--key puts the starting issue in the branch through branchTemplate {key}', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'branchTemplate', 'feature/{key}-{slug}').code, 0);
    assert.strictEqual(s.cli(undefined, 'feature', 'new', 'y', '--title', 'Y', '--key', 'PROJ-123').code, 0);
    assert.strictEqual(JSON.parse(s.cli(undefined, 'status', '--json').out).branch, 'feature/PROJ-123-y');
    s.cli(undefined, 'feature', 'new', 'z', '--title', 'Z');
    assert.strictEqual(JSON.parse(s.cli(undefined, 'status', '--json').out).branch, 'feature/z');
    const bad = s.cli(undefined, 'feature', 'new', 'w', '--title', 'W', '--key', 'PROJ 1;rm');
    assert.deepStrictEqual([bad.code, /--key must be a tracker key/.test(bad.err)], [1, true]);
  } finally { s.done(); }
});

test('jira issueStatus and acceptanceField', () => {
  const j = fakeJira({ statuses: { 'CHG-7': 'Approved' } });
  const a = jira({ project: 'PROJ', acceptanceField: 'customfield_10050' }, { exec: j.exec, vars: DC });
  assert.strictEqual(a.issueStatus('CHG-7'), 'Approved');
  assert.throws(() => a.issueStatus('CHG-8'), /HTTP 404 Issue does not exist/);
  a.createItem({ kind: 'requirement', title: 'R1: import', body: 'the system must import CSV', parent: 'PROJ-1' });
  assert.strictEqual(j.created()[0].customfield_10050, 'the system must import CSV');
});

test('config set tracker jira picks the adapter with its tracker.* options', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker', 'jira').code, 0);
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker.project', 'PROJ').code, 0);
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker.epicLink', 'customfield_10008').code, 0);
    assert.strictEqual(tr.adapter(s.d).name, 'jira');
  } finally { s.done(); }
});
