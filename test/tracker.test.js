'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const tr = require('../lib/tracker');
const { main } = require('../bin/playbook');

// A fake adapter that records every call. fail: { op: count } makes that op throw count times.
function fake(fail = {}) {
  const calls = [];
  const events = [];
  let n = 0;
  const op = (name, fn) => (...args) => {
    calls.push([name, ...args]);
    if (fail[name] > 0) { fail[name] -= 1; throw new Error(`${name} is down`); }
    return fn(...args);
  };
  return {
    name: 'fake', calls, events,
    createEpic: op('createEpic', () => ({ key: `E-${++n}`, url: `https://t/E-${n}` })),
    createItem: op('createItem', (d) => ({ key: `I-${++n}`, url: `https://t/I-${n}`, kind: d.kind })),
    link: op('link', () => ({ key: null, url: null })),
    transition: op('transition', () => ({ key: null, url: null })),
    comment: op('comment', () => ({ key: null, url: null })),
    find: op('find', () => ({ key: null, url: null })),
    onEvent: op('onEvent', (name, data) => { events.push([name, data.gate || data.task || '', Object.keys(data.keys).length]); return { key: null, url: null }; }),
  };
}

function setup() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-tr-')));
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

const SPEC = '# Spec\n\n## Requirements\n\n- **R1** — the system must import CSV\n- **R2** - the system must report errors\nnot a requirement R3\n';

test('sync is idempotent: one create per feature, requirement and task across repeated syncs', () => {
  const s = setup();
  try {
    assert.strictEqual(s.cli(undefined, 'init', 'x', '--title', 'Import').code, 0);
    s.write('intent.md', 'why');
    s.write('spec.md', SPEC);
    const a = fake();
    let r = s.cli(a, 'tracker', 'sync', '--dry-run');
    assert.match(r.out, /would create\n {2}epic Import\n {2}requirement R1: the system must import CSV\n {2}requirement R2: the system must report errors/);
    assert.strictEqual(a.calls.length, 0, 'a dry run sends nothing');
    r = s.cli(a, 'tracker', 'sync');
    assert.match(r.out, /synced[\s\S]*epic Import: E-1[\s\S]*R2: the system must report errors: I-3/);
    s.cli(a, 'tracker', 'sync');
    s.cli(a, 'tracker', 'sync');
    const creates = a.calls.filter((c) => c[0].startsWith('create'));
    assert.strictEqual(creates.length, 3);
    assert.deepStrictEqual(creates.map((c) => c[1].title), ['Import', 'R1: the system must import CSV', 'R2: the system must report errors']);
    assert.strictEqual(creates[1][1].parent, 'E-1');
    assert.strictEqual(a.calls.filter((c) => c[0] === 'link').length, 2);
    assert.match(s.cli(a, 'tracker', 'sync').out, /up to date/);
  } finally { s.done(); }
});

test('a tracker outage warns, records a pending entry, and the next sync creates only what is missing', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('spec.md', SPEC);
    const a = fake({ createItem: 1 });
    const r = s.cli(a, 'tracker', 'sync');
    assert.strictEqual(r.code, 0);
    assert.match(r.err, /tracker createItem failed \(recorded as pending; the playbook continues\): createItem is down/);
    assert.match(s.cli(a, 'tracker', 'pending').out, /createItem: createItem is down/);
    s.cli(a, 'tracker', 'sync');
    assert.deepStrictEqual(a.calls.filter((c) => c[0].startsWith('create')).map((c) => c[1].title),
      ['Import', 'R1: the system must import CSV', 'R2: the system must report errors', 'R1: the system must import CSV']);
  } finally { s.done(); }
});

test('gate and task transitions fire events in order; a failing tracker never blocks a gate', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    const a = fake({ onEvent: 1 });
    s.write('intent.md', 'why');
    let r = s.cli(a, 'request', 'intent');
    assert.strictEqual(r.code, 0);
    assert.match(r.err, /tracker event:request failed/);
    assert.strictEqual(s.cli(a, 'approve', 'intent').code, 0);
    s.write('spec.md', SPEC);
    s.cli(a, 'request', 'spec');
    s.cli(a, 'reject', 'spec', 'too', 'vague');
    s.cli(a, 'reopen', 'intent');
    assert.deepStrictEqual(a.events.map((e) => e.slice(0, 2)), [['approve', 'intent'], ['request', 'spec'], ['reject', 'spec'], ['reopen', 'intent']]);
    const st = JSON.parse(fs.readFileSync(path.join(s.d, '.playbook', 'state.json'), 'utf8'));
    assert.strictEqual(st.features.x.gates.intent.status, 'pending', 'the transitions all happened');
    // Events carry the mapped keys once the feature is synced.
    s.cli(a, 'tracker', 'sync');
    r = s.cli(a, 'request', 'intent');
    assert.strictEqual(a.events.at(-1)[2], 3);
  } finally { s.done(); }
});

test('tracker none changes nothing, and config only accepts known trackers', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('spec.md', SPEC);
    assert.match(s.cli(undefined, 'tracker', 'sync').out, /would create \(tracker none: nothing is sent\)/);
    assert.strictEqual(fs.existsSync(tr.mapFile(s.d)), false);
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker', 'none').code, 0);
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker', 'trello').code, 1);
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker.repo', 'o/r').code, 0);
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'trackerx', 'o/r').code, 1);
    assert.deepStrictEqual(tr.requirements(s.d, 'x').map((r) => r.id), ['R1', 'R2']);
    // Adapter options reach the adapter factory.
    let seen = null;
    tr.ADAPTERS.probe = (opts) => { seen = opts; return tr.none; };
    try {
      s.cli(undefined, 'config', 'set', 'tracker', 'probe');
      tr.adapter(s.d);
      assert.deepStrictEqual(seen, { repo: 'o/r' });
    } finally { delete tr.ADAPTERS.probe; }
  } finally { s.done(); }
});

test('tasks are synced once each, under the epic', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    const f = { title: 'Import', tasks: { T1: { title: 'Parse CSV' }, T2: { title: 'Report' } } };
    const a = fake();
    tr.sync(s.d, 'x', f, { tracker: a });
    tr.sync(s.d, 'x', f, { tracker: a });
    f.tasks.T3 = { title: 'Docs' };
    tr.sync(s.d, 'x', f, { tracker: a });
    assert.deepStrictEqual(a.calls.filter((c) => c[0] === 'createItem').map((c) => [c[1].kind, c[1].title]),
      [['task', 'T1: Parse CSV'], ['task', 'T2: Report'], ['task', 'T3: Docs']]);
    assert.deepStrictEqual(Object.keys(tr.readMap(s.d).features.x.items), ['epic', 'task:T1', 'task:T2', 'task:T3']);
  } finally { s.done(); }
});

test('review fixes: items wait for their epic; a key that fails to record is recovered, not recreated', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('spec.md', SPEC);
    const a = fake({ createEpic: 1 });
    s.cli(a, 'tracker', 'sync');
    assert.deepStrictEqual(a.calls.map((c) => c[0]), ['createEpic'], 'no item is created without its epic');
    s.cli(a, 'tracker', 'sync');
    assert.deepStrictEqual(a.calls.filter((c) => c[0] === 'createItem').map((c) => c[1].parent), ['E-1', 'E-1']);
    assert.strictEqual(a.calls.filter((c) => c[0] === 'link').length, 2);

    // The map file becomes unwritable right after the remote item exists.
    const s2 = setup();
    try {
      s2.cli(undefined, 'init', 'x', '--title', 'Import');
      s2.write('spec.md', SPEC);
      const b = fake();
      const create = b.createItem;
      b.createItem = (d) => {
        const r = create(d);
        const map = tr.mapFile(s2.d);
        if (fs.statSync(map).isFile()) { fs.rmSync(map); fs.mkdirSync(map); }
        return r;
      };
      const r = s2.cli(b, 'tracker', 'sync');
      assert.match(r.err, /kept for the next sync/);
      fs.rmSync(tr.mapFile(s2.d), { recursive: true });
      fs.writeFileSync(tr.mapFile(s2.d), JSON.stringify({ features: { x: { items: { epic: { key: 'E-1', url: null } } } }, pending: [] }));
      s2.cli(b, 'tracker', 'sync');
      assert.strictEqual(b.calls.filter((c) => c[0] === 'createItem').length, 2, 'recovered keys are not created again');
      assert.deepStrictEqual(Object.keys(tr.readMap(s2.d).features.x.items).sort(), ['R1', 'R2', 'epic']);
    } finally { s2.done(); }
  } finally { s.done(); }
});

test('review fixes: promises fail loudly; credentials never go into config; the relay refuses tracker', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    const a = fake();
    a.createEpic = () => Promise.resolve({ key: 'E-9' });
    assert.match(s.cli(a, 'tracker', 'sync').err, /adapters must be synchronous/);
    for (const k of ['tracker.token', 'tracker.apiKey', 'tracker.api_key', 'tracker.password', 'tracker.clientSecret']) {
      assert.strictEqual(s.cli(undefined, 'config', 'set', k, 'x').code, 1, k);
    }
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker.projectKey', 'HAP').code, 0);
    assert.ok(require('../lib/relay').refusal(['tracker', 'sync']));
    // A corrupt map never fails a saved transition.
    fs.writeFileSync(tr.mapFile(s.d), '{ nope');
    s.write('intent.md', 'why');
    const r = s.cli(fake(), 'request', 'intent');
    assert.strictEqual(r.code, 0, r.err);
  } finally { s.done(); }
});
