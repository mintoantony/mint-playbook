'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const tr = require('../lib/tracker');
const { gitlab, checkProject } = require('../lib/tracker/gitlab');
const guards = require('../lib/guards');
const { main } = require('../bin/playbook');

const TOKEN = 'tok-SECRET-1';
const REST = { GITLAB_TOKEN: TOKEN };

// A fake GitLab: issues in memory, every call recorded as "METHOD path" with its body.
// rest() answers the REST seam, glab() answers the glab seam (auth status, then api calls).
function fakeGitlab({ linksFail = false, authed = true } = {}) {
  const calls = [];
  const issues = [];
  const links = [];
  const handle = (method, p, body) => {
    calls.push({ method, p, body });
    const u = new URL(p, 'https://x/');
    const parts = u.pathname.split('/').filter(Boolean); // projects, <id>, issues, <iid>, ...
    const get = (iid) => issues.find((i) => i.iid === Number(iid));
    if (parts[0] !== 'projects') return [404, { message: '404 Not found' }];
    if (parts.length === 2) return [200, { id: 77 }];
    if (method === 'POST' && parts.length === 3) {
      const i = { iid: issues.length + 1, title: body.title, description: body.description, labels: body.labels.split(','), state: 'opened', web_url: `https://gitlab.com/g/p/-/issues/${issues.length + 1}` };
      issues.push(i);
      return [201, i];
    }
    if (method === 'GET' && parts.length === 3) {
      const label = u.searchParams.get('labels');
      return [200, issues.filter((i) => i.labels.includes(label))];
    }
    if (parts[4] === 'notes') return [201, { id: 1 }];
    const i = get(parts[3]);
    if (!i) return [404, { message: '404 Issue Not Found' }];
    if (parts[4] === 'links') {
      if (method === 'GET') return [200, links.filter((l) => l[0] === i.iid).map((l) => ({ iid: l[1] }))];
      if (linksFail) return [403, { message: '403 Forbidden' }];
      if (links.some((l) => l[0] === i.iid && l[1] === body.target_issue_iid)) return [409, { message: 'Issue(s) already assigned' }];
      links.push([i.iid, body.target_issue_iid]);
      return [201, {}];
    }
    if (method === 'GET') return [200, i];
    if (method === 'PUT') {
      if (body.state_event) i.state = body.state_event === 'close' ? 'closed' : 'opened';
      if (body.add_labels) i.labels.push(body.add_labels);
      if (body.description !== undefined) i.description = body.description;
      return [200, i];
    }
    return [404, { message: '404' }];
  };
  const rest = (req) => {
    const [status, o] = handle(req.method, req.url.replace(/^https:\/\/[^/]+\/api\/v4\//, ''), req.body ? JSON.parse(req.body) : undefined);
    calls.at(-1).token = req.headers['PRIVATE-TOKEN'];
    calls.at(-1).url = req.url;
    return { status, text: JSON.stringify(o) };
  };
  const glab = (args, input) => {
    if (args[0] === 'auth') { if (!authed) throw new Error('glab auth status: not logged in'); return ''; }
    const [status, o] = handle(args[args.indexOf('--method') + 1], args[3], input ? JSON.parse(input) : undefined);
    calls.at(-1).args = args;
    if (status >= 300) throw new Error(`glab api: ${o.message}`);
    return JSON.stringify(o);
  };
  const noGlab = () => { const e = new Error('spawnSync glab ENOENT'); e.code = 'ENOENT'; throw e; };
  const sent = () => calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.p} ${JSON.stringify(c.body)}`);
  return { calls, issues, links, rest, glab, noGlab, sent };
}

function setup() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-gl-')));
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

test('gitlab sync: a feature issue, linked requirement and task issues; idempotent', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('intent.md', 'Why we import.');
    s.write('spec.md', '- **R1** — import CSV\n');
    const g = fakeGitlab();
    const a = gitlab({ project: 'g/p', labels: 'team-a' }, { exec: g.rest, glab: g.noGlab, vars: REST });
    const f = { title: 'Import', tasks: { T1: { title: 'Parse', covers: ['R1'] } } };
    tr.sync(s.d, 'x', f, { tracker: a });
    assert.deepStrictEqual(g.issues.map((i) => [i.iid, i.title, i.labels.join(','), i.description]), [
      [1, 'Import', 'playbook::feature,team-a', 'Why we import.'],
      [2, 'R1: import CSV', 'playbook::requirement,team-a', 'import CSV\n\nPart of #1'],
      [3, 'T1: Parse', 'playbook::task,team-a', 'Part of #1'],
    ]);
    assert.deepStrictEqual(g.links, [[2, 1], [3, 1]]);
    assert.strictEqual(g.calls[0].url, 'https://gitlab.com/api/v4/projects/g%2Fp/issues');
    assert.strictEqual(g.calls[0].token, TOKEN);
    const items = tr.readMap(s.d).features.x.items;
    assert.deepStrictEqual(items.epic, { key: '1', url: 'https://gitlab.com/g/p/-/issues/1' });
    // A second sync sends nothing.
    const before = g.calls.length;
    tr.sync(s.d, 'x', f, { tracker: a });
    assert.strictEqual(g.calls.length, before);
    // A lost map of the items: find answers before create, and the link is not added twice.
    const m = tr.readMap(s.d);
    m.features.x.items = { epic: m.features.x.items.epic };
    fs.writeFileSync(tr.mapFile(s.d), JSON.stringify(m));
    tr.sync(s.d, 'x', f, { tracker: a });
    assert.strictEqual(g.issues.length, 3);
    assert.deepStrictEqual(g.links, [[2, 1], [3, 1]]);
    assert.strictEqual(tr.readMap(s.d).features.x.items['task:T1'].key, '3');
  } finally { s.done(); }
});

test('gitlab links: a refused link becomes one task-list line in the feature', () => {
  const g = fakeGitlab({ linksFail: true });
  const err = sink();
  const a = gitlab({ project: 'g/p' }, { exec: g.rest, glab: g.noGlab, vars: REST, stderr: err });
  a.createEpic({ title: 'Import', body: 'why' });
  a.createItem({ kind: 'task', title: 'T1: a', parent: '1' });
  a.createItem({ kind: 'task', title: 'T1: a', parent: '1' }); // a retry finds it and adds no second line
  assert.strictEqual(g.issues.length, 2);
  assert.strictEqual(g.issues[0].description, 'why\n- [ ] #2');
  assert.match(err.text(), /issue link #2 to #1 failed \(GitLab POST projects\/g%2Fp\/issues\/2\/links: HTTP 403 403 Forbidden\); listed in #1's description instead/);
});

test('gitlab events: gate news on the feature, tasks approved labels doing, task-done closes the task, release closes the feature, unknown warns', () => {
  const g = fakeGitlab();
  const err = sink();
  const a = gitlab({ project: '42' }, { exec: g.rest, glab: g.noGlab, vars: REST, stderr: err });
  const keys = { epic: { key: '1' }, R1: { key: '2' }, 'task:T1': { key: '3' } };
  for (let n = 0; n < 3; n += 1) a.createEpic({ title: `i${n}` });
  a.onEvent('reject', { gate: 'plan', reason: 'too vague', keys });
  a.onEvent('approve', { gate: 'tasks', keys });
  a.onEvent('task-done', { task: 'T1', keys });
  a.onEvent('release', { keys });
  a.onEvent('pr', { url: 'https://gitlab.com/g/p/-/merge_requests/9', keys });
  a.onEvent('pr', { keys });
  assert.deepStrictEqual(g.sent().slice(3), [
    'POST projects/42/issues/1/notes {"body":"The plan gate is rejected: too vague"}',
    'POST projects/42/issues/1/notes {"body":"The tasks gate is approved."}',
    'PUT projects/42/issues/1 {"add_labels":"doing"}',
    'PUT projects/42/issues/3 {"add_labels":"doing"}',
    'POST projects/42/issues/3/notes {"body":"Task T1 is merged into the feature branch."}',
    'PUT projects/42/issues/3 {"state_event":"close"}',
    'POST projects/42/issues/1/notes {"body":"Released."}',
    'PUT projects/42/issues/1 {"state_event":"close"}',
    'POST projects/42/issues/1/notes {"body":"Pull request: https://gitlab.com/g/p/-/merge_requests/9"}',
  ]);
  assert.strictEqual(err.text(), '');
  const n = g.calls.length;
  assert.deepStrictEqual(a.onEvent('deploy', { keys }), { key: null, url: null });
  assert.strictEqual(g.calls.length, n, 'an unknown event sends nothing');
  assert.match(err.text(), /event deploy has no meaning for GitLab; ignored/);
  assert.throws(() => a.transition('1', 'Shipped'), /unknown issue state Shipped/);
});

test('gitlab real transport: a redirect is refused and the token never reaches its target', async () => {
  // The server runs in its own process: the adapter's request blocks this one.
  const srv = spawn(process.execPath, ['-e', `const h=require('node:http');const s=h.createServer((q,r)=>{
if(q.url.startsWith('/target')){process.stdout.write('HIT '+(q.headers['private-token']||'')+'\\n');r.end('{}');return;}
r.writeHead(302,{Location:'http://127.0.0.1:'+s.address().port+'/target'});r.end();});
s.listen(0,'127.0.0.1',()=>process.stdout.write('PORT '+s.address().port+'\\n'));`]);
  let out = '';
  srv.stdout.on('data', (d) => { out += d; });
  try {
    const port = await new Promise((ok, no) => {
      const t = setInterval(() => { const m = /PORT (\d+)/.exec(out); if (m) { clearInterval(t); ok(m[1]); } }, 20);
      srv.on('exit', () => { clearInterval(t); no(new Error('server exited')); });
    });
    const a = gitlab({ project: 'g/p' }, { glab: fakeGitlab().noGlab, vars: { GITLAB_TOKEN: TOKEN, GITLAB_HOST: `http://127.0.0.1:${port}` } });
    assert.throws(() => a.comment('1', 'hi'), (e) => /GitLab POST projects\/g%2Fp\/issues\/1\/notes: HTTP 302 redirect refused/.test(e.message) && !e.message.includes('SECRET'));
    await new Promise((ok) => setTimeout(ok, 100));
    assert.doesNotMatch(out, /HIT/, 'the redirect target was never called');
  } finally { srv.kill(); }
});

test('gitlab transport: glab api when glab is logged in, otherwise REST with GITLAB_TOKEN', () => {
  const g = fakeGitlab();
  gitlab({ project: 'g/p' }, { exec: g.rest, glab: g.glab, vars: {} }).createEpic({ title: 'A', body: 'b' });
  assert.deepStrictEqual(g.calls[0].args, ['api', '--method', 'POST', 'projects/g%2Fp/issues', '--header', 'Content-Type: application/json', '--input', '-']);
  assert.strictEqual(g.calls[0].url, undefined, 'no REST request');
  // glab logged out: REST, with GITLAB_HOST.
  const h = fakeGitlab({ authed: false });
  gitlab({ project: 'g/p' }, { exec: h.rest, glab: h.glab, vars: { ...REST, GITLAB_HOST: 'gitlab.acme.test/' } }).comment('1', 'hi');
  assert.strictEqual(h.calls[0].url, 'https://gitlab.acme.test/api/v4/projects/g%2Fp/issues/1/notes');
  // HTTP errors carry GitLab's message but never the token, even if GitLab echoes it.
  const leak = gitlab({ project: 'g/p' }, { glab: g.noGlab, vars: REST, exec: () => ({ status: 401, text: JSON.stringify({ message: `401 bad ${TOKEN}` }) }) });
  assert.throws(() => leak.comment('1', 'x'), (e) => /HTTP 401 401 bad \*\*\*/.test(e.message) && !e.message.includes('SECRET'));
  // Plain http only to this machine.
  for (const host of ['http://gitlab.acme.test', 'ftp://x']) {
    assert.throws(() => gitlab({ project: 'g/p' }, { exec: g.rest, glab: g.noGlab, vars: { ...REST, GITLAB_HOST: host } }).comment('1', 'x'), /GITLAB_HOST must use https/);
  }
});

test('gitlab: no glab and no token is a clear error, nothing sent', () => {
  const g = fakeGitlab();
  assert.throws(() => gitlab({ project: 'g/p' }, { exec: g.rest, glab: g.noGlab, vars: {} }).createEpic({ title: 't' }),
    /GitLab needs glab logged in \(glab auth login\) or GITLAB_TOKEN in the environment/);
  assert.strictEqual(g.calls.length, 0);
});

test('gitlab project path: set, no .., no leading -, nothing odd', () => {
  for (const ok of ['group/project', 'g/sub/my.proj-1', '12345']) assert.strictEqual(checkProject(ok), ok);
  assert.throws(() => checkProject(''), /tracker\.project is not set/);
  for (const bad of ['g/../x', '-X', '--hostname=evil', 'g p', 'g/p?x=1', '/abs']) assert.throws(() => checkProject(bad), /is not a GitLab project path or id/, bad);
  const g = fakeGitlab();
  assert.throws(() => gitlab({ project: '../x' }, { exec: g.rest, glab: g.glab, vars: REST }).comment('1', 'x'), /not a GitLab project path/);
  assert.strictEqual(g.calls.length, 0);
});

test('config set tracker gitlab picks the adapter', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker', 'gitlab').code, 0);
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker.project', 'g/p').code, 0);
    assert.strictEqual(tr.adapter(s.d).name, 'gitlab');
  } finally { s.done(); }
});

test('H4 blocks GitLab tokens by their documented prefixes', () => {
  const tail = 'AbCdEfGhIjKlMnOpQrSt12';
  for (const p of ['glpat', 'gloas', 'gldt', 'glrt', 'glrtr', 'glcbt', 'gljsrt', 'glptt', 'glft', 'glimt', 'glagent', 'glwt', 'glsoat', 'glffct']) {
    assert.ok(guards.decideSecrets({ toolName: 'Write', relMain: 'a.env', content: `TOKEN=${p}-${tail}` }), p);
  }
  assert.ok(guards.decideSecrets({ toolName: 'Write', relMain: 'a.sh', content: `--registration-token ${'GR' + '1348941'}${tail}` }));
  // Placeholders and short strings pass.
  assert.strictEqual(guards.decideSecrets({ toolName: 'Write', relMain: 'README.md', content: 'export GITLAB_TOKEN=<a glpat- token>' }), null);
  assert.strictEqual(guards.decideSecrets({ toolName: 'Write', relMain: 'a.md', content: 'glpat-short' }), null);
});
