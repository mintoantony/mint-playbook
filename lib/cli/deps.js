'use strict';
// deps [--queue]: the opt-in dependency check (L3-13). It reads `npm outdated --json` and
// `npm audit --json` and, with --queue, files one maintenance item per finding. It never runs by
// itself: a person or a scheduled job runs it, and the relay refuses it from a stage.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fail, parseArgs, requireRoot } = require('./common');
const { file, filed } = require('./queue');

// Plain x.y.z only: a prerelease or build suffix is not a known-safe step.
const semver = (v) => { const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '')); return m ? m.slice(1).map(Number) : null; };

// Patch L0, minor L1, major L2. Below 1.0 a minor bump may break, so it counts as major. A
// prerelease, an unknown version or a downgrade is L2.
function bumpTier(current, latest) {
  const a = semver(current);
  const b = semver(latest);
  if (!a || !b) return 'L2';
  const cmp = b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
  if (cmp <= 0) return 'L2';
  if (a[0] !== b[0] || (a[0] === 0 && a[1] !== b[1])) return 'L2';
  if (a[1] !== b[1]) return 'L1';
  return a[0] === 0 ? 'L1' : 'L0';
}

const json = (text, what) => {
  try { return JSON.parse(text || '{}'); } catch { throw new Error(`${what} gave no JSON: ${String(text).trim().split(/\r?\n/)[0]}`); }
};

// The queue items for npm's answers: one per outdated package, one per high or critical audit finding.
function items(outdated, audit) {
  const out = [];
  for (const [name, v] of Object.entries(outdated || {})) {
    const o = [].concat(v)[0] || {}; // workspaces list one entry per dependent
    if (!o.current || !o.latest || o.current === o.latest) continue; // not installed, or only `wanted` differs
    out.push({
      title: `Update ${name} from ${o.current} to ${o.latest}`,
      tier: bumpTier(o.current, o.latest),
      body: `npm outdated: ${name} is at ${o.current}; the latest is ${o.latest} (wanted ${o.wanted}).\n\nUpdate it, run the tests, and check its changelog for breaking changes.`,
    });
  }
  for (const [name, v] of Object.entries((audit && audit.vulnerabilities) || {})) {
    if (v.severity !== 'high' && v.severity !== 'critical') continue;
    const via = [].concat(v.via || []).map((x) => (typeof x === 'string' ? x : x.title || x.url)).filter(Boolean);
    out.push({
      title: `Fix the ${v.severity} npm audit finding in ${name}`,
      tier: v.severity === 'critical' ? 'L3' : 'L2',
      body: `npm audit: ${name} (${v.range || 'any version'}) has a ${v.severity} vulnerability.${via.length ? `\n\n${via.map((x) => `- ${x}`).join('\n')}` : ''}\n\nFix available: ${v.fixAvailable ? 'yes' : 'no'}.`,
    });
  }
  return out.map((i) => ({ ...i, kind: 'maintenance' }));
}

function deps(args, ctx) {
  const { pos, flags } = parseArgs(args);
  if (pos.length) fail('usage: deps [--queue]');
  const root = requireRoot(ctx.cwd);
  if (!fs.existsSync(path.join(root, 'package.json'))) { ctx.stdout.write('no package.json; nothing to check\n'); return 0; }
  // npm exits 1 when it finds something, so a failure is a non-zero exit with no output, or an
  // { error } answer.
  const npm = ctx.npm || ((a) => {
    const r = spawnSync('npm', a, { cwd: root, encoding: 'utf8', timeout: 300000, windowsHide: true, shell: process.platform === 'win32' });
    if (r.error) throw new Error(`npm ${a[0]}: ${r.error.message}`);
    if (r.status !== 0 && !String(r.stdout).trim()) throw new Error(`npm ${a[0]} failed: ${(r.stderr || '').trim().split(/\r?\n/)[0] || `exit ${r.status}`}`);
    return r.stdout;
  });
  const why = (e) => (e.summary || e.code || 'failed').split(/\r?\n/)[0];
  const outdated = json(npm(['outdated', '--json']), 'npm outdated');
  if (outdated.error) fail(`npm outdated: ${why(outdated.error)}`);
  const audit = json(npm(['audit', '--json']), 'npm audit');
  if (audit.error) ctx.stderr.write(`npm audit: ${why(audit.error)}; vulnerabilities were not checked\n`);
  const found = items(outdated, audit.error ? null : audit);
  if (!found.length) ctx.stdout.write(audit.error ? 'no outdated packages\n' : 'no outdated packages and no high or critical audit findings\n');
  for (const i of found) ctx.stdout.write(`${flags.queue ? filed(file(root, ctx, i), i.title) : `found (${i.tier}) ${i.title}`}\n`);
  if (found.length && !flags.queue) ctx.stdout.write('run deps --queue to file them as maintenance items\n');
  return audit.error ? 1 : 0;
}

module.exports = { deps, items, bumpTier };
