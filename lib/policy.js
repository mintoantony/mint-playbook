'use strict';
// playbook-policy.yaml: what each risk tier lets a policy approve. No file, or an invalid
// one, means every gate is approved by a person and nothing auto-merges.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('./yaml-lite');
const { TIERS } = require('./risk');
const { GATES } = require('./state');

const FILE = 'playbook-policy.yaml';
const TIER_KEYS = ['tier', 'policy', 'human', 'autoMerge'];
const PATH_KEYS = ['path', 'tier'];

class PolicyError extends Error {
  constructor(message) { super(message); this.name = 'PolicyError'; }
}

const ALL_HUMAN = Object.freeze({ tiers: {}, paths: [] });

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
  items.forEach((it, i) => {
    const where = `entry ${i + 1}`;
    if (!it || typeof it !== 'object') throw new PolicyError(`${where}: expected "tier:" or "path:" entry`);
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
    if (it.autoMerge !== undefined && typeof it.autoMerge !== 'boolean') {
      throw new PolicyError(`${where}: autoMerge must be true or false`);
    }
    tiers[it.tier] = { policy: [...new Set(policy)], autoMerge: it.autoMerge === true };
  });
  return { tiers, paths };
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
const hasDeploy = (servers) => Object.keys(servers || {}).some((n) => /deploy/i.test(n));

// True when an MCP server whose name contains "deploy" is configured for this repository
// (project .mcp.json, or user/project entries in ~/.claude.json). An unreadable file counts
// as configured. shortcut: plugin-provided servers are not seen; the runner (#15) checks its own config.
function deployConfigured(root, home = os.homedir()) {
  const proj = readJson(path.join(root, '.mcp.json'));
  const user = readJson(path.join(home, '.claude.json'));
  if (proj === null || user === null) return true;
  const projects = user.projects || {};
  const norm = (p) => path.resolve(p).toLowerCase();
  const mine = Object.keys(projects).filter((k) => norm(k) === norm(root)).map((k) => projects[k].mcpServers);
  return [proj.mcpServers, user.mcpServers, ...mine].some(hasDeploy);
}

// Whether the policy lets a gate be approved without a person at this tier.
function mayApprove(policy, tier, gate, { deploy = false } = {}) {
  const t = (policy && policy.tiers && policy.tiers[tier]) || null;
  if (!t || !t.policy.includes(gate)) return { ok: false, reason: `the policy leaves ${gate} to a person at ${tier}` };
  if (gate === 'release' && deploy) return { ok: false, reason: 'a deploy MCP server is configured, so release is approved by a person' };
  return { ok: true, reason: `the policy approves ${gate} at ${tier}` };
}

// Auto-merge needs the tier's autoMerge and a diff that touches no control path.
function mayAutoMerge(policy, tier, controls) {
  if (controls) return false;
  const t = policy && policy.tiers && policy.tiers[tier];
  return !!(t && t.autoMerge);
}

module.exports = { FILE, PolicyError, ALL_HUMAN, parse, load, deployConfigured, mayApprove, mayAutoMerge };
