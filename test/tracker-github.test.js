'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const tr = require('../lib/tracker');
const { github } = require('../lib/tracker/github');
const { main } = require('../bin/playbook');

// A stub gh: records [args, stdin] and answers like gh does.
function stubGh({ fail, issues = [], subs = [] } = {}) {
  const calls = [];
  let n = 100;
  const exec = (args, input) => {
    calls.push([args.join(' '), input]);
    if (fail && fail(args)) throw new Error(`gh ${args[0]} ${args[1]}: HTTP 503`);
    if (args[0] === 'issue' && args[1] === 'create') return `https://github.com/o/r/issues/${++n}\n`;
    if (args[0] === 'api' && args[1].endsWith('/sub_issues') && args.includes('--jq')) return subs.join('\n');
    if (args[0] === 'api' && args.includes('--jq')) return `9${args[1].split('/').pop()}\n`;
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify(issues);
    return '';
  };
  return { calls, exec, cmds: () => calls.map((c) => c[0]) };
}

function setup() {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-gh-')));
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

test('github sync: a parent issue, one issue per requirement and task, labelled and linked as sub-issues', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('intent.md', 'Why we import.');
    s.write('spec.md', '- **R1** — the system must import CSV\n');
    const gh = stubGh();
    const a = github({ repo: 'o/r' }, { exec: gh.exec });
    const r = s.cli(a, 'tracker', 'sync');
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /epic Import: 101\n {2}requirement R1: the system must import CSV: 102/);
    const cmds = gh.cmds();
    assert.deepStrictEqual(cmds.filter((c) => c.startsWith('label')), [
      'label create playbook --color 5319e7 --repo o/r',
      'label create req --color 0e8a16 --repo o/r',
      'label create task --color 1d76db --repo o/r',
    ], 'labels are made once per run');
    assert.ok(cmds.includes('issue create --repo o/r --title Import --body-file - --label playbook'));
    assert.ok(cmds.includes('issue create --repo o/r --title R1: the system must import CSV --body-file - --label playbook --label req'));
    assert.strictEqual(gh.calls.find((c) => c[0].includes('--label req'))[1], 'the system must import CSV\n\nPart of #101');
    assert.strictEqual(gh.calls.find((c) => c[0].includes('--title Import'))[1], 'Why we import.');
    assert.ok(cmds.includes('api repos/o/r/issues/102 --jq .id'));
    assert.ok(cmds.includes('api -X POST repos/o/r/issues/101/sub_issues -F sub_issue_id=9102'));
    // A second sync sends nothing.
    const before = gh.calls.length;
    s.cli(a, 'tracker', 'sync');
    assert.strictEqual(gh.calls.length, before);
  } finally { s.done(); }
});

test('github events: gate news on the parent issue; a finished task comments on and closes its issue', () => {
  const gh = stubGh({ issues: [{ number: 7, url: 'https://github.com/o/r/issues/7', title: 'Import' }, { number: 8, url: 'u8', title: 'Import CSV' }] });
  const a = github({}, { exec: gh.exec });
  const keys = { epic: { key: '101' }, 'task:T1': { key: '105' } };
  a.onEvent('approve', { slug: 'x', gate: 'spec', keys });
  a.onEvent('reject', { slug: 'x', gate: 'plan', reason: 'too vague', keys });
  a.onEvent('task-done', { slug: 'x', task: 'T1', keys });
  a.onEvent('task-done', { slug: 'x', task: 'T9', keys });
  a.onEvent('release', { slug: 'x', keys: {} });
  assert.deepStrictEqual(gh.calls, [
    ['issue comment 101 --body-file -', 'The spec gate is approved.'],
    ['issue comment 101 --body-file -', 'The plan gate is rejected: too vague'],
    ['issue comment 105 --body-file -', 'Task T1 is merged into the feature branch.'],
    ['issue close 105', undefined],
  ], 'without --repo gh uses the checkout; unmapped tasks and features are skipped');
  assert.deepStrictEqual(a.find({ title: 'Import' }), { key: '7', url: 'https://github.com/o/r/issues/7' });
  assert.deepStrictEqual(a.find({ title: 'Nope' }), { key: null, url: null });
  assert.throws(() => a.transition('5', 'sideways'), /unknown issue state/);
});

test('github outage or missing gh: the gate moves, the failure is pending, and the next sync fills the gap', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    s.write('intent.md', 'why');
    s.write('spec.md', '- **R1** — import\n- **R2** — report\n');
    let down = true;
    const gh = stubGh({ fail: (args) => down && args[0] === 'issue' && args[1] === 'comment' });
    const a = github({}, { exec: gh.exec });
    s.cli(a, 'tracker', 'sync');
    const r = s.cli(a, 'request', 'intent');
    assert.strictEqual(r.code, 0);
    assert.match(r.err, /tracker event:request failed .*HTTP 503/);
    assert.match(s.cli(a, 'tracker', 'pending').out, /event:request/);
    down = false;
    assert.strictEqual(s.cli(a, 'approve', 'intent').code, 0);
    assert.ok(gh.cmds().includes('issue comment 101 --body-file -'));

    // No gh at all: a clear message, and the playbook still runs.
    const saved = { PATH: process.env.PATH, Path: process.env.Path };
    // Only git's own folder: git still works, gh is gone.
    process.env.PATH = process.env.Path = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
    try {
      const real = github({}, { root: s.d });
      assert.throws(() => real.createEpic({ title: 't', body: 'b' }), /gh is not installed; install the GitHub CLI and run gh auth login/);
      fs.rmSync(tr.mapFile(s.d));
      const r2 = s.cli(real, 'tracker', 'sync');
      assert.strictEqual(r2.code, 0);
      assert.match(r2.err, /gh is not installed/);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  } finally { s.done(); }
});

test('config set tracker github picks the adapter with tracker.repo', () => {
  const s = setup();
  try {
    s.cli(undefined, 'init', 'x', '--title', 'Import');
    assert.strictEqual(s.cli(undefined, 'config', 'set', 'tracker', 'github').code, 0);
    s.cli(undefined, 'config', 'set', 'tracker.repo', 'o/r');
    const a = tr.adapter(s.d);
    assert.strictEqual(a.name, 'github');
  } finally { s.done(); }
});

test('github: long titles are cut to 256 characters; existing labels are kept', () => {
  const gh = stubGh({ fail: (args) => args[0] === 'label' });
  const exec = (args, input) => {
    if (args[0] === 'label') throw new Error('gh label create: label with name "playbook" already exists; use `--force` to update its color and description');
    return gh.exec(args, input);
  };
  const a = github({}, { exec });
  const long = 'R1: ' + 'x'.repeat(300);
  a.createItem({ kind: 'requirement', title: long, body: 'full text' });
  const args = gh.calls.find((c) => c[0].startsWith('issue create'))[0];
  const title = args.slice(args.indexOf('--title ') + 8, args.indexOf(' --body-file'));
  assert.strictEqual(title.length, 256);
  assert.ok(title.endsWith('…'));
  // Any other label failure still fails the create.
  const b = github({}, { exec: (args) => { if (args[0] === 'issue' && args[1] === 'list') return '[]'; throw new Error('gh label create: HTTP 401'); } });
  assert.throws(() => b.createEpic({ title: 't' }), /401/);
});

test('github: no duplicate after a lost answer; a failed link is retried; search text is quoted', () => {
  // The issue exists already (created by a call whose answer was lost): it is found, not created again.
  const body = 'import\n\nPart of #101';
  const gh = stubGh({ issues: [{ number: 5, url: 'u5', title: 'R1: import', body: 'x\n\nPart of #99' }, { number: 6, url: 'u6', title: 'R1: import', body }] });
  const a = github({}, { exec: gh.exec });
  assert.deepStrictEqual(a.createItem({ kind: 'requirement', title: 'R1: import', body: 'import', parent: '101' }), { key: '6', url: 'u6' }, 'the issue of this parent, not of another');
  assert.ok(!gh.cmds().some((c) => c.startsWith('issue create')));
  assert.ok(gh.cmds().includes('api -X POST repos/{owner}/{repo}/issues/101/sub_issues -F sub_issue_id=96'), 'and it is linked');

  // The link fails: createItem fails, so the key is not recorded and the next sync retries.
  const down = stubGh({ fail: (args) => args.includes('POST') });
  assert.throws(() => github({}, { exec: down.exec }).createItem({ kind: 'task', title: 'T1: a', parent: '101' }), /503/);
  // The link answer was lost but the link exists: that is success.
  const linked = stubGh({ fail: (args) => args.includes('POST'), subs: ['9101', '9102'] });
  assert.deepStrictEqual(github({}, { exec: linked.exec }).createItem({ kind: 'task', title: 'T1: a', parent: '101' }), { key: '101', url: 'https://github.com/o/r/issues/101' });

  // Quotes and qualifiers in a title are searched as text.
  const q = stubGh();
  github({}, { exec: q.exec }).find({ title: 'Say "hi" label:bug' });
  assert.ok(q.cmds().some((c) => c.includes('--search "Say  hi  label:bug" in:title')), q.cmds().join('\n'));

  // A long title keeps the query under GitHub's 256-character limit.
  const l = stubGh();
  github({}, { exec: l.exec }).createItem({ kind: 'task', title: 'T1: ' + 'y'.repeat(300), parent: '101' });
  const search = l.calls.find((c) => c[0].startsWith('issue list'))[0];
  assert.ok(search.slice(search.indexOf('--search ') + 9, search.indexOf(' --json')).length < 256);
});

test('github: an epic is never adopted by title, so features with the same title stay apart', () => {
  const gh = stubGh({ issues: [{ number: 7, url: 'u7', title: 'Import', body: 'an old feature' }] });
  assert.deepStrictEqual(github({}, { exec: gh.exec }).createEpic({ title: 'Import', body: 'new' }), { key: '101', url: 'https://github.com/o/r/issues/101' });
  assert.ok(!gh.cmds().some((c) => c.startsWith('issue list')));
});
