'use strict';
// Delivery metrics (L3-14): is Level 3 real? Computed from the evidence ledgers, the state and
// GitHub's merged pull requests. A figure that is not recorded is null and shown as
// "not recorded", never as zero.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const pol = require('./policy');
const risk = require('./risk');

const HOUR = 3600 * 1000;
const hours = (a, b) => (a && b ? Math.round(((Date.parse(b) - Date.parse(a)) / HOUR) * 10) / 10 : null);
const mean = (xs) => {
  const v = xs.filter((x) => typeof x === 'number');
  return v.length ? Math.round((v.reduce((s, x) => s + x, 0) / v.length) * 10) / 10 : null;
};
// shortcut: a commit with no "claude" author counts as a human code edit; upgrade when agents
// commit under another identity.
const humanCommit = (c) => !(c.authors || []).some((a) => /claude/i.test(a.login || a.name || ''));

// Merged pull requests from gh, or null when gh cannot answer. Pinned to the remote's repository.
function mergedPrs(root, stderr) {
  const gpr = require('./github-pr');
  const r = spawnSync('gh', ['pr', 'list', '--state', 'merged', '--limit', '500', '--json',
    'number,createdAt,mergedAt,headRefName,commits,reviews'], { cwd: root, env: gpr.ghEnv(gpr.personRepo(root, stderr)), encoding: 'utf8' });
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout); } catch { return null; }
}

// Parks recorded in docs/playbook/<slug>/questions.md: [{ at, reason }].
function parksOf(root, slug) {
  let text;
  try { text = fs.readFileSync(path.join(root, 'docs', 'playbook', slug, 'questions.md'), 'utf8'); } catch { return []; }
  return text.split(/\r?\n## /).slice(1).filter((s) => /^\S+: parked at /.test(s)).map((s) => {
    const [head, , reason] = s.split(/\r?\n/);
    return { at: head.split(': ')[0], reason: (reason || '').trim() };
  });
}

const ms = (iso) => (iso ? Date.parse(iso) : NaN);

// The merged PR for a feature: on its branch, merged after the claim, not already taken by
// another feature; the earliest such merge.
function prFor(f, claimAt, prs, taken) {
  if (!prs || !f.branch || !claimAt) return null;
  const c = prs.filter((p) => p.headRefName === f.branch && p.mergedAt && ms(p.mergedAt) >= ms(claimAt) && !taken.has(p.number))
    .sort((a, b) => ms(a.mergedAt) - ms(b.mergedAt));
  return c[0] || null;
}

// One item per feature. policy: the parsed policy (or null); prs: merged PRs (or null).
// verified: the ledger's hash chain checks out. Without a verified ledger, the figures that
// come from it are not recorded.
function item(slug, f, recs, pr, policy, parks, verified) {
  const claimAt = recs.length ? recs[0].at : null;
  const known = verified && recs.length > 0;
  const humanApprovals = recs.filter((r) => r.type === 'approve' && r.by === 'human');
  // A human approval the policy did not require (release counts as required when deploy may
  // happen). Without a valid policy every human approval counts as extra (fails closed).
  const extra = humanApprovals.filter((r) => !policy || pol.mayApprove(policy, r.tier || risk.effective(f.risk), r.gate, { deploy: true }).ok);
  const decisions = recs.filter((r) => r.type === 'reject' || r.type === 'reopen').length;
  const humanCommits = pr ? (pr.commits || []).filter(humanCommit).length : null;
  const reviews = pr ? (pr.reviews || []).length : null;
  const releases = recs.filter((r) => r.type === 'approve' && r.gate === 'release').map((r) => ms(r.at));
  const merged = !!pr;
  return {
    slug,
    claimAt,
    verified: known,
    pr: pr ? pr.number : null,
    merged,
    leadToPrHours: pr ? hours(claimAt, pr.createdAt) : null,
    leadToMergeHours: pr ? hours(claimAt, pr.mergedAt) : null,
    humanApprovals: known ? humanApprovals.length : null,
    extraHumanApprovals: known ? extra.length : null,
    humanCommits,
    // Counted like the baseline: human commits and reviews, plus the gate decisions a person made.
    humanTouches: known && pr ? humanApprovals.length + decisions + humanCommits + reviews : null,
    deflected: known && merged ? humanCommits === 0 && extra.length === 0 : null,
    parks,
    costUsd: null, // not recorded yet: the runner does not persist stage costs
    escapes: known && releases.length ? recs.filter((r) => r.type === 'reopen' && ms(r.at) > Math.min(...releases)).length : null,
    // Merged with no release approval in the ledger before the merge.
    skippedGate: known && merged ? !releases.some((t) => t <= ms(pr.mergedAt)) : null,
  };
}

// The report. features: { slug: { f, recs, parks, verified } }.
function compute({ features, prs, policy, baseline = null, since = null }) {
  const taken = new Set();
  const ordered = Object.entries(features)
    .map(([slug, x]) => ({ slug, x, claimAt: x.recs.length ? x.recs[0].at : null }))
    .sort((a, b) => (ms(a.claimAt) || Infinity) - (ms(b.claimAt) || Infinity));
  const all = ordered.map(({ slug, x, claimAt }) => {
    const pr = prFor(x.f, claimAt, prs, taken);
    if (pr) taken.add(pr.number);
    return item(slug, x.f, x.recs, pr, policy, x.parks, x.verified !== false);
  });
  // An item with no claim time cannot be placed in time; it is reported, not filtered out.
  const items = all.filter((i) => !since || !i.claimAt || ms(i.claimAt) >= ms(since));
  const untracked = prs ? prs.filter((p) => p.mergedAt && (!since || ms(p.mergedAt) >= ms(since)) && !taken.has(p.number)).map((p) => p.number) : null;
  const merged = items.filter((i) => i.merged);
  const reasons = {};
  for (const i of items) for (const p of i.parks) reasons[p.reason] = (reasons[p.reason] || 0) + 1;
  const known = (xs) => xs.filter((v) => v !== null);
  const sumOrNull = (xs) => (known(xs).length ? known(xs).reduce((s, v) => s + v, 0) : null);
  return {
    since,
    items: items.length,
    unverifiedItems: items.filter((i) => !i.verified).map((i) => i.slug),
    merged: prs ? merged.length : null,
    deflected: prs ? merged.filter((i) => i.deflected === true).length : null,
    leadToPrHours: mean(items.map((i) => i.leadToPrHours)),
    leadToMergeHours: mean(items.map((i) => i.leadToMergeHours)),
    humanTouchesPerItem: mean(items.map((i) => i.humanTouches)),
    baselineTouchesPerItem: baseline ? baseline.humanTouchesPerItem : null,
    baselineLeadHours: baseline ? baseline.leadHours : null,
    parkedRate: items.length ? Math.round((items.filter((i) => i.parks.length).length / items.length) * 100) / 100 : null,
    parkReasons: reasons,
    costPerItemUsd: null,
    escapes: sumOrNull(items.map((i) => i.escapes)),
    skippedGate: prs ? items.filter((i) => i.skippedGate === true).map((i) => ({ slug: i.slug, pr: i.pr })) : null,
    untrackedMerges: untracked,
    perItem: items,
  };
}

// Baseline before Level 3: per merged PR, lead time from opening to merge and human touches
// (human commits plus reviews). There is no claim time in history, so lead time starts at the PR.
function baselineOf(prs, since = null) {
  const list = prs.filter((p) => p.mergedAt && (!since || ms(p.mergedAt) >= ms(since)));
  return {
    recordedAt: new Date().toISOString(),
    since,
    prs: list.length,
    leadHours: mean(list.map((p) => hours(p.createdAt, p.mergedAt))),
    humanTouchesPerItem: mean(list.map((p) => (p.commits || []).filter(humanCommit).length + (p.reviews || []).length)),
  };
}

const show = (v, unit = '') => (v === null || v === undefined ? 'not recorded' : `${v}${unit}`);

function markdown(m) {
  const L = [
    `# Delivery metrics${m.since ? ` since ${m.since}` : ''}`,
    '',
    '| Metric | Value | Baseline |',
    '|---|---|---|',
    `| Items | ${m.items} | |`,
    `| Items without a verified ledger (their ledger figures are not recorded) | ${m.unverifiedItems.length} | |`,
    `| Merged | ${show(m.merged)} | |`,
    `| Deflected (merged, no human code edit, no human approval beyond the policy) | ${show(m.deflected)} | |`,
    `| Lead time, claim to PR | ${show(m.leadToPrHours, ' h')} | |`,
    `| Lead time, claim to merge | ${show(m.leadToMergeHours, ' h')} | ${show(m.baselineLeadHours, ' h')} (PR open to merge) |`,
    `| Human touches per item | ${show(m.humanTouchesPerItem)} | ${show(m.baselineTouchesPerItem)} |`,
    `| Parked rate | ${show(m.parkedRate)} | |`,
    `| Cost per item | ${show(m.costPerItemUsd, ' USD')} | |`,
    `| Escapes (reopened after release) | ${show(m.escapes)} | |`,
    `| Merges that skipped the release gate | ${m.skippedGate === null ? 'not recorded' : m.skippedGate.length} | |`,
    `| Merged PRs with no playbook feature | ${m.untrackedMerges === null ? 'not recorded' : m.untrackedMerges.length} | |`,
  ];
  const reasons = Object.entries(m.parkReasons);
  if (reasons.length) L.push('', '## Park reasons', '', ...reasons.map(([r, n]) => `- ${n} × ${r}`));
  if (m.skippedGate && m.skippedGate.length) L.push('', '## Merges that skipped the release gate', '', ...m.skippedGate.map((s) => `- ${s.slug}: PR #${s.pr}`));
  return L.join('\n') + '\n';
}

module.exports = { mergedPrs, parksOf, compute, baselineOf, markdown };
