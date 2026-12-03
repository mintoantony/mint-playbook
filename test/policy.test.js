'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const pol = require('../lib/policy');
const guards = require('../lib/guards');
const { main } = require('../bin/playbook');

const SAMPLE = `
# L0: everything up to review by policy; release and intent stay human
- tier: L0
  policy: [spec, plan, tasks, review, release]
  human: [intent]
  autoMerge: true
- tier: L1
  policy: [spec, plan]
- path: "migrations/**"
  tier: L3
`;

// ---- engine ----

test('no file or an empty policy: every gate is human and nothing auto-merges', () => {
  for (const p of [pol.ALL_HUMAN, pol.parse('')]) {
    for (const tier of ['L0', 'L1', 'L2', 'L3']) {
      for (const gate of ['intent', 'spec', 'plan', 'tasks', 'review', 'release']) {
        assert.strictEqual(pol.mayApprove(p, tier, gate).ok, false, `${tier} ${gate}`);
      }
      assert.strictEqual(pol.mayAutoMerge(p, tier, false), false);
    }
  }
});

test('a tier grants only the gates it lists; unlisted tiers stay human', () => {
  const p = pol.parse(SAMPLE);
  assert.deepStrictEqual(p.paths, [{ glob: 'migrations/**', tier: 'L3' }]);
  assert.strictEqual(pol.mayApprove(p, 'L0', 'review', { deploy: false }).ok, true);
  assert.strictEqual(pol.mayApprove(p, 'L0', 'intent').ok, false);
  assert.strictEqual(pol.mayApprove(p, 'L1', 'spec', { deploy: false }).ok, true);
  assert.strictEqual(pol.mayApprove(p, 'L1', 'review').ok, false);
  assert.strictEqual(pol.mayApprove(p, 'L2', 'spec').ok, false);
  assert.strictEqual(pol.mayAutoMerge(p, 'L0', false), true);
  assert.strictEqual(pol.mayAutoMerge(p, 'L1', false), false);
});

test('a diff touching a control path never auto-merges, whatever the policy says', () => {
  assert.strictEqual(pol.mayAutoMerge(pol.parse(SAMPLE), 'L0', true), false);
});

test('release is never approved by policy while a deploy MCP server is configured', () => {
  const p = pol.parse(SAMPLE);
  assert.strictEqual(pol.mayApprove(p, 'L0', 'release', { deploy: false }).ok, true);
  const r = pol.mayApprove(p, 'L0', 'release', { deploy: true });
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /deploy MCP server/);
  assert.strictEqual(pol.mayApprove(p, 'L0', 'review', { deploy: true }).ok, true);
});

test('invalid policies are refused with the reason', () => {
  const bad = {
    '- tier: L9\n  policy: [spec]': /tier must be one of/,
    '- tier: L0\n  policy: [deploy]': /unknown gate "deploy"/,
    '- tier: L0\n  policy: spec': /policy must be a list/,
    '- tier: L0\n  policy: [spec]\n  human: [spec]': /both policy and human/,
    '- tier: L0\n  autoMerge: yes': /autoMerge must be true or false/,
    '- tier: L0\n  approve: [spec]': /unknown key approve/,
    '- tier: L0\n- tier: L0': /listed twice/,
    '- path: "src/**"\n  tier: L1\n  autoMerge: true': /unknown key autoMerge/,
    '- just a string': /expected a "tier:", "path:" or "safeServers:" entry/,
    'tier: L0': /expected a list item/,
  };
  for (const [text, re] of Object.entries(bad)) assert.throws(() => pol.parse(text), re, text);
});

function tmp() { return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-pol-'))); }

test('load fails closed: an invalid file is all human, with the error', () => {
  const d = tmp();
  try {
    assert.deepStrictEqual(pol.load(d), { policy: pol.ALL_HUMAN, error: null, exists: false });
    fs.writeFileSync(path.join(d, pol.FILE), '- tier: L0\n  policy: [spec, nope]\n');
    const l = pol.load(d);
    assert.strictEqual(l.policy, pol.ALL_HUMAN);
    assert.match(l.error, /unknown gate "nope"/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('every configured MCP server may deploy unless listed as safe; bad files fail closed', () => {
  const root = tmp();
  execFileSync('git', ['init', '-q'], { cwd: root });
  const home = tmp();
  const dc = (safe = []) => pol.deployConfigured(root, safe, home);
  try {
    assert.strictEqual(dc(), false);
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { docs: {} } }));
    assert.strictEqual(dc(), true, 'an unlisted server may deploy');
    assert.strictEqual(dc(['Docs']), false);
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { 'acme-Deploy': {} } }));
    assert.strictEqual(dc(['acme-deploy']), true, 'a deploy name always counts');
    fs.rmSync(path.join(root, '.mcp.json'));
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { vercel: {} } }));
    assert.deepStrictEqual(pol.deployServers(root, [], home), ['vercel']);
    const fwd = root.replace(/\\/g, '/');
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [fwd]: { mcpServers: { ship: {} } }, 'D:/x': null } }));
    assert.deepStrictEqual(pol.deployServers(root, [], home), ['ship'], 'project key with / matches the root');
    fs.writeFileSync(path.join(home, '.claude.json'), '{ not json');
    assert.strictEqual(dc(), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a server configured only in a linked worktree counts', () => withRepo((r) => {
  const home = tmp();
  const wt = r.d + '-wt';
  try {
    r.g('worktree', 'add', '-q', wt);
    assert.strictEqual(pol.deployConfigured(r.d, [], home), false);
    fs.writeFileSync(path.join(wt, '.mcp.json'), JSON.stringify({ mcpServers: { deploy: {} } }));
    assert.strictEqual(pol.deployConfigured(r.d, [], home), true);
  } finally {
    fs.rmSync(wt, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
}));

test('outside a git repository the worktrees are unknown, so a deploy server is assumed', () => {
  const d = tmp();
  try { assert.deepStrictEqual(pol.deployServers(d, [], d), ['(git worktree list failed)']); } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('mayApprove assumes a deploy server when the caller does not say; odd tier names grant nothing', () => {
  const p = pol.parse('- tier: L0\n  policy: [release, review]\n- safeServers: [docs]');
  assert.deepStrictEqual(p.safeServers, ['docs']);
  assert.strictEqual(pol.mayApprove(p, 'L0', 'release').ok, false);
  assert.strictEqual(pol.mayApprove(p, 'L0', 'release', { deploy: null }).ok, false);
  assert.strictEqual(pol.mayApprove(p, 'L0', 'release', { deploy: false }).ok, true);
  for (const t of ['constructor', '__proto__', 'toString']) {
    assert.strictEqual(pol.mayApprove(p, t, 'review', { deploy: false }).ok, false);
    assert.strictEqual(pol.mayAutoMerge(p, t, false), false);
  }
  assert.throws(() => pol.parse('- safeServers: docs'), /list of MCP server names/);
});

test('the policy file is in the always-deny set, whatever the letter case', () => {
  for (const p of ['playbook-policy.yaml', 'Playbook-Policy.YAML']) {
    assert.match(guards.decideAlwaysDeny({ relMain: p, relWt: null, state: null, slug: null, config: {} }), /a person edits it/);
  }
  assert.strictEqual(guards.decideAlwaysDeny({ relMain: 'docs/playbook-policy.yaml', relWt: null, state: null, slug: null, config: {} }), null);
});

// ---- CLI ----

function repo() {
  const d = tmp();
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  return { d, g };
}
function run(cwd, ...argv) {
  let out = '';
  let err = '';
  const code = main(['node', 'playbook', ...argv], {
    cwd, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
  });
  return { code, out, err };
}
function withRepo(fn) {
  const r = repo();
  try { fn(r); } finally { fs.rmSync(r.d, { recursive: true, force: true }); }
}

test('policy check: no file, a valid file, an invalid file', () => withRepo((r) => {
  let c = run(r.d, 'policy', 'check');
  assert.strictEqual(c.code, 0, c.err);
  assert.match(c.out, /no playbook-policy\.yaml: every gate is approved by a person/);
  fs.writeFileSync(path.join(r.d, pol.FILE), SAMPLE);
  c = run(r.d, 'policy', 'check');
  assert.strictEqual(c.code, 0, c.err);
  assert.match(c.out, /L0: policy approves spec, plan, tasks, review(, release)?; a person approves intent/);
  assert.match(c.out, /L1: policy approves spec, plan; a person approves intent, tasks, review, release; auto-merge no/);
  assert.match(c.out, /L3: policy approves nothing; a person approves intent, spec, plan, tasks, review, release; auto-merge no/);
  assert.match(c.out, /path migrations\/\*\* is at least L3/);
  fs.writeFileSync(path.join(r.d, pol.FILE), '- tier: L0\n  policy: [ship]\n');
  c = run(r.d, 'policy', 'check');
  assert.notStrictEqual(c.code, 0);
  assert.match(c.err, /unknown gate "ship"[\s\S]*every gate stays with a person/);
}));

test('risk compute applies the policy path rules', () => withRepo((r) => {
  fs.writeFileSync(path.join(r.d, pol.FILE), SAMPLE);
  r.g('add', '.');
  r.g('commit', '-q', '-m', 'policy');
  run(r.d, 'init', 'x', '--title', 'X');
  r.g('switch', '-q', '-c', 'playbook/x');
  fs.mkdirSync(path.join(r.d, 'migrations'));
  fs.writeFileSync(path.join(r.d, 'migrations', '001.sql'), 'y\n');
  r.g('add', '.');
  r.g('commit', '-q', '-m', 'work');
  const c = run(r.d, 'risk', 'compute');
  assert.strictEqual(c.code, 0, c.err);
  assert.match(c.out, /^risk: L3 /m);
  assert.match(c.out, /migrations\/001\.sql matches migrations\/\*\* \(L3\)/);
}));
