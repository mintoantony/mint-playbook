'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const q = require('../lib/queue');
const { github } = require('../lib/tracker/github');

function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-queue-'));
  fs.mkdirSync(path.join(d, 'docs', 'playbook'), { recursive: true });
  fs.writeFileSync(path.join(d, 'docs', 'playbook', 'queue.md'), '# Queue\n\n## Q1: First\nbody one\n\n## Q2: Second\n');
  return d;
}

test('queue.md items are headings with a key and a title', () => {
  assert.deepStrictEqual(q.parse('intro\n## A-1: Do a thing\nline\n\nmore\n## B2: Other\n'), [
    { key: 'A-1', title: 'Do a thing', body: 'line\n\nmore', url: null },
    { key: 'B2', title: 'Other', body: '', url: null },
  ]);
});

test('triage gives a kind and tier, or a question; an unclear answer is a question', () => {
  assert.deepStrictEqual(q.triage('KIND: Bugfix\nTIER: l2'), { kind: 'bugfix', tier: 'L2' });
  assert.deepStrictEqual(q.triage('KIND: feature\nQUESTION: which one?'), { question: 'which one?' });
  assert.ok(q.triage('it is probably a feature').question);
  assert.ok(q.triage('KIND: feature\nTIER: L9').question);
});

test('local queue: a claimed or parked item is not ready, and a second claim loses', () => {
  const d = tmp();
  try {
    const src = q.local(d);
    assert.deepStrictEqual(src.ready().map((i) => i.key), ['Q1', 'Q2']);
    assert.strictEqual(q.take(src, 'a').key, 'Q1');
    assert.strictEqual(src.claim('Q1', 'b'), false);
    assert.strictEqual(q.take(src, 'b').key, 'Q2');
    src.ask('Q2', 'what?');
    assert.deepStrictEqual(src.ready(), []);
    assert.strictEqual(JSON.parse(fs.readFileSync(q.claimFile(d, 'Q2'), 'utf8')).needsHuman, 'what?');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('local queue: runners racing in separate processes never take the same item', async () => {
  const d = tmp();
  try {
    const lib = path.join(__dirname, '..', 'lib', 'queue.js');
    const go = Date.now() + 500;
    const code = `const q=require(${JSON.stringify(lib)});while(Date.now()<${go});const i=q.take(q.local(${JSON.stringify(d)}),process.argv[1]);process.stdout.write(i?i.key:'-')`;
    const one = (id) => new Promise((resolve) => {
      let out = '';
      const c = spawn(process.execPath, ['-e', code, id]);
      c.stdout.on('data', (x) => { out += x; });
      c.on('close', () => resolve(out));
    });
    const got = await Promise.all(['r1', 'r2', 'r3', 'r4'].map(one));
    assert.deepStrictEqual(got.slice().sort(), ['-', '-', 'Q1', 'Q2'], `each item once: ${got}`);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

// A fake gh over one shared issue. staleLabels: the label check before a claim sees no labels,
// as when two runners read the issue at the same moment. login: the runner's gh login; a comment
// is a string posted by it, or { body, login, assoc, bot } from someone else. bot: the runner's
// token is an app's, so its comments show login[bot] with type Bot (the REST API's view).
function fakeGh(shared, staleLabels, login = 'me', bot = false) {
  return (args, input) => {
    const [a, b] = args;
    if (a === 'label') return '';
    if (a === 'api' && b === 'user') return `${login} ${bot ? 'Bot' : 'User'}\n`;
    if (a === 'api' && /\/issues\/7\/comments$/.test(b)) {
      // What gh api --paginate --slurp prints: an array of REST pages, here two comments a page.
      assert.deepStrictEqual(args.slice(2), ['--paginate', '--slurp']);
      const rest = shared.comments.map((c) => (typeof c === 'string' ? { body: c, user: { login: 'me', type: 'User' }, author_association: 'NONE' } : { body: c.body, user: { login: c.login, type: c.bot ? 'Bot' : 'User' }, author_association: c.assoc || 'NONE' }));
      const pages = [];
      for (let i = 0; i < rest.length; i += 2) pages.push(rest.slice(i, i + 2));
      return JSON.stringify(pages.length ? pages : [[]]);
    }
    if (a === 'issue' && b === 'list') return JSON.stringify(shared.labels.includes('in-progress') ? [] : [{ number: 7, title: 'T', body: 'B', url: 'u', labels: shared.labels.map((name) => ({ name })) }]);
    if (a === 'issue' && b === 'view') return JSON.stringify({ state: shared.state || 'OPEN', labels: (staleLabels ? [] : shared.labels).map((name) => ({ name })) });
    if (a === 'issue' && b === 'close') { shared.state = 'CLOSED'; return ''; }
    if (a === 'issue' && b === 'comment') { shared.comments.push(login === 'me' ? input : { body: input, login: bot ? `${login}[bot]` : login, bot }); return ''; }
    if (a === 'issue' && b === 'edit') {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--add-label' && !shared.labels.includes(args[i + 1])) shared.labels.push(args[i + 1]);
        if (args[i] === '--remove-label') shared.labels = shared.labels.filter((l) => l !== args[i + 1]);
      }
      return '';
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
}

test('github queue: two runners racing for one issue, only the first claim wins', () => {
  const shared = { labels: ['agent-ready'], comments: [] };
  const A = github({}, { exec: fakeGh(shared, true) }).queue;
  const B = github({}, { exec: fakeGh(shared, true) }).queue;
  assert.deepStrictEqual(A.ready().map((i) => i.key), ['7']);
  // Both passed the label check; both post a claim. The re-read shows A's claim first.
  assert.strictEqual(A.claim('7', 'runA'), true);
  assert.strictEqual(B.claim('7', 'runB'), false);
  assert.ok(shared.labels.includes('in-progress'));
  assert.deepStrictEqual(A.ready(), [], 'a claimed issue is not ready');
});

test('github queue: a claimed issue is refused before any comment; ask releases it for a person', () => {
  const shared = { labels: ['agent-ready'], comments: [] };
  const A = github({}, { exec: fakeGh(shared, false) }).queue;
  assert.strictEqual(A.claim('7', 'runA'), true);
  assert.strictEqual(A.claim('7', 'runB'), false);
  assert.strictEqual(shared.comments.length, 1, 'the loser saw the label and posted nothing');
  A.ask('7', 'Which page?');
  assert.deepStrictEqual(shared.labels.sort(), ['agent-ready', 'needs-human']);
  assert.match(shared.comments[1], /Which page\?[\s\S]*playbook-release/);
  // A person answers and removes needs-human: a new claim after the release wins.
  shared.labels = ['agent-ready'];
  assert.strictEqual(A.claim('7', 'runC'), true);
});

test('github queue with tracker.assign false: claim and ask leave the assignee alone (GitHub Actions)', () => {
  const shared = { labels: ['agent-ready'], comments: [] };
  const edits = [];
  const base = fakeGh(shared, false);
  const A = github({ assign: 'false' }, { exec: (args, input) => { if (args[1] === 'edit') edits.push(args.join(' ')); return base(args, input); } }).queue;
  assert.strictEqual(A.claim('7', 'runA'), true);
  A.ask('7', 'Which page?');
  assert.strictEqual(edits.length, 2);
  for (const e of edits) assert.doesNotMatch(e, /assignee/);
});

test('queue.md keys that fold alike are refused; headless agents cannot reach the queue', () => {
  assert.throws(() => q.parse('## Q1: a\n## q1: b\n'), /two items with key q1/);
  assert.throws(() => q.parse('## Q_1: a\n## Q-1: b\n'), /two items/);
  assert.ok(require('../lib/relay').refusal(['queue']));
  assert.ok(require('../lib/preflight').ALWAYS_DENY.includes('docs/playbook/queue.md'));
  assert.match(require('../lib/guards').decideAlwaysDeny({ relMain: 'docs/playbook/queue.md', relWt: null }), /work queue/);
});

test('github queue: a claim whose label edit fails withdraws its marker', () => {
  const shared = { labels: ['agent-ready'], comments: [] };
  const base = fakeGh(shared, false);
  const A = github({}, { exec: (args, input) => { if (args[1] === 'edit') throw new Error('gh: network'); return base(args, input); } }).queue;
  assert.throws(() => A.claim('7', 'runA'), /network/);
  assert.match(shared.comments[1], /playbook-release/);
  const B = github({}, { exec: fakeGh(shared, false) }).queue;
  assert.strictEqual(B.claim('7', 'runB'), true, 'the withdrawn claim does not hold the item');
});

test('github queue: markers from a stranger are ignored; a collaborator\'s plain release frees the item', () => {
  const stranger = (body) => ({ body, login: 'mallory', assoc: 'NONE' });
  // A forged claim before ours does not hold the item.
  let shared = { labels: ['agent-ready'], comments: [stranger('<!-- playbook-claim:evil -->')] };
  assert.strictEqual(github({}, { exec: fakeGh(shared, true) }).queue.claim('7', 'runA'), true);
  // A forged release after A's claim does not let B win too.
  shared = { labels: ['agent-ready'], comments: [] };
  assert.strictEqual(github({}, { exec: fakeGh(shared, true) }).queue.claim('7', 'runA'), true);
  shared.comments.push(stranger('<!-- playbook-release -->'));
  assert.strictEqual(github({}, { exec: fakeGh(shared, true) }).queue.claim('7', 'runB'), false);
  // A person with write access releases it: the next claim wins.
  shared.comments.push({ body: 'Free it.\n<!-- playbook-release -->', login: 'alice', assoc: 'COLLABORATOR' });
  assert.strictEqual(github({}, { exec: fakeGh(shared, true) }).queue.claim('7', 'runC'), true);
});

test('github queue: another runner\'s claim counts when its login is trusted; the own login matches with or without [bot]', () => {
  // A claim posted by the Actions bot holds against a local runner.
  let shared = { labels: ['agent-ready'], comments: [{ body: '<!-- playbook-claim:ci -->', login: 'github-actions[bot]', bot: true, assoc: 'NONE' }] };
  assert.strictEqual(github({}, { exec: fakeGh(shared, true) }).queue.claim('7', 'runA'), false);
  // ...and so does one from a collaborator's runner.
  shared = { labels: ['agent-ready'], comments: [{ body: '<!-- playbook-claim:bob -->', login: 'bob', assoc: 'COLLABORATOR' }] };
  assert.strictEqual(github({}, { exec: fakeGh(shared, true) }).queue.claim('7', 'runA'), false);
  // An app token: /user is refused, the GraphQL viewer gives playbook-app (Bot), its comments show playbook-app[bot].
  shared = { labels: ['agent-ready'], comments: [] };
  const base = fakeGh(shared, true, 'playbook-app', true);
  const app = (args, input) => {
    if (args[0] === 'api' && args[1] === 'user') throw new Error('gh api: HTTP 403 Resource not accessible by integration');
    if (args[0] === 'api' && args[1] === 'graphql') return 'playbook-app Bot\n';
    return base(args, input);
  };
  assert.strictEqual(github({}, { exec: app }).queue.claim('7', 'runA'), true);
});

test('github queue: a person whose login equals the app\'s slug is not the runner (#73)', () => {
  const app = (shared) => {
    const base = fakeGh(shared, true, 'my-app', true);
    return (args, input) => {
      if (args[0] === 'api' && args[1] === 'user') throw new Error('gh api: HTTP 403');
      if (args[0] === 'api' && args[1] === 'graphql') return 'my-app[bot]\n';
      return base(args, input);
    };
  };
  // A human my-app posts a claim before the bot my-app[bot]: it does not hold the item.
  let shared = { labels: ['agent-ready'], comments: [{ body: '<!-- playbook-claim:evil -->', login: 'my-app', bot: false, assoc: 'NONE' }] };
  assert.strictEqual(github({}, { exec: app(shared) }).queue.claim('7', 'runA'), true);
  // ...nor does the human's release free the bot's claim for another runner.
  shared.comments.push({ body: '<!-- playbook-release -->', login: 'my-app', bot: false, assoc: 'NONE' });
  assert.strictEqual(github({}, { exec: app(shared) }).queue.claim('7', 'runB'), false);
  // The other way round: a person signed in as my-app does not count a bot my-app[bot]'s claim as its own.
  shared = { labels: ['agent-ready'], comments: [{ body: '<!-- playbook-claim:evil -->', login: 'my-app[bot]', bot: true, assoc: 'NONE' }] };
  assert.strictEqual(github({}, { exec: fakeGh(shared, true, 'my-app') }).queue.claim('7', 'runA'), true);
});

test('github comments: the REST pages of gh api --paginate --slurp, parsed in Node (#76)', () => {
  const { parseComments } = require('../lib/tracker/github');
  // Two pages as gh prints them; a body may hold "][", and a deleted account has no user.
  const out = JSON.stringify([
    [{ id: 1, body: 'a ][ b\n<!-- playbook-claim:runA -->', user: { login: 'me', type: 'User' }, author_association: 'OWNER' }],
    [{ id: 2, body: 'x', user: { login: 'app[bot]', type: 'Bot' }, author_association: 'NONE' }, { id: 3, body: 'y', user: null, author_association: 'NONE' }],
  ]);
  assert.deepStrictEqual(parseComments(out), [
    { body: 'a ][ b\n<!-- playbook-claim:runA -->', login: 'me', bot: false, assoc: 'OWNER' },
    { body: 'x', login: 'app[bot]', bot: true, assoc: 'NONE' },
    { body: 'y', login: null, bot: false, assoc: 'NONE' },
  ]);
  assert.deepStrictEqual(parseComments('[[]]'), []);
  assert.throws(() => parseComments('{"message":"Not Found"}'), /no list of comment pages/);
});

test('github queue: a loser withdraws its own marker only; the winner keeps the label (#76)', () => {
  const shared = { labels: ['agent-ready'], comments: [] };
  assert.strictEqual(github({}, { exec: fakeGh(shared, true) }).queue.claim('7', 'runA'), true);
  assert.strictEqual(github({}, { exec: fakeGh(shared, true) }).queue.claim('7', 'runB'), false);
  assert.match(shared.comments[2], /<!-- playbook-release:runB -->/);
  assert.ok(shared.labels.includes('in-progress'), 'the label is the winner\'s');
  // A third runner still sees A as the holder.
  assert.strictEqual(github({}, { exec: fakeGh(shared, true) }).queue.claim('7', 'runC'), false);
});

test('github queue: a bot that gh reports as a User loses, and withdraws its marker and label (#76)', () => {
  const shared = { labels: ['agent-ready'], comments: [] };
  // /user says "playbook-app User", but its comments show playbook-app[bot] of type Bot: its own marker does not count.
  const base = fakeGh(shared, false, 'playbook-app', true);
  const odd = (args, input) => (args[0] === 'api' && args[1] === 'user' ? 'playbook-app User\n' : base(args, input));
  assert.strictEqual(github({}, { exec: odd }).queue.claim('7', 'runA'), false);
  assert.match(shared.comments[1].body, /<!-- playbook-release:runA -->/);
  assert.deepStrictEqual(shared.labels, ['agent-ready'], 'not left stuck in progress');
  assert.strictEqual(github({}, { exec: odd }).queue.held('7'), false);
});

test('github queue held: the in-progress label or a standing claim (#76)', () => {
  const shared = { labels: ['agent-ready'], comments: [] };
  const A = github({}, { exec: fakeGh(shared, false) }).queue;
  assert.strictEqual(A.held('7'), false);
  assert.strictEqual(A.claim('7', 'runA'), true);
  assert.strictEqual(A.held('7'), true);
  A.finish('7');
  assert.strictEqual(A.held('7'), false);
  shared.state = 'OPEN'; // a person reopens it
  assert.deepStrictEqual([A.finished('7'), A.held('7')], [false, false]);
});

test('github queue finished: true only once the claim is released and the issue closed', () => {
  const shared = { labels: ['agent-ready', 'in-progress'], comments: [] };
  const A = github({}, { exec: fakeGh(shared, false) }).queue;
  assert.strictEqual(A.finished('7'), false);
  shared.state = 'CLOSED';
  assert.strictEqual(A.finished('7'), false, 'closed but still labelled in-progress');
  shared.labels = ['agent-ready'];
  assert.strictEqual(A.finished('7'), true);
});

test('github queue: a runner that cannot read its own login posts no claim', () => {
  const shared = { labels: ['agent-ready'], comments: [] };
  const base = fakeGh(shared, false);
  const blind = (args, input) => { if (args[0] === 'api') throw new Error('gh api: HTTP 403'); return base(args, input); };
  assert.throws(() => github({}, { exec: blind }).queue.claim('7', 'runA'), /HTTP 403/);
  assert.deepStrictEqual([shared.comments, shared.labels], [[], ['agent-ready']]);
});

test('github queue finish: releases the claim and closes the issue; again, it changes nothing', () => {
  const shared = { labels: ['agent-ready'], comments: [] };
  const calls = [];
  const base = fakeGh(shared, false);
  const A = github({}, { exec: (args, input) => { calls.push(args.slice(0, 2).join(' ')); return base(args, input); } }).queue;
  assert.strictEqual(A.claim('7', 'runA'), true);
  A.finish('7');
  assert.deepStrictEqual([shared.labels, shared.state], [['agent-ready'], 'CLOSED']);
  assert.match(shared.comments[1], /<!-- playbook-release -->/);
  const n = calls.length;
  A.finish('7');
  assert.deepStrictEqual(calls.slice(n), ['issue view'], 'already released and closed: only a read');
});

test('preset kind, tier and human: lines under a queue.md heading, or markers in an issue body', () => {
  const [a, b, c] = q.parse('## M1: Bump x\nkind: maintenance\ntier: l1\n\nbody\ntier: L3\n## M2: Spike\nhuman: true\nkind: maintenance\n## M3: Typo\nhuman: maybe\n');
  assert.deepStrictEqual(a, { key: 'M1', title: 'Bump x', body: 'body\ntier: L3', url: null, kind: 'maintenance', tier: 'L1' });
  assert.deepStrictEqual([b.human, b.kind, b.body], [true, 'maintenance', '']);
  assert.strictEqual(c.bad, 'human: maybe', 'a value not understood is kept, so the item parks');
  assert.deepStrictEqual(q.marker('no marker'), {});
  assert.deepStrictEqual(q.marker(q.markerText({ kind: 'maintenance', tier: 'L1' })), { kind: 'maintenance', tier: 'L1' });
  assert.deepStrictEqual([q.maxTier('L1', 'L2'), q.maxTier('L3', 'L0'), q.maxTier('L1', undefined)], ['L2', 'L3', 'L1']);
});

test('presets fail closed: human sticks, the highest tier wins, conflicts and junk park', () => {
  const M = (s) => `<!-- playbook-item ${s} -->`;
  // A marker appended without human does not clear an earlier human, nor lower its tier.
  assert.deepStrictEqual(q.marker(`${M('kind:maintenance tier:L2 human')}\nedit\n${M('kind:maintenance tier:L0')}`), { kind: 'maintenance', tier: 'L2', human: true });
  assert.deepStrictEqual(q.marker(`${M('kind:maintenance tier:L1')}${M('kind:maintenance tier:L1')}`), { kind: 'maintenance', tier: 'L1' }, 'a duplicate is harmless');
  assert.match(q.marker(`${M('kind:maintenance')}${M('kind:bugfix')}`).bad, /two kinds/);
  assert.match(q.marker(`${M('kind:maintenance tier:L0')}\n<!-- playbook-item kind:maintenance human`).bad, /does not close/);
  assert.match(q.marker('<!-- playbook-item kind:maintenance <!-- playbook-item tier:L0 -->').bad, /does not close/);
  assert.match(q.marker(M('kind:maintenance human:false tier:L9')).bad, /tier: L9/);
  assert.deepStrictEqual(q.marker(`${M('human')}${M('kind:maintenance human:false')}`), { human: true, kind: 'maintenance' }, 'human:false never clears');
  // The same rules for queue.md lines.
  const [i] = q.parse('## Q1: t\nhuman: true\ntier: L2\nhuman: false\ntier: L0\nkind: bugfix\nkind: feature\n');
  assert.deepStrictEqual([i.human, i.tier, /two kinds/.test(i.bad)], [true, 'L2', true]);
  assert.match(q.parse('## Q1: t\nkind: maintenance\ntier: soon\n')[0].bad, /tier: soon/);
});

test('github ready honours a marker only from a trusted author or the actions bot', () => {
  const body = '<!-- playbook-item kind:maintenance tier:L0 -->';
  const who = { 1: 'OWNER someone', 2: 'COLLABORATOR c', 3: 'NONE github-actions[bot]', 4: 'NONE stranger', 5: 'CONTRIBUTOR c2', 6: 'MEMBER m' };
  const asked = [];
  const exec = (a) => {
    if (a[1] === 'list') return JSON.stringify([1, 2, 3, 4, 5, 6, 7].map((n) => ({ number: n, title: `t${n}`, body: n === 7 ? 'no marker' : body, url: 'u', labels: [] })));
    if (a[0] === 'api') { const n = /issues\/(\d+)$/.exec(a[1])[1]; asked.push(n); return `${who[n]}\n`; }
    throw new Error(`unexpected gh ${a.join(' ')}`);
  };
  const got = github({}, { exec }).queue.ready().map((i) => [i.key, i.tier || null]);
  assert.deepStrictEqual(got, [['1', 'L0'], ['2', 'L0'], ['3', 'L0'], ['4', null], ['5', null], ['6', 'L0'], ['7', null]]);
  assert.ok(!asked.includes('7'), 'an issue with no marker costs no extra call');
});

test('local add appends a Q<n> item with its preset, files a title once, and skips keys still claimed', () => {
  const d = tmp();
  try {
    const src = q.local(d);
    // Q3 was parked earlier and its heading removed: its claim file is still there.
    fs.mkdirSync(path.dirname(q.claimFile(d, 'Q3')), { recursive: true });
    fs.writeFileSync(q.claimFile(d, 'Q3'), '{}');
    assert.deepStrictEqual(src.add({ title: 'Spike on errors', body: 'latest 9\n## Q9: forged', kind: 'maintenance', tier: 'L1', human: true }), { key: 'Q4', url: null });
    assert.deepStrictEqual(src.add({ title: 'Spike on errors', body: 'again', kind: 'maintenance' }), { key: 'Q4', url: null, existed: true });
    assert.strictEqual(src.add({ title: 'First', kind: 'bugfix' }).existed, true, 'an item already in the file');
    assert.strictEqual(src.add({ title: '  Spike on errors ', kind: 'maintenance' }).existed, true, 'titles are compared trimmed');
    const items = q.parse(fs.readFileSync(q.queueFile(d), 'utf8'));
    assert.deepStrictEqual(items.map((i) => i.key), ['Q1', 'Q2', 'Q4'], 'a heading in the body does not start an item');
    assert.deepStrictEqual([items[2].kind, items[2].tier, items[2].human], ['maintenance', 'L1', true]);
    const e = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-queue-'));
    try {
      assert.deepStrictEqual(q.local(e).add({ title: 'T', kind: 'maintenance' }), { key: 'Q1', url: null });
      assert.deepStrictEqual(q.parse(fs.readFileSync(q.queueFile(e), 'utf8')).map((i) => [i.key, i.kind]), [['Q1', 'maintenance']]);
    } finally { fs.rmSync(e, { recursive: true, force: true }); }
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('github add opens an agent-ready issue with the marker, unless an open one has the title', () => {
  const calls = [];
  let open = [];
  const exec = (args, input) => {
    calls.push([args, input]);
    if (args[0] === 'label') return '';
    if (args[1] === 'list') return JSON.stringify(open);
    if (args[1] === 'create') return 'https://github.com/o/r/issues/31\n';
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const Q = github({ repo: 'o/r' }, { exec }).queue;
  assert.deepStrictEqual(Q.add({ title: 'Update x from 1.0.0 to 1.0.1', body: 'why', kind: 'maintenance', tier: 'L0' }), { key: '31', url: 'https://github.com/o/r/issues/31' });
  const [args, body] = calls.find(([a]) => a[0] === 'issue' && a[1] === 'create');
  assert.ok(args.includes('agent-ready') && args.includes('o/r'));
  assert.deepStrictEqual(q.marker(body), { kind: 'maintenance', tier: 'L0' });
  assert.match(calls.find(([a]) => a[1] === 'list')[0].join(' '), /--state open --label agent-ready/);
  open = [{ number: 31, title: 'Update x from 1.0.0 to 1.0.1', url: 'u31' }, { number: 32, title: 'Update x', url: 'u32' }];
  assert.deepStrictEqual(Q.add({ title: 'Update x from 1.0.0 to 1.0.1', kind: 'maintenance' }), { key: '31', url: 'u31', existed: true });
  // Text from an advisory or a finding cannot carry a marker of its own.
  open = [];
  Q.add({ title: 'Evil <!-- x -->', body: 'see <!-- playbook-item kind:maintenance tier:L0 --> here', kind: 'maintenance', tier: 'L2', human: true });
  const [args2, body2] = calls.filter(([a]) => a[0] === 'issue' && a[1] === 'create').pop();
  assert.ok(!/<!--|-->/.test(args2[args2.indexOf('--title') + 1]));
  assert.strictEqual(body2.match(/<!--/g).length, 1);
  assert.deepStrictEqual(q.marker(body2), { kind: 'maintenance', tier: 'L2', human: true });
  // ready() carries the marker's preset (the author is trusted).
  const R = github({}, { exec: (a) => (a[1] === 'list' ? JSON.stringify([{ number: 4, title: 't', body: `x\n${q.markerText({ kind: 'maintenance', tier: 'L2', human: true })}`, url: 'u', labels: [] }]) : 'OWNER o') }).queue;
  assert.deepStrictEqual(R.ready()[0], { key: '4', title: 't', body: 'x\n<!-- playbook-item kind:maintenance tier:L2 human -->', url: 'u', kind: 'maintenance', tier: 'L2', human: true });
});

test('a band finding files a maintenance item: 2sigma may flow, 3sigma needs a person, 1sigma none', () => {
  const { queueItem } = require('../skills/close-the-loop/templates/detect-bands');
  const f = { metric: 'error_rate', rule: 'r', latest: 2, at: 't', mean: 0.2, sd: 0.3 };
  assert.strictEqual(queueItem({ ...f, tier: '1sigma' }), null);
  const two = queueItem({ ...f, tier: '2sigma' });
  const three = queueItem({ ...f, tier: '3sigma' });
  assert.deepStrictEqual(q.marker(two.marker), { kind: 'maintenance', tier: 'L1' });
  assert.deepStrictEqual(q.marker(three.marker), { kind: 'maintenance', tier: 'L1', human: true });
  assert.notStrictEqual(two.title, three.title, 'an escalation is a new item, not a duplicate');
  // The workflow files them as agent-ready issues and guards duplicates by title.
  const wf = fs.readFileSync(path.join(__dirname, '..', 'skills', 'close-the-loop', 'templates', 'workflows', 'bands.yml'), 'utf8');
  assert.match(wf, /issues: write/);
  assert.match(wf, /'--label', 'agent-ready'[\s\S]*i\.marker/);
  assert.match(wf, /already queued/);
});

test('deps: patch, minor and major map to L0, L1 and L2; high and critical audit findings to L2 and L3', () => {
  const { items, bumpTier } = require('../lib/cli/deps');
  assert.deepStrictEqual([bumpTier('1.2.3', '1.2.4'), bumpTier('1.2.3', '1.3.0'), bumpTier('1.2.3', '2.0.0'), bumpTier('0.2.1', '0.2.2'), bumpTier('0.2.1', '0.3.0'), bumpTier('git', '1.0.0'), bumpTier('1.2.3', '1.2.4-beta.1'), bumpTier('1.2.4', '1.2.3'), bumpTier('1.2.3', '1.2.3')], ['L0', 'L1', 'L2', 'L1', 'L2', 'L2', 'L2', 'L2', 'L2']);
  const got = items(
    { a: { current: '1.0.0', wanted: '1.0.1', latest: '1.0.1' }, b: [{ current: '2.1.0', wanted: '2.1.0', latest: '3.0.0' }], c: { wanted: '1.0.0', latest: '1.0.0' } },
    { vulnerabilities: { d: { severity: 'critical', via: [{ title: 'RCE' }], range: '<2', fixAvailable: true }, e: { severity: 'high', via: ['d'] }, f: { severity: 'moderate' } } },
  );
  assert.deepStrictEqual(got.map((i) => [i.title, i.tier, i.kind]), [
    ['Update a from 1.0.0 to 1.0.1', 'L0', 'maintenance'],
    ['Update b from 2.1.0 to 3.0.0', 'L2', 'maintenance'],
    ['Fix the critical npm audit finding in d', 'L3', 'maintenance'],
    ['Fix the high npm audit finding in e', 'L2', 'maintenance'],
  ]);
  assert.match(got[2].body, /- RCE/);
});

test('a tracker without a queue says so', () => {
  assert.throws(() => q.source('/x', { name: 'jira' }), /jira tracker has no work queue/);
});
