'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const m = require('../lib/metrics');
const pol = require('../lib/policy');
const { main } = require('../bin/playbook');

const POLICY = pol.parse('- tier: L0\n  policy: [intent, spec, plan, tasks, review, release]\n');
const T = (h) => new Date(Date.UTC(2026, 11, 1) + h * 3600 * 1000).toISOString();
const AGENT = [{ login: 'mintoantony' }, { login: 'claude' }];
const HUMAN = [{ login: 'mintoantony' }];

// A fixture ledger: claimed at T(0), PR opened at T(2), merged at T(5).
function feature(slug, { approvals = [['intent', 'policy:p@1'], ['release', 'human']], extra = [], commits = [AGENT] } = {}) {
  const recs = [{ seq: 1, at: T(0), type: 'feature' }];
  approvals.forEach(([gate, by], i) => recs.push({ seq: recs.length + 1, at: T(1 + i * 0.1), type: 'approve', gate, by, tier: 'L0' }));
  recs.push(...extra);
  const pr = { number: slug.charCodeAt(0), headRefName: `feat/${slug}`, createdAt: T(2), mergedAt: T(5), commits: commits.map((authors) => ({ authors })), reviews: [] };
  return { x: { f: { branch: `feat/${slug}`, risk: null }, recs, parks: [] }, pr };
}

function report(fixtures, extraPrs = [], opts = {}) {
  const features = {};
  const prs = [...extraPrs];
  for (const [slug, fx] of Object.entries(fixtures)) { features[slug] = fx.x; prs.push(fx.pr); }
  return m.compute({ features, prs, policy: POLICY, ...opts });
}

test('deflected counts only merged items with no human code edit and no human approval beyond the policy', () => {
  // Release is required from a person when a deploy may happen, so a human release approval is fine.
  const r = report({
    a: feature('a'),
    b: feature('b', { approvals: [['intent', 'human'], ['release', 'human']] }), // intent was the policy's to approve
    c: feature('c', { commits: [AGENT, HUMAN] }), // a person edited the code
  });
  const by = Object.fromEntries(r.perItem.map((i) => [i.slug, i]));
  assert.deepStrictEqual([by.a.deflected, by.b.deflected, by.c.deflected], [true, false, false]);
  assert.strictEqual(by.b.extraHumanApprovals, 1);
  assert.strictEqual(r.deflected, 1);
  assert.strictEqual(by.c.humanTouches, 2, 'a human release approval plus a human commit');
  assert.strictEqual(r.leadToPrHours, 2);
  assert.strictEqual(r.leadToMergeHours, 5);
});

test('skipped gates, escapes, untracked merges and parks are reported', () => {
  const noRelease = feature('d', { approvals: [['intent', 'policy:p@1']] });
  const escaped = feature('e', { extra: [{ seq: 9, at: T(6), type: 'reopen', gate: 'review' }] });
  escaped.x.parks = [{ at: T(1), reason: 'Gate review needs a person' }];
  const r = report({ d: noRelease, e: escaped }, [{ number: 99, headRefName: 'hotfix', createdAt: T(1), mergedAt: T(2), commits: [] }]);
  assert.deepStrictEqual(r.skippedGate, [{ slug: 'd', pr: 'd'.charCodeAt(0) }]);
  assert.strictEqual(r.escapes, 1);
  assert.deepStrictEqual(r.untrackedMerges, [99]);
  assert.strictEqual(r.parkedRate, 0.5);
  assert.deepStrictEqual(r.parkReasons, { 'Gate review needs a person': 1 });
  const md = m.markdown(r);
  assert.match(md, /Merges that skipped the release gate \| 1/);
  assert.match(md, /- 1 × Gate review needs a person/);
});

test('an absent figure is "not recorded", never zero', () => {
  const fx = feature('a');
  const r = m.compute({ features: { a: fx.x }, prs: null, policy: POLICY });
  assert.strictEqual(r.deflected, null);
  assert.strictEqual(r.humanTouchesPerItem, null);
  assert.strictEqual(r.costPerItemUsd, null);
  assert.strictEqual(r.untrackedMerges, null);
  const md = m.markdown(r);
  assert.match(md, /Deflected[^|]*\| not recorded/);
  assert.match(md, /Cost per item \| not recorded/);
  assert.match(md, /Human touches per item \| not recorded \| not recorded/);
});

test('--since filters items by claim time; the baseline compares touches', () => {
  const r = report({ a: feature('a') }, [], { since: T(1), baseline: { humanTouchesPerItem: 3, leadHours: 40 } });
  assert.strictEqual(r.items, 0);
  const b = m.baselineOf([
    { createdAt: T(0), mergedAt: T(10), commits: [{ authors: HUMAN }, { authors: AGENT }], reviews: [{}] },
    { createdAt: T(0), mergedAt: T(20), commits: [{ authors: HUMAN }], reviews: [] },
    { createdAt: T(0), mergedAt: null, commits: [], reviews: [] },
  ]);
  assert.deepStrictEqual([b.prs, b.leadHours, b.humanTouchesPerItem], [2, 15, 1.5]);
});

test('parks are read from questions.md', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-met-'));
  try {
    fs.mkdirSync(path.join(d, 'docs', 'playbook', 'x'), { recursive: true });
    fs.writeFileSync(path.join(d, 'docs', 'playbook', 'x', 'questions.md'),
      '# Questions for a person: x\n\n## 2026-12-01T00:00:00Z: parked at write-spec (gate spec)\n\nQuestion: Which DB?\n\nAnswer with ...\n\n## 2026-12-01T01:00:00Z: answer from a person\n\nPostgres\n');
    assert.deepStrictEqual(m.parksOf(d, 'x'), [{ at: '2026-12-01T00:00:00Z', reason: 'Question: Which DB?' }]);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('playbook.js metrics reads the ledgers; metrics baseline records the file', () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-met-')));
  try {
    const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@t');
    g('config', 'user.name', 't');
    fs.writeFileSync(path.join(d, 'README.md'), 'x\n');
    g('add', '.');
    g('commit', '-q', '-m', 'init');
    const github = [{ number: 7, headRefName: 'other', createdAt: T(0), mergedAt: T(3), commits: [{ authors: HUMAN }], reviews: [] }];
    const cli = (...argv) => {
      let out = '';
      const code = main(['node', 'playbook', ...argv], { cwd: d, github, stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } });
      return { code, out };
    };
    assert.strictEqual(cli('init', 'x', '--title', 'X').code, 0);
    const j = JSON.parse(cli('metrics', '--json').out);
    assert.strictEqual(j.items, 1);
    assert.strictEqual(j.perItem[0].claimAt !== null, true);
    assert.deepStrictEqual(j.untrackedMerges, [7]);
    assert.match(cli('metrics').out, /^# Delivery metrics/);
    assert.strictEqual(cli('metrics', '--since', 'nonsense').code, 1);
    assert.strictEqual(cli('metrics', 'baseline').code, 0);
    const b = JSON.parse(fs.readFileSync(path.join(d, 'docs', 'playbook', 'metrics-baseline.json'), 'utf8'));
    assert.deepStrictEqual([b.prs, b.leadHours, b.humanTouchesPerItem], [1, 3, 1]);
    assert.match(cli('metrics').out, /Human touches per item \| [^|]+\| 1 \|/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('review fixes: no gh, an empty or unverified ledger, and a reused branch', () => {
  // Without gh, every PR-based figure is "not recorded".
  const md = m.markdown(m.compute({ features: { a: feature('a').x }, prs: null, policy: POLICY }));
  assert.match(md, /\| Merged \| not recorded/);
  assert.match(md, /skipped the release gate \| not recorded/);
  // An empty ledger, or one whose chain does not verify, is never deflected and is listed.
  const empty = feature('e');
  empty.x.recs = [];
  const bad = feature('b');
  bad.x.verified = false;
  const r = report({ e: empty, b: bad });
  const by = Object.fromEntries(r.perItem.map((i) => [i.slug, i]));
  assert.deepStrictEqual([by.e.deflected, by.b.deflected, by.b.humanTouches, by.b.escapes], [null, null, null, null]);
  assert.strictEqual(r.deflected, 0);
  assert.deepStrictEqual(r.unverifiedItems.sort(), ['b', 'e']);
  // A branch reused by a later feature: an old merge belongs to neither the later feature nor twice.
  const first = feature('a');
  const later = feature('a');
  later.x.recs[0].at = T(10); // claimed after PR a merged at T(5)
  const r2 = m.compute({ features: { a1: first.x, a2: later.x }, prs: [first.pr], policy: POLICY });
  const by2 = Object.fromEntries(r2.perItem.map((i) => [i.slug, i]));
  assert.strictEqual(by2.a1.merged, true);
  assert.strictEqual(by2.a2.merged, false);
  assert.strictEqual(by2.a2.leadToMergeHours, null);
  assert.strictEqual(r2.merged, 1);
  // Without a valid policy every human approval counts as extra (fails closed).
  const noPol = m.compute({ features: { a: feature('a').x }, prs: [feature('a').pr], policy: null });
  assert.strictEqual(noPol.deflected, 0);
});
