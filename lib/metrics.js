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

// Merged pull requests from gh, or null when gh cannot answer.
function mergedPrs(root) {
  const r = spawnSync('gh', ['pr', 'list', '--state', 'merged', '--limit', '500', '--json',
    'number,createdAt,mergedAt,headRefName,commits,reviews'], { cwd: root, encoding: 'utf8' });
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

// One item per feature. policy: the parsed policy (or null); prs: merged PRs (or null).
function item(slug, f, recs, prs, policy, parks) {
  const claimAt = recs.length ? recs[0].at : null;
  const pr = prs ? prs.find((p) => f.branch && p.headRefName === f.branch) || null : null;
  const humanApprovals = recs.filter((r) => r.type === 'approve' && r.by === 'human');
  // A human approval the policy did not require (release counts as required when deploy may happen).
  const extra = humanApprovals.filter((r) => policy && pol.mayApprove(policy, r.tier || risk.effective(f.risk), r.gate, { deploy: true }).ok);
  const decisions = recs.filter((r) => r.type === 'reject' || r.type === 'reopen').length;
  const humanCommits = pr ? (pr.commits || []).filter(humanCommit).length : null;
  const releaseAt = (recs.find((r) => r.type === 'approve' && r.gate === 'release') || {}).at || null;
  return {
    slug,
    claimAt,
    pr: pr ? pr.number : null,
    merged: !!(pr && pr.mergedAt),
    leadToPrHours: pr ? hours(claimAt, pr.createdAt) : null,
    leadToMergeHours: pr && pr.mergedAt ? hours(claimAt, pr.mergedAt) : null,
    humanApprovals: humanApprovals.length,
    extraHumanApprovals: extra.length,
    humanCommits,
    humanTouches: humanCommits === null ? null : humanApprovals.length + decisions + humanCommits,
    deflected: !!(pr && pr.mergedAt) && humanCommits === 0 && extra.length === 0,
    parks,
    costUsd: null, // not recorded yet: the runner does not persist stage costs
    escapes: releaseAt ? recs.filter((r) => r.type === 'reopen' && r.at > releaseAt).length : 0,
    skippedGate: !!(pr && pr.mergedAt) && !(releaseAt && releaseAt <= pr.mergedAt),
  };
}

// The report. features: { slug: { f, recs, parks } }.
function compute({ features, prs, policy, baseline = null, since = null }) {
  const items = Object.entries(features)
    .map(([slug, x]) => item(slug, x.f, x.recs, prs, policy, x.parks))
    .filter((i) => !since || (i.claimAt && i.claimAt >= since));
  const branches = new Set(Object.values(features).map((x) => x.f.branch).filter(Boolean));
  const untracked = prs ? prs.filter((p) => p.mergedAt && (!since || p.mergedAt >= since) && !branches.has(p.headRefName)).map((p) => p.number) : null;
  const merged = items.filter((i) => i.merged);
  const reasons = {};
  for (const i of items) for (const p of i.parks) reasons[p.reason] = (reasons[p.reason] || 0) + 1;
  return {
    since,
    items: items.length,
    merged: merged.length,
    deflected: prs ? merged.filter((i) => i.deflected).length : null,
    leadToPrHours: mean(items.map((i) => i.leadToPrHours)),
    leadToMergeHours: mean(items.map((i) => i.leadToMergeHours)),
    humanTouchesPerItem: mean(items.map((i) => i.humanTouches)),
    baselineTouchesPerItem: baseline ? baseline.humanTouchesPerItem : null,
    baselineLeadHours: baseline ? baseline.leadHours : null,
    parkedRate: items.length ? Math.round((items.filter((i) => i.parks.length).length / items.length) * 100) / 100 : null,
    parkReasons: reasons,
    costPerItemUsd: null,
    escapes: items.reduce((s, i) => s + i.escapes, 0),
    skippedGate: items.filter((i) => i.skippedGate).map((i) => ({ slug: i.slug, pr: i.pr })),
    untrackedMerges: untracked,
    perItem: items,
  };
}

// Baseline before Level 3: per merged PR, lead time from opening to merge and human touches
// (human commits plus reviews). There is no claim time in history, so lead time starts at the PR.
function baselineOf(prs, since = null) {
  const list = prs.filter((p) => p.mergedAt && (!since || p.mergedAt >= since));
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
    `| Merged | ${m.merged} | |`,
    `| Deflected (merged, no human code edit, no human approval beyond the policy) | ${show(m.deflected)} | |`,
    `| Lead time, claim to PR | ${show(m.leadToPrHours, ' h')} | |`,
    `| Lead time, claim to merge | ${show(m.leadToMergeHours, ' h')} | ${show(m.baselineLeadHours, ' h')} (PR open to merge) |`,
    `| Human touches per item | ${show(m.humanTouchesPerItem)} | ${show(m.baselineTouchesPerItem)} |`,
    `| Parked rate | ${show(m.parkedRate)} | |`,
    `| Cost per item | ${show(m.costPerItemUsd, ' USD')} | |`,
    `| Escapes (reopened after release) | ${m.escapes} | |`,
    `| Merges that skipped the release gate | ${m.skippedGate.length} | |`,
    `| Merged PRs with no playbook feature | ${m.untrackedMerges === null ? 'not recorded' : m.untrackedMerges.length} | |`,
  ];
  const reasons = Object.entries(m.parkReasons);
  if (reasons.length) L.push('', '## Park reasons', '', ...reasons.map(([r, n]) => `- ${n} × ${r}`));
  if (m.skippedGate.length) L.push('', '## Merges that skipped the release gate', '', ...m.skippedGate.map((s) => `- ${s.slug}: PR #${s.pr}`));
  return L.join('\n') + '\n';
}

module.exports = { mergedPrs, parksOf, compute, baselineOf, markdown };
