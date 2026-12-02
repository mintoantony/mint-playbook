'use strict';
const { execFileSync } = require('node:child_process');
const risk = require('../risk');
const state = require('../state');
const { fail, parseArgs, requireRoot, requireState, resolveSlug } = require('./common');

function git(root, args) {
  return execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

// Files the feature branch changes against its recorded base; none before the branch exists.
function changedFiles(root, branch) {
  try {
    git(root, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`]);
  } catch {
    return [];
  }
  let base;
  try {
    base = git(root, ['config', '--get', `branch.${branch}.playbookBase`]).trim();
  } catch {
    base = '';
  }
  if (!base) fail(`no base branch recorded for ${branch}; run git config branch.${branch}.playbookBase <base>`);
  let out;
  try {
    out = git(root, ['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--no-renames', `${base}...${branch}`]);
  } catch (e) {
    fail(`git diff failed: ${String(e.stderr || '').trim() || e.message}`);
  }
  return out.split('\0').filter(Boolean);
}

// Recomputes the stored risk of feature f from the diff. Must run inside state.update.
function refresh(root, f) {
  f.risk = { ...risk.recompute(f.risk, risk.floor(changedFiles(root, f.branch))), computedAt: new Date().toISOString() };
  return f.risk;
}

function describe(r) {
  const s = r || {};
  const lines = [
    `risk: ${risk.effective(s)} (floor ${s.floor || 'L0'}, proposed ${s.proposed || 'none'})`,
    `kind: ${s.kind || 'unset'}`,
  ];
  if (s.controls) lines.push('controls: touched; this feature never auto-merges');
  for (const why of s.reasons || []) lines.push(`  - ${why}`);
  lines.push(`approved at: ${s.approvedTier || 'none'}`);
  if (s.needsHuman) lines.push(`needs a person: ${s.needsHuman}`);
  return lines.join('\n') + '\n';
}

function riskCmd(args, ctx) {
  const sub = args[0] && !args[0].startsWith('--') ? args[0] : 'show';
  const { pos, flags } = parseArgs(sub === args[0] ? args.slice(1) : args);
  const root = requireRoot(ctx.cwd);
  requireState(root);

  if (sub === 'show') {
    const st = state.load(root);
    const r = st.features[resolveSlug(st, flags)].risk || {};
    if (flags.json) ctx.stdout.write(JSON.stringify({ tier: risk.effective(r), ...r }) + '\n');
    else ctx.stdout.write(describe(r));
    return 0;
  }
  if (sub === 'compute' || sub === 'check') {
    const r = state.update(root, (st) => refresh(root, st.features[resolveSlug(st, flags)]));
    ctx.stdout.write(describe(r));
    if (sub === 'check' && r.needsHuman) {
      ctx.stderr.write(`${r.needsHuman}; a person must approve before this goes further\n`);
      return 3;
    }
    return 0;
  }
  if (sub === 'propose') {
    const tier = pos[0];
    if (!tier && !flags.kind) fail('usage: risk propose [<L0|L1|L2|L3>] [--kind feature|bugfix|maintenance]');
    if (flags.kind && !risk.KINDS.includes(flags.kind)) fail(`invalid kind ${flags.kind} (expected one of ${risk.KINDS.join(', ')})`);
    const r = state.update(root, (st) => {
      const f = st.features[resolveSlug(st, flags)];
      let next = { ...(f.risk || {}) };
      if (flags.kind && flags.kind !== next.kind) {
        if (f.gates.intent.status === 'approved') fail('kind is fixed once the intent gate is approved; reopen intent to change it');
        next.kind = flags.kind;
      }
      if (tier) next = risk.propose(next, tier);
      f.risk = next;
      return next;
    });
    ctx.stdout.write(describe(r));
    return 0;
  }
  fail('usage: risk [show [--json] | compute | check | propose [<tier>] [--kind <kind>]]');
  return 1;
}

module.exports = { risk: riskCmd, refresh };
