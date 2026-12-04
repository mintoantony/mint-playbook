'use strict';
// playbook-policy.yaml: what each risk tier lets a policy approve. No file, or an invalid
// one, means every gate is approved by a person and nothing auto-merges.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const yaml = require('./yaml-lite');
const { TIERS } = require('./risk');
const state = require('./state');

// Every gate of every lane: a policy may name the bug lane's `bug` gate too.
const GATES = [...new Set([...state.GATES, ...state.BUG_GATES])];

const FILE = 'playbook-policy.yaml';
const TIER_KEYS = ['tier', 'policy', 'human', 'autoMerge', 'fixTasks'];
// Auto-merge and fix-task acceptance never go above L1, whatever a policy says.
const LOW = ['L0', 'L1'];
const PATH_KEYS = ['path', 'tier'];
const SAFE_KEYS = ['safeServers'];

class PolicyError extends Error {
  constructor(message) { super(message); this.name = 'PolicyError'; }
}

const ALL_HUMAN = Object.freeze({ tiers: {}, paths: [], safeServers: [] });
const own = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);

function gateList(v, key, where) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new PolicyError(`${where}: ${key} must be a list of gates`);
  for (const g of v) {
    if (!GATES.includes(g)) throw new PolicyError(`${where}: unknown gate "${g}" in ${key} (gates: ${GATES.join(', ')})`);
  }
  return v;
}

// Pure: YAML text to { tiers: { L0: { policy: [...], autoMerge } }, paths: [{ glob, tier }] }.
function parse(text) {
  let items;
  try { items = yaml.parse(text); } catch (e) { throw new PolicyError(e.message); }
  const tiers = {};
  const paths = [];
  const safeServers = [];
  items.forEach((it, i) => {
    const where = `entry ${i + 1}`;
    if (!it || typeof it !== 'object') throw new PolicyError(`${where}: expected a "tier:", "path:" or "safeServers:" entry`);
    if ('safeServers' in it) {
      const extra = Object.keys(it).filter((k) => !SAFE_KEYS.includes(k));
      if (extra.length) throw new PolicyError(`${where}: unknown key ${extra.join(', ')} (allowed: ${SAFE_KEYS.join(', ')})`);
      if (!Array.isArray(it.safeServers) || it.safeServers.some((s) => typeof s !== 'string' || !s.trim())) {
        throw new PolicyError(`${where}: safeServers must be a list of MCP server names`);
      }
      safeServers.push(...it.safeServers.map((s) => s.trim()));
      return;
    }
    if (!TIERS.includes(it.tier)) throw new PolicyError(`${where}: tier must be one of ${TIERS.join(', ')}`);
    const keys = 'path' in it ? PATH_KEYS : TIER_KEYS;
    const extra = Object.keys(it).filter((k) => !keys.includes(k));
    if (extra.length) throw new PolicyError(`${where}: unknown key ${extra.join(', ')} (allowed: ${keys.join(', ')})`);
    if ('path' in it) {
      if (typeof it.path !== 'string' || !it.path.trim()) throw new PolicyError(`${where}: path must be a glob`);
      paths.push({ glob: it.path.trim(), tier: it.tier });
      return;
    }
    if (tiers[it.tier]) throw new PolicyError(`${where}: tier ${it.tier} is listed twice`);
    const policy = gateList(it.policy, 'policy', where);
    const human = gateList(it.human, 'human', where);
    const both = policy.filter((g) => human.includes(g));
    if (both.length) throw new PolicyError(`${where}: ${both.join(', ')} listed under both policy and human`);
    for (const k of ['autoMerge', 'fixTasks']) {
      if (it[k] !== undefined && typeof it[k] !== 'boolean') throw new PolicyError(`${where}: ${k} must be true or false`);
    }
    tiers[it.tier] = { policy: [...new Set(policy)], autoMerge: it.autoMerge === true, fixTasks: it.fixTasks === true };
  });
  return { tiers, paths, safeServers };
}

// { policy, error, exists }. An invalid file fails closed: all human, with the error.
function load(root) {
  const file = path.join(root, FILE);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { policy: ALL_HUMAN, error: null, exists: false };
    return { policy: ALL_HUMAN, error: `${FILE}: ${e.message}`, exists: true };
  }
  try { return { policy: parse(text), error: null, exists: true }; } catch (e) {
    return { policy: ALL_HUMAN, error: `${FILE}: ${e.message}`, exists: true };
  }
}

const readJson = (f) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return e.code === 'ENOENT' ? {} : null; }
};

// Every worktree of the repository: a session started in any of them loads its own .mcp.json.
function worktrees(root) {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const list = out.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9));
    return list.length ? list : null;
  } catch { return null; }
}

// MCP servers that could deploy: any configured server (project .mcp.json of any worktree,
// user and per-project entries in ~/.claude.json) that the policy does not list under
// safeServers. A name containing "deploy" always counts. An unreadable file counts as one.
// shortcut: plugin-provided and managed servers are not seen; the runner (#15) checks its own config.
function deployServers(root, safe = [], home = os.homedir()) {
  const roots = worktrees(root);
  if (!roots) return ['(git worktree list failed)'];
  const norm = (p) => path.resolve(p).replace(/\\/g, '/').toLowerCase();
  const wanted = new Set(roots.map(norm));
  const user = readJson(path.join(home, '.claude.json'));
  if (user === null || typeof user !== 'object') return ['(unreadable ~/.claude.json)'];
  const sets = [user.mcpServers];
  const projects = (user.projects && typeof user.projects === 'object') ? user.projects : {};
  for (const k of Object.keys(projects)) if (wanted.has(norm(k))) sets.push((projects[k] || {}).mcpServers);
  for (const r of roots) {
    const proj = readJson(path.join(r, '.mcp.json'));
    if (proj === null || typeof proj !== 'object') return [`(unreadable ${path.join(r, '.mcp.json')})`];
    sets.push(proj.mcpServers);
  }
  const safeLc = safe.map((n) => n.toLowerCase());
  const names = new Set();
  for (const set of sets) {
    for (const n of Object.keys((set && typeof set === 'object') ? set : {})) {
      if (/deploy/i.test(n) || !safeLc.includes(n.toLowerCase())) names.add(n);
    }
  }
  return [...names];
}
const deployConfigured = (root, safe, home) => deployServers(root, safe, home).length > 0;

// Whether the policy lets a gate be approved without a person at this tier.
// deploy must be passed: without it, a deploy server is assumed (fails closed).
function mayApprove(policy, tier, gate, { deploy } = {}) {
  const t = (policy && own(policy.tiers, tier) && policy.tiers[tier]) || null;
  if (!t || !t.policy.includes(gate)) return { ok: false, reason: `the policy leaves ${gate} to a person at ${tier}` };
  if (gate === 'release' && deploy !== false) return { ok: false, reason: 'a deploy MCP server is configured, so release is approved by a person' };
  return { ok: true, reason: `the policy approves ${gate} at ${tier}` };
}

// Auto-merge needs the tier's autoMerge, a tier of L1 or lower, and a diff that touches no control path.
function mayAutoMerge(policy, tier, controls) {
  if (controls || !LOW.includes(tier)) return false;
  const t = policy && own(policy.tiers, tier) && policy.tiers[tier];
  return !!(t && t.autoMerge);
}

// Whether the runner may add the PR's proposed fix tasks (CI failures, collaborators' review
// comments) without a person: the tier's fixTasks, at L1 or lower only.
function mayAddFixTasks(policy, tier) {
  if (!LOW.includes(tier)) return false;
  const t = policy && own(policy.tiers, tier) && policy.tiers[tier];
  return !!(t && t.fixTasks);
}

module.exports = { FILE, GATES, PolicyError, ALL_HUMAN, parse, load, deployServers, deployConfigured, mayApprove, mayAutoMerge, mayAddFixTasks };
