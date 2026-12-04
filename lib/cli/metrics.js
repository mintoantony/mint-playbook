'use strict';
const fs = require('node:fs');
const path = require('node:path');
const m = require('../metrics');
const pol = require('../policy');
const state = require('../state');
const evidence = require('../evidence');
const { readJson, writeJsonAtomic } = require('../store');
const { fail, parseArgs, requireRoot } = require('./common');

const baselineFile = (root) => path.join(root, 'docs', 'playbook', 'metrics-baseline.json');

function sinceOf(flags) {
  if (flags.since === undefined) return null;
  const t = Date.parse(flags.since);
  if (Number.isNaN(t)) fail(`--since must be a date (got "${flags.since}")`);
  return new Date(t).toISOString();
}

// metrics [--since <date>] [--json] | metrics baseline [--since <date>]
function metrics(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const since = sinceOf(flags);
  const prs = ctx.github !== undefined ? ctx.github : m.mergedPrs(root, ctx.stderr); // test seam
  if (pos[0] === 'baseline') {
    if (!prs) fail('gh could not list merged pull requests; the baseline needs them');
    const b = m.baselineOf(prs, since);
    fs.mkdirSync(path.dirname(baselineFile(root)), { recursive: true });
    writeJsonAtomic(baselineFile(root), b);
    ctx.stdout.write(`baseline recorded from ${b.prs} merged PRs in docs/playbook/metrics-baseline.json: lead ${b.leadHours} h, human touches ${b.humanTouchesPerItem} per item\n`);
    return 0;
  }
  if (pos.length) fail('usage: metrics [--since <date>] [--json] | metrics baseline [--since <date>]');
  const st = state.load(root) || { features: {} };
  const features = {};
  for (const [slug, f] of Object.entries(st.features)) {
    // A ledger whose hash chain does not verify feeds no figures.
    features[slug] = { f, recs: evidence.read(root, slug).filter((r) => !r.badLine), parks: m.parksOf(root, slug), verified: evidence.verify(root, slug, f).length === 0 };
  }
  const { policy, error } = pol.load(root);
  const report = m.compute({ features, prs, policy: error ? null : policy, baseline: readJson(baselineFile(root), null), since });
  ctx.stdout.write(flags.json ? JSON.stringify(report, null, 2) + '\n' : m.markdown(report));
  return 0;
}

module.exports = { metrics };
