'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const tr = require('../lib/tracker');
const { linear, checkTeam, ENDPOINT, Q } = require('../lib/tracker/linear');
const { fetchExec } = require('../lib/tracker/gitlab');
const guards = require('../lib/guards');
const { main } = require('../bin/playbook');

const KEY = 'lin_api_SECRET1';
const VARS = { LINEAR_API_KEY: KEY };
const OPTS = { team: 'ENG' };
const STATES = ['Backlog', 'Todo', 'In Progress', 'Done', 'Canceled'];

// A fake Linear: issues in memory, every request recorded with its operation, variables, headers
// and url. Operations are told apart by name, so the query text itself is never parsed for values.
function fakeLinear({ labels = [] } = {}) {
  const calls = [];
  const issues = [];
  const lbls = labels.map((l, n) => ({ id: `lbl-${n}`, ...l }));
  const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const byId = (id) => issues.find((i) => i.id === id || i.identifier === id);
  const rest = (req) => {
    const { query, variables: v } = JSON.parse(req.body);
    const op = /^(?:query|mutation) (\w+)/.exec(query)[1];
    calls.push({ op, v, query, headers: req.headers, url: req.url });
    const ok = (data) => ({ status: 200, text: JSON.stringify({ data }) });
    switch (op) {
      case 'Team': return ok({ teams: { nodes: v.key === 'ENG' ? [{ id: 'team-eng', key: 'ENG' }] : [] } });
      case 'States': return ok({ workflowStates: { nodes: STATES.map((name, n) => ({ id: `st-${n}`, name })) } });
      case 'Labels': return ok({ issueLabels: { nodes: lbls.filter((l) => l.name === v.name) } });
      case 'LabelCreate': { const l = { id: `lbl-${lbls.length}`, name: v.input.name, team: { id: v.input.teamId } }; lbls.push(l); return ok({ issueLabelCreate: { success: true, issueLabel: { id: l.id } } }); }
      case 'Issue': { const i = byId(v.id); return ok({ issue: i ? { id: i.id, identifier: i.identifier, url: i.url } : null }); }
      case 'IssueCreate': {
        const n = issues.length + 1;
        const i = { id: uuid(n), identifier: `ENG-${n}`, url: `https://linear.app/acme/issue/ENG-${n}`, title: v.input.title, description: v.input.description, labelIds: v.input.labelIds, parentId: v.input.parentId || null, stateId: 'st-0', comments: [] };
        issues.push(i);
        return ok({ issueCreate: { success: true, issue: { id: i.id, identifier: i.identifier, url: i.url } } });
      }
      case 'Find': {
        const f = v.filter;
        const hits = issues.filter((i) => i.title.toLowerCase() === f.title.eq.toLowerCase() && i.labelIds.includes(f.labels.some.id.eq) && i.parentId === f.parent.id.eq);
        return ok({ issues: { nodes: hits.map((i) => ({ id: i.id, identifier: i.identifier, url: i.url, title: i.title })) } });
      }
      case 'IssueUpdate': { byId(v.id).stateId = v.input.stateId; return ok({ issueUpdate: { success: true } }); }
      case 'CommentCreate': { byId(v.input.issueId).comments.push(v.input.body); return ok({ commentCreate: { success: true } }); }
      default: return { status: 400, text: JSON.stringify({ errors: [{ message: `unknown ${op}` }] }) };
    }
  };
  const writes = () => calls.filter((c) => /Update|CommentCreate/.test(c.op)).map((c) => `${c.op} ${JSON.stringify(c.v)}`);
  return { calls, issues, lbls, rest, writes, uuid };
}

function setup() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-ln-')));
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

test('linear sync: a feature issue, labelled sub-issues under it; idempotent', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('intent.md', 'Why we import.');
    s.write('spec.md', '- **R1** — import CSV\n');
    // The feature label exists in the workspace; the other two are created in the team.
    const g = fakeLinear({ labels: [{ name: 'playbook-feature', team: null }, { name: 'playbook-task', team: { id: 'team-other' } }] });
    const a = linear(OPTS, { exec: g.rest, vars: VARS });
    const f = { title: 'Import', tasks: { T1: { title: 'Parse', covers: ['R1'] } } };
    tr.sync(s.d, 'x', f, { tracker: a });
    assert.deepStrictEqual(g.issues.map((i) => [i.identifier, i.title, i.labelIds.join(','), i.parentId, i.description]), [
      ['ENG-1', 'Import', 'lbl-0', null, 'Why we import.'],
      ['ENG-2', 'R1: import CSV', 'lbl-2', g.uuid(1), 'import CSV'],
      ['ENG-3', 'T1: Parse', 'lbl-3', g.uuid(1), undefined],
    ]);
    assert.deepStrictEqual(g.lbls.slice(2).map((l) => [l.name, l.team.id]), [['playbook-requirement', 'team-eng'], ['playbook-task', 'team-eng']], "another team's label is not used");
    const c = g.calls[0];
    assert.strictEqual(c.url, 'https://api.linear.app/graphql');
    assert.strictEqual(c.headers.Authorization, KEY, 'a personal key is sent without Bearer');
    assert.deepStrictEqual(tr.readMap(s.d).features.x.items.epic, { key: 'ENG-1', url: 'https://linear.app/acme/issue/ENG-1' });
    // A second sync sends nothing.
    const before = g.calls.length;
    tr.sync(s.d, 'x', f, { tracker: a });
    assert.strictEqual(g.calls.length, before);
    // A lost map of the items, with a fresh adapter: the parent's UUID is looked up from its
    // identifier, the search finds each item, and nothing is created twice.
    const m = tr.readMap(s.d);
    m.features.x.items = { epic: m.features.x.items.epic };
    fs.writeFileSync(tr.mapFile(s.d), JSON.stringify(m));
    tr.sync(s.d, 'x', f, { tracker: linear(OPTS, { exec: g.rest, vars: VARS }) });
    assert.strictEqual(g.issues.length, 3);
    assert.ok(g.calls.some((x) => x.op === 'Issue' && x.v.id === 'ENG-1'));
    assert.deepStrictEqual(Object.fromEntries(Object.entries(tr.readMap(s.d).features.x.items).map(([k, v]) => [k, v.key])), { epic: 'ENG-1', R1: 'ENG-2', 'task:T1': 'ENG-3' });
  } finally { s.done(); }
});

test('linear find: needs the parent, its kind label and an exact title', () => {
  const g = fakeLinear();
  const a = linear({ ...OPTS, taskLabel: 'pb task' }, { exec: g.rest, vars: VARS });
  a.createEpic({ title: 'E' });
  a.createItem({ kind: 'task', title: 'T1: Abc', parent: 'ENG-1' });
  assert.strictEqual(g.lbls.find((l) => l.id === g.issues[1].labelIds[0]).name, 'pb task');
  assert.strictEqual(g.issues[1].parentId, g.uuid(1));
  assert.deepStrictEqual(a.find({ title: 'T1: Abc' }), { key: null, url: null }, 'no parent, no lookup');
  assert.strictEqual(a.find({ title: 'T1: abc', parent: 'ENG-1' }).key, null, 'the exact compare decides');
  assert.strictEqual(a.find({ title: 'T1: Abc', parent: 'ENG-1', kind: 'requirement' }).key, null, 'another kind');
  assert.strictEqual(a.find({ title: 'T1: Abc', parent: 'ENG-1' }).key, 'ENG-2');
  assert.throws(() => a.find({ title: 'x', parent: 'ENG-1 OR 1' }), /is not a Linear issue identifier/);
});

test('linear: values travel as variables; the query text never changes', () => {
  const g = fakeLinear();
  const a = linear(OPTS, { exec: g.rest, vars: VARS });
  a.createEpic({ title: 'plain', body: 'b' });
  a.createItem({ kind: 'task', title: 'evil "}){ issueDelete(id: "x") { success } }', body: '"}){', parent: 'ENG-1' });
  a.comment('ENG-2', '"}){ a');
  for (const c of g.calls) assert.ok(Object.values(Q).includes(c.query), `${c.op} sent a fixed query`);
  assert.ok(!g.calls.some((c) => c.query.includes('"}){') || c.query.includes('issueDelete')));
  assert.strictEqual(g.issues[1].title, 'evil "}){ issueDelete(id: "x") { success } }');
});

test('linear events: gate news on the feature, tasks approved moves to In Progress, task-done and release to Done, pr link, unknown state warns', () => {
  const g = fakeLinear();
  const err = sink();
  const a = linear(OPTS, { exec: g.rest, vars: VARS, stderr: err });
  for (let n = 0; n < 3; n += 1) a.createEpic({ title: `i${n}` });
  const keys = { epic: { key: 'ENG-1' }, R1: { key: 'ENG-2' }, 'task:T1': { key: 'ENG-3' } };
  a.onEvent('reject', { gate: 'plan', reason: 'too vague', keys });
  a.onEvent('approve', { gate: 'tasks', keys });
  a.onEvent('task-done', { task: 'T1', keys });
  a.onEvent('release', { keys });
  a.onEvent('pr', { url: 'https://github.com/o/r/pull/9', keys });
  a.onEvent('pr', { keys });
  const u = g.uuid;
  assert.deepStrictEqual(g.writes(), [
    `CommentCreate {"input":{"issueId":"${u(1)}","body":"The plan gate is rejected: too vague"}}`,
    `CommentCreate {"input":{"issueId":"${u(1)}","body":"The tasks gate is approved."}}`,
    `IssueUpdate {"id":"${u(1)}","input":{"stateId":"st-2"}}`,
    `IssueUpdate {"id":"${u(3)}","input":{"stateId":"st-2"}}`,
    `CommentCreate {"input":{"issueId":"${u(3)}","body":"Task T1 is merged into the feature branch."}}`,
    `IssueUpdate {"id":"${u(3)}","input":{"stateId":"st-3"}}`,
    `CommentCreate {"input":{"issueId":"${u(1)}","body":"Released."}}`,
    `IssueUpdate {"id":"${u(1)}","input":{"stateId":"st-3"}}`,
    `CommentCreate {"input":{"issueId":"${u(1)}","body":"Pull request: https://github.com/o/r/pull/9"}}`,
  ]);
  assert.strictEqual(g.calls.filter((c) => c.op === 'States').length, 1, 'states are looked up once');
  assert.strictEqual(err.text(), '');
  const n = g.calls.length;
  assert.deepStrictEqual(a.onEvent('deploy', { keys }), { key: null, url: null });
  assert.strictEqual(g.calls.length, n, 'an unknown event sends nothing');
  assert.match(err.text(), /event deploy has no meaning for Linear; ignored/);
  // A state name the team lacks warns, never throws, and sends no update.
  assert.deepStrictEqual(a.transition('ENG-1', 'Shipped'), { key: null, url: null });
  assert.match(err.text(), /team ENG has no workflow state "Shipped"; ENG-1 left as it is/);
  const b = linear({ ...OPTS, doing: 'Started' }, { exec: g.rest, vars: VARS, stderr: err });
  b.onEvent('approve', { gate: 'tasks', keys });
  assert.match(err.text(), /no workflow state "Started"/);
  assert.strictEqual(g.writes().filter((w) => w.startsWith('IssueUpdate')).length, 4);
});

test('linear: GraphQL errors fail, even in a 200, and never carry the key', () => {
  const err = (status, text) => linear(OPTS, { vars: VARS, exec: () => ({ status, text }) });
  assert.throws(() => err(200, JSON.stringify({ data: null, errors: [{ message: 'Entity not found' }, { message: `bad ${KEY}` }] })).comment('ENG-1', 'x'),
    (e) => /^Linear Issue: Entity not found; bad \*\*\*$/.test(e.message) && !e.message.includes('SECRET'));
  assert.throws(() => err(400, JSON.stringify({ errors: [{ message: 'Authentication required' }] })).comment('ENG-1', 'x'), /Linear Issue: Authentication required/);
  assert.throws(() => err(500, '<html>').comment('ENG-1', 'x'), /Linear Issue: HTTP 500/);
  assert.throws(() => err(200, '{}').comment('ENG-1', 'x'), /Linear Issue: HTTP 200 but the answer has no data/);
  assert.throws(() => linear(OPTS, { vars: VARS, exec: () => { throw new Error(`connect failed ${KEY}`); } }).comment('ENG-1', 'x'),
    (e) => /connect failed \*\*\*/.test(e.message) && !e.message.includes('SECRET'));
  // A failed create throws, so the call is recorded as pending.
  const g = fakeLinear();
  assert.throws(() => linear({ team: 'OPS' }, { exec: g.rest, vars: VARS }).createEpic({ title: 't' }), /no Linear team with key OPS/);
});

test('linear real transport: a redirect is refused and the key never reaches its target', async () => {
  // The server runs in its own process: the adapter's request blocks this one.
  const srv = spawn(process.execPath, ['-e', `const h=require('node:http');const s=h.createServer((q,r)=>{
if(q.url.startsWith('/target')){process.stdout.write('HIT '+(q.headers.authorization||'')+'\\n');r.end('{}');return;}
r.writeHead(302,{Location:'http://127.0.0.1:'+s.address().port+'/target'});r.end();});
s.listen(0,'127.0.0.1',()=>process.stdout.write('PORT '+s.address().port+'\\n'));`]);
  let out = '';
  srv.stdout.on('data', (d) => { out += d; });
  try {
    const port = await new Promise((ok, no) => {
      const t = setInterval(() => { const m = /PORT (\d+)/.exec(out); if (m) { clearInterval(t); ok(m[1]); } }, 20);
      srv.on('exit', () => { clearInterval(t); no(new Error('server exited')); });
    });
    // The host is pinned, so the test sends the adapter's own request, unchanged but for the
    // address, through the real transport to the local server.
    const urls = [];
    const exec = (req) => { urls.push(req.url); return fetchExec({ ...req, url: `http://127.0.0.1:${port}/graphql` }, 10000); };
    const a = linear(OPTS, { vars: VARS, exec });
    assert.throws(() => a.comment('ENG-1', 'hi'), (e) => /Linear Issue: HTTP 302 redirect refused/.test(e.message) && !e.message.includes('SECRET'));
    assert.deepStrictEqual(urls, [ENDPOINT]);
    await new Promise((ok) => setTimeout(ok, 100));
    assert.doesNotMatch(out, /HIT/, 'the redirect target was never called');
  } finally { srv.kill(); }
});

test('linear: no key is a clear error, nothing sent; an OAuth token goes as Bearer', () => {
  const g = fakeLinear();
  assert.throws(() => linear(OPTS, { exec: g.rest, vars: {} }).createEpic({ title: 't' }),
    (e) => /^Linear needs an API key in LINEAR_API_KEY/.test(e.message));
  assert.strictEqual(g.calls.length, 0);
  linear(OPTS, { exec: g.rest, vars: { LINEAR_API_KEY: 'lin_oauth_abc' } }).createEpic({ title: 't' });
  assert.strictEqual(g.calls[0].headers.Authorization, 'Bearer lin_oauth_abc');
});

test('linear team: set, uppercase letters and digits, checked before anything is sent', () => {
  for (const ok of ['ENG', 'OPS2', 'A']) assert.strictEqual(checkTeam(ok), ok);
  assert.throws(() => checkTeam(''), /tracker\.team is not set/);
  for (const bad of ['eng', 'EN-G', 'ENG ', '"}){', 'X'.repeat(21)]) assert.throws(() => checkTeam(bad), /is not a Linear team key/, bad);
  const g = fakeLinear();
  assert.throws(() => linear({ team: 'eng' }, { exec: g.rest, vars: VARS }).createEpic({ title: 't' }), /is not a Linear team key/);
  assert.throws(() => linear({}, { exec: g.rest, vars: VARS }).createEpic({ title: 't' }), /tracker\.team is not set/);
  assert.throws(() => linear(OPTS, { exec: g.rest, vars: VARS }).comment('../x', 'x'), /is not a Linear issue identifier/);
  assert.strictEqual(g.calls.length, 0);
});

test('config set tracker linear picks the adapter', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker', 'linear').code, 0);
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker.team', 'ENG').code, 0);
    assert.strictEqual(tr.adapter(s.d).name, 'linear');
  } finally { s.done(); }
});

test('H4 blocks Linear keys by their prefixes and where they are assigned', () => {
  const deny = (content) => guards.decideSecrets({ toolName: 'Write', relMain: 'a.js', content });
  const tail = 'a1B2c3D4'.repeat(5);
  assert.ok(deny(`const k = "lin_api_${tail}";`));
  assert.ok(deny(`token: lin_oauth_${tail}${tail}`));
  assert.ok(deny(`LINEAR_API_KEY=${'q'.repeat(40)}`));
  assert.ok(deny(`export LINEAR_API_KEY="${'abcdefghij'.repeat(3)}"`));
  // Placeholders and short strings pass.
  assert.strictEqual(deny('export LINEAR_API_KEY=<your key>'), null);
  assert.strictEqual(deny('lin_api_short'), null);
  assert.strictEqual(deny('see the lin_api_ prefix'), null);
});
