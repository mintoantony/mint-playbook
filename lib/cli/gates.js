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

function approve(args, ctx) {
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
    const entry = state.approve(st, slug, gate, docHash(root, slug, gate));
    writeJsonAtomic(path.join(stateDir(root), 'approvals', `${slug}-${gate}.json`), { feature: slug, ...entry });
    const f = st.features[slug];
    evidence.record(root, slug, f, 'approve', { gate, hash_doc: entry.hash, by: entry.by, tier: entry.tier, approvedAt: entry.at });
    ctx.stdout.write(`${slug}: ${gate} approved\n`);
    return slug;
  });
  // After the state and its records are written, so the copy holds the approval.
  if (gate === 'release') ctx.stdout.write(`evidence exported to ${rel(evidence.exportLedger(root, done), root)}\n`);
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

module.exports = { request, approve, reject, reopen };
