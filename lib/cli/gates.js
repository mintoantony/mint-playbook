'use strict';
const fs = require('node:fs');
const path = require('node:path');
const state = require('../state');
const { rel, stateDir } = require('../paths');
const { writeJsonAtomic } = require('../store');
const { fail, parseArgs, requireRoot, requireState, resolveSlug, docPath } = require('./common');
const riskLib = require('../risk');
const evidence = require('../evidence');
const { refresh } = require('./risk');
const policyLib = require('../policy');
const verdict = require('../verdict');
const { execFileSync } = require('node:child_process');

const git = (root, a) => execFileSync('git', a, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

function gateArg(pos) {
  const gate = pos[0];
  if (!gate) fail(`gate name required (${state.GATES.join(', ')})`);
  state.gateDoc(gate); // validates
  return gate;
}

// Hash of the gate's document; errors when it does not exist.
function docHash(root, slug, gate) {
  const p = docPath(root, slug, gate);
  if (!fs.existsSync(p)) fail(`${state.gateDoc(gate)} not found at ${rel(p, root)}`);
  return state.hashFile(p);
}

function request(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const gate = gateArg(pos);
  requireState(root);
  const printed = state.update(root, (st) => {
    const slug = resolveSlug(st, flags);
    state.request(st, slug, gate, () => docHash(root, slug, gate));
    evidence.record(root, slug, st.features[slug], 'request', { gate, hash_doc: st.features[slug].gates[gate].hash });
    // Review and release see the real diff: recompute the risk tier against it.
    let out = `${slug}: ${gate} awaiting approval\n`;
    if (gate === 'review' || gate === 'release') {
      const r = refresh(root, st.features[slug], true, slug);
      r.requestedTier = riskLib.effective(r);
      out += `risk: ${r.requestedTier}\n`;
      if (r.needsHuman) out += `${r.needsHuman}\n`;
    }
    return out;
  });
  ctx.stdout.write(printed); // only once the request is saved
}

// Shared by approve (a person) and approve-by-policy (the runner). decide returns the
// approver ("human" or "policy:<file>@<commit>") or fails.
function approveAs(args, ctx, decide) {
  const { pos, flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const gate = gateArg(pos);
  requireState(root);
  const done = state.update(root, (st) => {
    const slug = resolveSlug(st, flags);
    const g = st.features[slug].gates[gate];
    if (g.status !== 'awaiting-approval') {
      fail(`gate ${gate} is not awaiting approval (status: ${g.status})`);
    }
    // The person must approve the diff as it is now, not as it was at the request.
    if (gate === 'review' || gate === 'release') {
      const f = st.features[slug];
      const asked = (f.risk && f.risk.requestedTier) || 'L0';
      const now = riskLib.effective(refresh(root, f, true, slug));
      if (riskLib.rank(now) > riskLib.rank(asked)) {
        fail(`risk rose from ${asked} to ${now} since ${gate} was requested; run request ${gate} again`);
      }
    }
    const by = decide(root, st, slug, gate);
    const entry = state.approve(st, slug, gate, docHash(root, slug, gate), by);
    writeJsonAtomic(path.join(stateDir(root), 'approvals', `${slug}-${gate}.json`), { feature: slug, ...entry });
    const f = st.features[slug];
    evidence.record(root, slug, f, 'approve', { gate, hash_doc: entry.hash, by: entry.by, tier: entry.tier, approvedAt: entry.at });
    return slug;
  });
  ctx.stdout.write(`${done}: ${gate} approved${decideLabel(decide)}\n`);
  // After the state and its records are written, so the copy holds the approval.
  if (gate === 'release') ctx.stdout.write(`evidence exported to ${rel(evidence.exportLedger(root, done), root)}\n`);
}

const human = () => 'human';
const decideLabel = (d) => (d === human ? '' : ' by policy');

function approve(args, ctx) {
  return approveAs(args, ctx, human);
}

// The policy as committed at the commit the feature started from (recorded in state when the
// feature was created, out of the agent's reach). A policy changed on the feature branch
// itself never grants anything to that feature.
function startPolicy(root, f) {
  if (!f.startSha) fail(`this feature has no recorded start commit; its gates are approved by a person`);
  let text;
  try { text = git(root, ['show', `${f.startSha}:${policyLib.FILE}`]); } catch {
    fail(`no ${policyLib.FILE} at the feature's start commit ${f.startSha.slice(0, 12)}: every gate is approved by a person`);
  }
  try {
    return { p: policyLib.parse(text), commit: f.startSha };
  } catch (e) {
    fail(`${policyLib.FILE}@${f.startSha.slice(0, 12)} is invalid: ${e.message}`);
  }
  return null;
}

// Tip of the feature branch: review and release verdicts are tied to the code reviewed.
function branchTip(root, f) {
  try { return git(root, ['rev-parse', '--verify', `refs/heads/${f.branch}^{commit}`]).trim(); } catch { return null; }
}

// approve-by-policy <gate>: only the runner calls it (H1 denies it to agents). It approves
// when the policy at the feature's start commit allows the gate at the feature's tier and the recorded review
// verdict for this exact document is clean.
function approveByPolicy(args, ctx) {
  return approveAs(args, ctx, (root, st, slug, gate) => {
    const f = st.features[slug];
    if (f.risk && f.risk.needsHuman) fail(`${f.risk.needsHuman}; a person approves the next gate`);
    const { p, commit } = startPolicy(root, f);
    const tier = riskLib.effective(f.risk);
    const deploy = policyLib.deployServers(root, p.safeServers).length > 0;
    const ok = policyLib.mayApprove(p, tier, gate, { deploy });
    if (!ok.ok) fail(`not approved by policy: ${ok.reason}`);
    const why = verdict.blocker(root, slug, gate, f.gates[gate].hash, verdict.CODE_GATES.includes(gate) ? branchTip(root, f) : null);
    if (why) fail(`not approved by policy: ${why}`);
    return `policy:${policyLib.FILE}@${commit}`;
  });
}

// record-verdict <gate> --file <reviewer output> [--reviewer <name>]: the runner stores the
// reviewer's own report for the document now awaiting approval. H1 denies it to agents.
function recordVerdict(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const gate = gateArg(pos);
  if (!flags.file || flags.file === true) fail('usage: record-verdict <gate> --file <reviewer output> [--reviewer <name>]');
  let text;
  try { text = fs.readFileSync(path.resolve(ctx.cwd, flags.file), 'utf8'); } catch (e) { fail(`cannot read ${flags.file}: ${e.message}`); }
  requireState(root);
  const v = state.update(root, (st) => {
    const slug = resolveSlug(st, flags);
    const g = st.features[slug].gates[gate];
    if (g.status !== 'awaiting-approval') fail(`gate ${gate} is not awaiting approval (status: ${g.status})`);
    if (docHash(root, slug, gate) !== g.hash) fail(`${state.gateDoc(gate)} changed since approval was requested; run request again`);
    const f = st.features[slug];
    const codeSha = verdict.CODE_GATES.includes(gate) ? branchTip(root, f) : null;
    if (verdict.CODE_GATES.includes(gate) && !codeSha) fail(`no ${f.branch} branch: a code review verdict needs the reviewed commit`);
    const out = verdict.record(root, slug, gate, g.hash, codeSha, text, flags.reviewer);
    if (!out.format) fail('unrecognised report: it must start with "Verdict:", "Reviewer report:" or "Security report:"');
    evidence.record(root, slug, st.features[slug], 'verdict', {
      gate, hash_doc: g.hash, codeSha, format: out.format, clean: out.clean, critical: out.critical, important: out.important, needsUser: out.needsUser,
    });
    return out;
  });
  ctx.stdout.write(`verdict for ${gate}: ${v.clean ? 'clean' : 'not clean'} (${v.format})\n`);
}

function reject(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const gate = gateArg(pos);
  requireState(root);
  state.update(root, (st) => {
    const slug = resolveSlug(st, flags);
    state.reject(st, slug, gate, pos.slice(1).join(' '));
    evidence.record(root, slug, st.features[slug], 'reject', { gate, reason: st.features[slug].gates[gate].reason });
    ctx.stdout.write(`${slug}: ${gate} rejected\n`);
  });
}

function reopen(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const gate = gateArg(pos);
  requireState(root);
  state.update(root, (st) => {
    const slug = resolveSlug(st, flags);
    state.reopen(st, slug, gate);
    evidence.record(root, slug, st.features[slug], 'reopen', { gate });
    ctx.stdout.write(`${slug}: ${gate} reopened; later gates marked stale where needed\n`);
  });
}

module.exports = { request, approve, 'approve-by-policy': approveByPolicy, 'record-verdict': recordVerdict, reject, reopen };
