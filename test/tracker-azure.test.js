'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const tr = require('../lib/tracker');
const { azure, orgBase, checkProject } = require('../lib/tracker/azure');
const guards = require('../lib/guards');
const { main } = require('../bin/playbook');

const PAT = 'pat-SECRET-1';
const VARS = { AZURE_DEVOPS_PAT: PAT };
const ORG = 'https://dev.azure.com/acme';
const OPTS = { org: ORG, project: 'My Proj' };
const STATES = ['New', 'Active', 'Resolved', 'Closed'];

// A fake Azure Boards: work items in memory, every call recorded with its path (after _apis/wit/),
// body, headers and url. A state outside STATES is refused with 400, as a process would.
function fakeAzure() {
  const calls = [];
  const items = [];
  const rest = (req) => {
    const body = req.body ? JSON.parse(req.body) : undefined;
    const p = decodeURIComponent(req.url.replace(/^.*?\/_apis\/wit\//, '').replace(/[?&]api-version=7\.1$/, ''));
    calls.push({ method: req.method, p, body, headers: req.headers, url: req.url });
    const ok = (o, status = 200) => ({ status, text: JSON.stringify(o) });
    const field = (ops, name) => (ops.find((o) => o.path === `/fields/${name}`) || {}).value;
    let m;
    if (req.method === 'POST' && (m = /^workitems\/\$(.+)$/.exec(p))) {
      const rel = body.find((o) => o.path === '/relations/-');
      const w = { id: items.length + 1, type: m[1], title: field(body, 'System.Title'), tags: field(body, 'System.Tags'), description: field(body, 'System.Description'), state: 'New', history: [], parent: rel ? Number(rel.value.url.split('/').pop()) : null, rel: rel && rel.value };
      items.push(w);
      return ok({ id: w.id }, 200);
    }
    if (req.method === 'POST' && p === 'wiql') {
      const un = (s) => s.replace(/''/g, "'");
      const q = /WorkItemType\] = '((?:[^']|'')*)' AND \[System\.Title\] = '((?:[^']|'')*)' AND \[System\.Tags\] CONTAINS 'playbook' AND \[System\.Parent\] = (\d+)$/.exec(body.query);
      const hits = items.filter((w) => w.type === un(q[1]) && w.title.toLowerCase() === un(q[2]).toLowerCase() && w.tags === 'playbook' && w.parent === Number(q[3]));
      return ok({ workItems: hits.map((w) => ({ id: w.id })) });
    }
    if (req.method === 'GET' && (m = /^workitems\?ids=([\d,]+)&fields=System\.Title$/.exec(p))) {
      return ok({ value: m[1].split(',').map((n) => items[Number(n) - 1]).map((w) => ({ id: w.id, fields: { 'System.Title': w.title } })) });
    }
    if (req.method === 'PATCH' && (m = /^workitems\/(\d+)$/.exec(p))) {
      const w = items[Number(m[1]) - 1];
      if (!w) return ok({ message: 'TF401232: Work item does not exist' }, 404);
      const state = field(body, 'System.State');
      if (state !== undefined) {
        if (!STATES.includes(state)) return ok({ message: `TF401320: Rule Error for field State. Error code: Required, InvalidListValue.` }, 400);
        w.state = state;
      }
      const h = field(body, 'System.History');
      if (h !== undefined) w.history.push(h);
      return ok({ id: w.id });
    }
    return ok({ message: 'not found' }, 404);
  };
  const sent = () => calls.filter((c) => c.method === 'PATCH').map((c) => `${c.p} ${JSON.stringify(c.body.map((o) => o.value))}`);
  return { calls, items, rest, sent };
}

function setup() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-az-')));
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

test('azure sync: an Epic, User Stories under it, Tasks under their story; idempotent', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('intent.md', 'Why we <import>.\nTwo lines.');
    s.write('spec.md', "- **R1** — import CSV\n- **R2** — don't lose rows\n");
    const g = fakeAzure();
    const a = azure(OPTS, { exec: g.rest, vars: VARS });
    const f = { title: 'Import', tasks: { T1: { title: 'Parse', covers: ['R1'] }, T2: { title: 'Docs' } } };
    tr.sync(s.d, 'x', f, { tracker: a });
    assert.deepStrictEqual(g.items.map((w) => [w.id, w.type, w.title, w.tags, w.parent]), [
      [1, 'Epic', 'Import', 'playbook', null],
      [2, 'User Story', 'R1: import CSV', 'playbook', 1],
      [3, 'User Story', "R2: don't lose rows", 'playbook', 1],
      [4, 'Task', 'T1: Parse', 'playbook', 2],
      [5, 'Task', 'T2: Docs', 'playbook', 1],
    ]);
    assert.strictEqual(g.items[0].description, 'Why we &lt;import&gt;.<br>Two lines.');
    assert.deepStrictEqual(g.items[1].rel, { rel: 'System.LinkTypes.Hierarchy-Reverse', url: 'https://dev.azure.com/acme/_apis/wit/workItems/1' });
    const c = g.calls[0];
    assert.strictEqual(c.url, 'https://dev.azure.com/acme/My%20Proj/_apis/wit/workitems/$Epic?api-version=7.1');
    assert.strictEqual(c.headers['Content-Type'], 'application/json-patch+json');
    assert.strictEqual(c.headers.Authorization, `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`);
    const items = tr.readMap(s.d).features.x.items;
    assert.deepStrictEqual(items.epic, { key: '1', url: 'https://dev.azure.com/acme/My%20Proj/_workitems/edit/1' });
    // A second sync sends nothing.
    const before = g.calls.length;
    tr.sync(s.d, 'x', f, { tracker: a });
    assert.strictEqual(g.calls.length, before);
    // A lost map of the items: WIQL finds each before create (quotes escaped), nothing is created twice.
    const m = tr.readMap(s.d);
    m.features.x.items = { epic: m.features.x.items.epic };
    fs.writeFileSync(tr.mapFile(s.d), JSON.stringify(m));
    tr.sync(s.d, 'x', f, { tracker: a });
    assert.strictEqual(g.items.length, 5);
    assert.match(g.calls.find((x) => x.p === 'wiql' && /R2/.test(x.body.query)).body.query, /\[System\.Title\] = 'R2: don''t lose rows'/);
    assert.deepStrictEqual(Object.fromEntries(Object.entries(tr.readMap(s.d).features.x.items).map(([k, v]) => [k, v.key])), { epic: '1', R1: '2', R2: '3', 'task:T1': '4', 'task:T2': '5' });
  } finally { s.done(); }
});

test('azure find: needs the parent and an exact title; type names are options', () => {
  const g = fakeAzure();
  const a = azure({ ...OPTS, requirementType: 'Product Backlog Item' }, { exec: g.rest, vars: VARS });
  a.createEpic({ title: 'E' });
  a.createItem({ kind: 'requirement', title: 'R1: Abc', parent: '1' });
  assert.strictEqual(g.items[1].type, 'Product Backlog Item');
  assert.deepStrictEqual(a.find({ title: 'R1: Abc', kind: 'requirement' }), { key: null, url: null }, 'no parent, no lookup');
  assert.strictEqual(a.find({ title: 'R1: abc', parent: '1', kind: 'requirement' }).key, null, 'WIQL ignores case, the compare does not');
  assert.strictEqual(a.find({ title: 'R1: Abc', parent: '1', kind: 'requirement' }).key, '2');
  assert.throws(() => a.find({ title: 'x', parent: '1 OR 1=1' }), /is not an Azure DevOps work item id/);
});

test('azure events: gate news on the Epic, tasks approved moves to Active, task-done and release close, pr link, invalid state warns', () => {
  const g = fakeAzure();
  const err = sink();
  const a = azure(OPTS, { exec: g.rest, vars: VARS, stderr: err });
  const keys = { epic: { key: '1' }, R1: { key: '2' }, 'task:T1': { key: '3' } };
  for (let n = 0; n < 3; n += 1) a.createEpic({ title: `i${n}` });
  a.onEvent('reject', { gate: 'plan', reason: 'too <vague>', keys });
  a.onEvent('approve', { gate: 'tasks', keys });
  a.onEvent('task-done', { task: 'T1', keys });
  a.onEvent('release', { keys });
  a.onEvent('pr', { url: 'https://dev.azure.com/acme/My%20Proj/_git/r/pullrequest/9', keys });
  a.onEvent('pr', { keys });
  assert.deepStrictEqual(g.sent(), [
    'workitems/1 ["The plan gate is rejected: too &lt;vague&gt;"]',
    'workitems/1 ["The tasks gate is approved."]',
    'workitems/1 ["Active"]',
    'workitems/3 ["Active"]',
    'workitems/3 ["Task T1 is merged into the feature branch."]',
    'workitems/3 ["Closed"]',
    'workitems/1 ["Released."]',
    'workitems/1 ["Closed"]',
    'workitems/1 ["Pull request: https://dev.azure.com/acme/My%20Proj/_git/r/pullrequest/9"]',
  ]);
  assert.strictEqual(g.calls.at(-1).headers['Content-Type'], 'application/json-patch+json');
  assert.strictEqual(err.text(), '');
  const n = g.calls.length;
  assert.deepStrictEqual(a.onEvent('deploy', { keys }), { key: null, url: null });
  assert.strictEqual(g.calls.length, n, 'an unknown event sends nothing');
  assert.match(err.text(), /event deploy has no meaning for Azure DevOps; ignored/);
  // A state the process refuses warns and never throws; configured names are used.
  assert.deepStrictEqual(a.transition('1', 'Shipped'), { key: null, url: null });
  assert.match(err.text(), /work item 1 cannot move to "Shipped" \(Azure DevOps PATCH workitems\/1: HTTP 400 TF401320: Rule Error for field State/);
  const b = azure({ ...OPTS, activeState: 'Doing', closedState: 'Resolved' }, { exec: g.rest, vars: VARS, stderr: err });
  b.onEvent('approve', { gate: 'tasks', keys });
  b.transition('3', 'done');
  assert.match(err.text(), /work item 1 cannot move to "Doing"/);
  assert.strictEqual(g.items[2].state, 'Resolved');
  // Other failures still throw, so the call is recorded as pending.
  assert.throws(() => a.transition('99', 'closed'), /HTTP 404/);
});

test('azure real transport: a redirect is refused and the token never reaches its target', async () => {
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
    const a = azure({ org: `http://127.0.0.1:${port}/coll`, server: `127.0.0.1:${port}`, project: 'P' }, { vars: VARS, timeoutMs: 10000 });
    assert.throws(() => a.comment('1', 'hi'), (e) => /Azure DevOps PATCH workitems\/1: HTTP 302 redirect refused/.test(e.message) && !e.message.includes('SECRET'));
    await new Promise((ok) => setTimeout(ok, 100));
    assert.doesNotMatch(out, /HIT/, 'the redirect target was never called');
  } finally { srv.kill(); }
});

test('azure: no PAT is a clear error, nothing sent; the PAT never appears in messages', () => {
  const g = fakeAzure();
  assert.throws(() => azure(OPTS, { exec: g.rest, vars: {} }).createEpic({ title: 't' }),
    /Azure DevOps needs a personal access token \(Work Items: Read & write\) in AZURE_DEVOPS_PAT or AZURE_DEVOPS_EXT_PAT/);
  assert.strictEqual(g.calls.length, 0);
  // The az CLI's variable works too.
  azure(OPTS, { exec: g.rest, vars: { AZURE_DEVOPS_EXT_PAT: 'ext-1' } }).createEpic({ title: 't' });
  assert.strictEqual(g.calls[0].headers.Authorization, `Basic ${Buffer.from(':ext-1').toString('base64')}`);
  // HTTP errors carry the server's message but never the PAT, raw or encoded, even if echoed.
  const b64 = Buffer.from(`:${PAT}`).toString('base64');
  const leak = azure(OPTS, { vars: VARS, exec: () => ({ status: 401, text: JSON.stringify({ message: `bad ${PAT} ${b64}` }) }) });
  assert.throws(() => leak.comment('1', 'x'), (e) => /HTTP 401 bad \*\*\* \*\*\*/.test(e.message) && !e.message.includes('SECRET') && !e.message.includes(b64));
  const thrown = azure(OPTS, { vars: VARS, exec: () => { throw new Error(`connect failed ${PAT}`); } });
  assert.throws(() => thrown.comment('1', 'x'), (e) => /connect failed \*\*\*/.test(e.message) && !e.message.includes('SECRET'));
  // A refused PAT that answers with a sign-in page.
  const signin = azure(OPTS, { vars: VARS, exec: () => ({ status: 203, text: '<html>' }) });
  assert.throws(() => signin.comment('1', 'x'), /HTTP 203 \(a sign-in page\): the personal access token was not accepted/);
});

test('azure org and project: validated before anything is sent', () => {
  for (const [org, base] of [
    ['https://dev.azure.com/acme', 'https://dev.azure.com/acme'],
    ['https://dev.azure.com/acme-2/', 'https://dev.azure.com/acme-2'],
    ['https://acme.visualstudio.com', 'https://acme.visualstudio.com'],
    ['https://acme.visualstudio.com/DefaultCollection', 'https://acme.visualstudio.com/DefaultCollection'],
  ]) assert.strictEqual(orgBase(org), base, org);
  assert.strictEqual(orgBase('https://tfs.acme.test/tfs/Coll', 'tfs.acme.test'), 'https://tfs.acme.test/tfs/Coll');
  assert.throws(() => orgBase(''), /tracker\.org is not set/);
  for (const bad of ['acme', 'https://dev.azure.com', 'https://dev.azure.com/a/b', 'https://dev.azure.com/a?x=1', 'https://u:p@dev.azure.com/a',
    'https://evil.test/acme', 'https://dev.azure.com.evil.test/acme', 'https://acme.visualstudio.com/Proj', 'https://tfs.acme.test/tfs']) {
    assert.throws(() => orgBase(bad), /is not an Azure DevOps organization URL/, bad);
  }
  assert.throws(() => orgBase('https://tfs.acme.test/tfs', 'other.test'), /is not an Azure DevOps organization URL/);
  for (const bad of ['http://dev.azure.com/acme', 'http://tfs.acme.test/tfs', 'ftp://dev.azure.com/acme']) {
    assert.throws(() => orgBase(bad, 'tfs.acme.test'), /tracker\.org must use https/, bad);
  }
  for (const ok of ['My Proj', 'p', 'Proj_1.v-2', 'Projekt Ü']) assert.strictEqual(checkProject(ok), ok);
  assert.throws(() => checkProject(''), /tracker\.project is not set/);
  for (const bad of ['../x', 'a/b', '_x', '.x', '-x', 'x.', 'a?b', 'a#b', 'x'.repeat(65)]) assert.throws(() => checkProject(bad), /is not an Azure DevOps project name/, bad);
  const g = fakeAzure();
  assert.throws(() => azure({ org: ORG, project: 'a/b' }, { exec: g.rest, vars: VARS }).comment('1', 'x'), /not an Azure DevOps project name/);
  assert.throws(() => azure({ project: 'P' }, { exec: g.rest, vars: VARS }).comment('1', 'x'), /tracker\.org is not set/);
  assert.throws(() => azure(OPTS, { exec: g.rest, vars: VARS }).comment('1/../2', 'x'), /is not an Azure DevOps work item id/);
  assert.strictEqual(g.calls.length, 0);
});

test('config set tracker azure picks the adapter', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker', 'azure').code, 0);
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker.org', ORG).code, 0);
    assert.strictEqual(tr.adapter(s.d).name, 'azure');
  } finally { s.done(); }
});

test('H4 blocks Azure DevOps PATs by their AZDO signature and where they are assigned', () => {
  const pat84 = `${'a1B2c3D4'.repeat(9)}JQQJAZDOx1Y2`;
  assert.strictEqual(pat84.length, 84);
  assert.strictEqual(pat84.slice(76, 80), 'AZDO');
  const deny = (content) => guards.decideSecrets({ toolName: 'Write', relMain: 'a.js', content });
  assert.ok(deny(`const t = "${pat84}";`));
  assert.ok(deny(`AZURE_DEVOPS_PAT=${'q'.repeat(52)}`));
  assert.ok(deny(`export AZURE_DEVOPS_EXT_PAT="${'abcdefghij2345'.repeat(3)}"`));
  // Placeholders, a signature in the wrong place and other lengths pass.
  assert.strictEqual(deny('export AZURE_DEVOPS_PAT=<your PAT>'), null);
  assert.strictEqual(deny(`x ${pat84}9 y`), null, '85 characters');
  assert.strictEqual(deny(`x ${'A'.repeat(40)}AZDO${'B'.repeat(40)} y`), null, 'AZDO at 40');
  assert.strictEqual(deny(`sha ${'a'.repeat(84)}`), null);
});
