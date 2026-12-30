'use strict';
const fs = require('node:fs');
const path = require('node:path');
const state = require('../state');
const evidence = require('../evidence');
const { rel, stateDir, featureDir } = require('../paths');
const { readJson, writeJsonAtomic } = require('../store');
const { branchName } = require('../git');
const { fail, parseArgs, validSlug, requireRoot, requireState, resolveSlug } = require('./common');
const { headSha } = require('./risk');
const risk = require('../risk');
const headless = require('../headless');

// The new feature's branch. It must be a new branch: never the branch you are on (the base the
// build forks from) or any existing branch, or tasks would be merged into it.
// key: the tracker issue the work starts from (--key PROJ-123 or 42), for branchTemplate's {key}.
function featureBranch(root, slug, st, key) {
  if (key !== undefined && !/^([A-Za-z][A-Za-z0-9_]*-\d+|\d+)$/.test(key)) fail(`--key must be a tracker key such as PROJ-123 or 42 (got "${key === true ? '' : key}")`);
  const name = branchName(readJson(path.join(stateDir(root), 'config.json'), {}), slug, key || '');
  const { git } = require('./git');
  if (name === git(root, ['branch', '--show-current']).out) fail(`the feature branch ${name} is the branch you are on; it must be a new branch (check branchPrefix and branchTemplate)`);
  if (git(root, ['rev-parse', '-q', '--verify', `refs/heads/${name}`]).ok) fail(`branch ${name} already exists; the feature branch must be a new branch (pick another slug, or check branchPrefix and branchTemplate)`);
  const other = st && Object.keys(st.features || {}).find((k) => st.features[k].branch === name);
  if (other) fail(`feature ${other} already uses branch ${name}`);
  return name;
}

const DEFAULT_CONFIG = {
  concurrency: 3, setup: null, test: null, lint: null, format: null, testReport: null, protected: [],
};

function ensureGitignore(root) {
  const file = path.join(root, '.gitignore');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (text.split(/\r?\n/).some((l) => l.trim() === '.playbook/')) return;
  const sep = text && !text.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(file, `${text}${sep}.playbook/\n`);
}

function init(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const slug = validSlug(pos[0]);
  if (fs.existsSync(state.stateFile(root))) fail('already initialised; use feature new');
  if (fs.existsSync(evidence.ledgerFile(root, slug))) fail(`an evidence ledger for ${slug} already exists`);
  const wcag = flags.wcag === undefined ? undefined : require('./config').parseValue('wcagTests', flags.wcag);
  const st = {
    version: 1,
    activeFeature: slug,
    features: { [slug]: { ...state.newFeature(slug, flags.title, featureBranch(root, slug, null, flags.key), flags.bug && 'bug'), startSha: headSha(root) } },
  };
  evidence.record(root, slug, st.features[slug], 'feature', { title: st.features[slug].title, startSha: st.features[slug].startSha, ...(flags.bug ? { lane: 'bug' } : {}) });
  try { writeJsonAtomic(state.stateFile(root), st); } catch (e) { evidence.discard(); throw e; }
  evidence.flush();
  const cfg = path.join(stateDir(root), 'config.json');
  if (wcag !== undefined) {
    writeJsonAtomic(cfg, { ...DEFAULT_CONFIG, ...readJson(cfg, {}), wcagTests: wcag });
  } else if (!fs.existsSync(cfg)) writeJsonAtomic(cfg, DEFAULT_CONFIG);
  ensureGitignore(root);
  ctx.stdout.write(`initialised playbook; active feature ${slug}\n`);
}

function status(args, ctx) {
  const { flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const st = requireState(root);
  const slug = resolveSlug(st, flags);
  const f = st.features[slug];
  if (flags.json) {
    ctx.stdout.write(JSON.stringify(f, null, 2) + '\n');
    return;
  }
  const counts = {};
  for (const t of Object.values(f.tasks)) counts[t.status] = (counts[t.status] || 0) + 1;
  const total = Object.keys(f.tasks).length;
  const detail = Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ');
  const lines = [`feature: ${slug} (${f.title})`, `branch: ${f.branch}`, 'gates:'];
  if (f.lane) lines.push(`lane: ${f.lane}`);
  for (const g of state.gatesOf(f)) lines.push(`  ${g.padEnd(8)}${f.gates[g].status}`);
  lines.push(`tasks: ${total}${detail ? ` (${detail})` : ''}`);
  lines.push(`risk: ${risk.effective(f.risk)}${f.risk && f.risk.needsHuman ? ` (needs a person: ${f.risk.needsHuman})` : ''}`);
  if (f.parked) lines.push(`needs a person (parked): ${f.parked.reason.split('\n')[0]} (see docs/playbook/${slug}/questions.md)`);
  const rn = headless.runner(root);
  if (rn) lines.push(`headless runner: ${rn.run || 'unnamed'} since ${rn.at}`);
  const stopReason = headless.stopped(root);
  if (stopReason) lines.push(`STOP: ${stopReason} (delete .playbook/STOP to let runners continue)`);
  const parked = headless.parked(root).length;
  if (parked) lines.push(`parked: ${parked} (see .playbook/parked.jsonl)`);
  ctx.stdout.write(lines.join('\n') + '\n');
}

// stop [reason]: the kill switch. Every headless runner halts at its next step. Anyone may
// set it; only a person removes it (agents are denied .playbook/).
function stop(args, ctx) {
  const root = requireRoot(ctx.cwd);
  const reason = parseArgs(args).pos.join(' ').trim();
  headless.stop(root, reason);
  ctx.stdout.write(`STOP set: every headless runner halts at its next step. Delete ${rel(headless.stopFile(root), root)} to resume.\n`);
}

function next(args, ctx) {
  const { flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const st = requireState(root);
  const slug = resolveSlug(st, flags);
  const step = state.currentStep(st, slug, root);
  const doc = step.gate ? rel(path.join(featureDir(root, slug), state.gateDoc(step.gate)), root) : null;
  const out = { feature: slug, stage: step.stage, gate: step.gate, action: step.action, doc };
  if (step.reason) out.reason = step.reason;
  const needsHuman = st.features[slug].risk && st.features[slug].risk.needsHuman;
  if (needsHuman) out.needsHuman = needsHuman;
  if (flags.json) {
    ctx.stdout.write(JSON.stringify(out) + '\n');
    return;
  }
  let line = `${slug}: ${step.action}`;
  if (step.gate) line += ` (gate ${step.gate}, stage ${step.stage}, doc ${doc})`;
  if (step.reason) line += `\nreason: ${step.reason}`;
  if (needsHuman) line += `\nneeds a person: ${needsHuman}`;
  ctx.stdout.write(line + '\n');
}

function featureCmd(args, ctx) {
  const sub = args[0];
  const { pos, flags } = parseArgs(args.slice(1));
  const root = requireRoot(ctx.cwd);
  requireState(root);
  if (sub === 'new') {
    const slug = validSlug(pos[0]);
    state.update(root, (st) => {
      if (st.features[slug]) fail(`feature ${slug} already exists`);
      st.features[slug] = { ...state.newFeature(slug, flags.title, featureBranch(root, slug, st, flags.key), flags.bug && 'bug'), startSha: headSha(root) };
      if (fs.existsSync(evidence.ledgerFile(root, slug))) fail(`an evidence ledger for ${slug} already exists`);
      evidence.record(root, slug, st.features[slug], 'feature', { title: st.features[slug].title, startSha: st.features[slug].startSha, ...(flags.bug ? { lane: 'bug' } : {}) });
      st.activeFeature = slug;
    });
    ctx.stdout.write(`feature ${slug} created and active\n`);
  } else if (sub === 'use' && flags.none) {
    // No active feature: the gate rules stop applying (post-done policy).
    state.update(root, (st) => { st.activeFeature = null; });
    ctx.stdout.write('no active feature; gate rules are off until feature use <slug> or feature new\n');
  } else if (sub === 'use') {
    const slug = pos[0];
    state.update(root, (st) => {
      if (!slug || !st.features[slug]) fail(`unknown feature ${slug}`);
      st.activeFeature = slug;
    });
    ctx.stdout.write(`active feature ${slug}\n`);
  } else {
    fail('usage: feature new <slug> --title <t> [--bug] [--key <issue>] | feature use <slug> | feature use --none');
  }
}

module.exports = { init, status, next, feature: featureCmd, stop };
