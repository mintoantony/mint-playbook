'use strict';
const { execFileSync } = require('node:child_process');
const risk = require('../risk');
const evidence = require('../evidence');
const policy = require('../policy');
const state = require('../state');
const { fail, parseArgs, requireRoot, requireState, resolveSlug } = require('./common');

function git(root, args) {
  return execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

const ok = (root, args) => { try { git(root, args); return true; } catch { return false; } };

// The commit a new feature starts from, recorded in playbook state (out of the agent's reach).
function headSha(root) {
  try { return git(root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']).trim() || null; } catch { return null; }
}

// Diff base for the feature branch. The start commit recorded at feature creation wins: the
// git config key is writable through Bash, so it is only a fallback for older features, and
// a base that is the branch itself or ahead of it is refused.
function baseOf(root, f) {
  if (f.startSha) return f.startSha;
  let base = '';
  try { base = git(root, ['config', '--get', `branch.${f.branch}.playbookBase`]).trim(); } catch { /* unset */ }
  if (!base) fail(`no base branch recorded for ${f.branch}; run git config branch.${f.branch}.playbookBase <base>`);
  if (ok(root, ['merge-base', '--is-ancestor', f.branch, base])) {
    fail(`base ${base} is ${f.branch} itself or ahead of it; the diff would be empty`);
  }
  return base;
}

// Files the feature branch changes. Before the branch exists there are none, unless the
// feature already had a branch or finished tasks: then a missing branch is an error.
function changedFiles(root, f, needBranch) {
  if (!ok(root, ['rev-parse', '-q', '--verify', `refs/heads/${f.branch}`])) {
    const built = needBranch || (f.risk && f.risk.branchSeen) || Object.values(f.tasks || {}).some((t) => t && t.status === 'done');
    if (built) fail(`branch ${f.branch} is missing; the risk tier cannot be computed without it`);
    return [];
  }
  const base = baseOf(root, f);
  // A ref that starts with "-" would reach git as an option (--output=... writes a file).
  if (/^-/.test(String(base)) || /^-/.test(String(f.branch))) fail(`refusing a git ref that starts with "-" (${base}...${f.branch})`);
  let out;
  try {
    out = git(root, ['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--no-renames', `${base}...${f.branch}`]);
  } catch (e) {
    fail(`git diff failed: ${String(e.stderr || '').trim() || e.message}`);
  }
  if (!f.risk || !f.risk.branchSeen) f.risk = { ...(f.risk || {}), branchSeen: true };
  return out.split('\0').filter(Boolean);
}

// Recomputes the stored risk of feature f from the diff. Must run inside state.update.
// needBranch: review and release always need the feature branch.
function refresh(root, f, needBranch, slug) {
  const files = changedFiles(root, f, needBranch);
  const pl = policy.load(root);
  f.risk = { ...risk.recompute(f.risk, risk.floor(files, pl.policy.paths)), computedAt: new Date().toISOString() };
  if (pl.error) f.risk.reasons = [...(f.risk.reasons || []), `path rules not applied: ${pl.error}`];
  evidence.recordTier(root, slug, f);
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
    const r = state.update(root, (st) => { const slug = resolveSlug(st, flags); return refresh(root, st.features[slug], false, slug); });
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
      const slug = resolveSlug(st, flags);
      const f = st.features[slug];
      let next = { ...(f.risk || {}) };
      if (flags.kind && flags.kind !== next.kind) {
        const first = state.gatesOf(f)[0]; // intent, or bug in the bug lane
        if (f.gates[first].status === 'approved') fail(`kind is fixed once the ${first} gate is approved; reopen ${first} to change it`);
        next.kind = flags.kind;
      }
      if (tier) next = risk.propose(next, tier);
      f.risk = next;
      evidence.recordTier(root, slug, f);
      return next;
    });
    ctx.stdout.write(describe(r));
    return 0;
  }
  fail('usage: risk [show [--json] | compute | check | propose [<tier>] [--kind <kind>]]');
  return 1;
}

module.exports = { risk: riskCmd, refresh, headSha };
