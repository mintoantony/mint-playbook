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
// as when two runners read the issue at the same moment.
function fakeGh(shared, staleLabels) {
  return (args, input) => {
    const [a, b] = args;
    if (a === 'label') return '';
    if (a === 'issue' && b === 'list') return JSON.stringify(shared.labels.includes('in-progress') ? [] : [{ number: 7, title: 'T', body: 'B', url: 'u', labels: shared.labels.map((name) => ({ name })) }]);
    if (a === 'issue' && b === 'view') {
      const fields = args[args.indexOf('--json') + 1];
      if (fields === 'comments') return JSON.stringify({ comments: shared.comments.map((body) => ({ body })) });
      return JSON.stringify({ state: 'OPEN', labels: (staleLabels ? [] : shared.labels).map((name) => ({ name })) });
    }
    if (a === 'issue' && b === 'comment') { shared.comments.push(input); return ''; }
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

test('queue.md keys that fold alike are refused; headless agents cannot reach the queue', () => {
  assert.throws(() => q.parse('## Q1: a\n## q1: b\n'), /two items with key q1/);
  assert.throws(() => q.parse('## Q_1: a\n## Q-1: b\n'), /two items/);
  assert.ok(require('../lib/relay').refusal(['queue']));
  assert.ok(require('../lib/preflight').ALWAYS_DENY.includes('docs/playbook/queue.md'));
  assert.match(require('../lib/guards').decideAlwaysDeny({ relMain: 'docs/playbook/Queue.md', relWt: null }), /work queue/);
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

test('a tracker without a queue says so', () => {
  assert.throws(() => q.source('/x', { name: 'jira' }), /jira tracker has no work queue/);
});
