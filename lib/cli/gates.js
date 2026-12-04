'use strict';
const tracker = require('../tracker');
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
  if (!gate) fail(`gate name required (${state.GATES.join(', ')}; bug lane: ${state.BUG_GATES.join(', ')})`);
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
    return { out, slug };
  });
  ctx.stdout.write(printed.out); // only once the request is saved
  tracker.emit(root, ctx, 'request', { slug: printed.slug, gate });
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
    const g = state.gateOf(st, slug, gate);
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
  tracker.emit(root, ctx, 'approve', { slug: done, gate });
  if (gate === 'release') tracker.emit(root, ctx, 'release', { slug: done });
}

const human = () => 'human';
const decideLabel = (d) => (d === human ? '' : ' by policy');

function approve(args, ctx) {
  return approveAs(args, ctx, human);
}

// The remote's default branch (<remote>/HEAD, else <remote>/main or <remote>/master); config remote, default origin.
const remoteOf = (root) => require('./git').readConfig(root).remote || 'origin';
function defaultRef(root) {
  const remote = remoteOf(root);
  try { return git(root, ['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`]).trim(); } catch { /* unset */ }
  for (const r of [`refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`]) {
    try { git(root, ['rev-parse', '--verify', '-q', r]); return r; } catch { /* next */ }
  }
  return null;
}

// The policy as it stands where the feature's start commit meets the remote default branch:
// only a policy that reached the shared, reviewed branch counts, so a policy committed
// locally (before or after `feature new`) grants nothing. It reads the remote-tracking ref as
// last fetched: approve-by-policy and the PR loop (lib/pr-loop.js) both fetch the default branch
// before they read this.
function basePolicy(root, f) {
  if (!f.startSha) fail('this feature has no recorded start commit; its gates are approved by a person');
  const ref = defaultRef(root);
  if (!ref) {
    const remote = remoteOf(root);
    fail(`no remote default branch (${remote}/HEAD, ${remote}/main or ${remote}/master): every gate is approved by a person`);
  }
  let commit;
  try { commit = git(root, ['merge-base', f.startSha, ref]).trim(); } catch {
    fail(`the feature's start commit shares no history with ${ref}: every gate is approved by a person`);
  }
  const tip = git(root, ['rev-parse', ref]).trim();
  return { p: policyAt(root, commit, ref), commit, tipP: policyAt(root, tip, ref) };
}

function policyAt(root, commit, ref) {
  let text;
  try { text = git(root, ['show', `${commit}:${policyLib.FILE}`]); } catch {
    fail(`no ${policyLib.FILE} on ${ref} at ${commit.slice(0, 12)}: every gate is approved by a person`);
  }
  try {
    return policyLib.parse(text);
  } catch (e) {
    fail(`${policyLib.FILE}@${commit.slice(0, 12)} is invalid: ${e.message}`);
  }
  return null;
}

// Tip of the feature branch: review and release verdicts are tied to the code reviewed.
function branchTip(root, f) {
  try { return git(root, ['rev-parse', '--verify', `refs/heads/${f.branch}^{commit}`]).trim(); } catch { return null; }
}

// approve-by-policy <gate>: only the runner calls it (H1 denies it to agents). It approves
// when the policy on the remote default branch (where the feature started) allows the gate at
// the feature's tier and the recorded review verdicts for this exact document are clean.
function approveByPolicy(args, ctx) {
  // The tip policy is read from <remote>/<default> as fetched now, as the PR loop reads it: a
  // stale copy could be looser than the shared branch. With no such ref, basePolicy refuses below.
  const root = requireRoot(ctx.cwd);
  const remote = remoteOf(root);
  const ref = defaultRef(root);
  if (ref && ref.startsWith(`refs/remotes/${remote}/`)) {
    const base = ref.slice(`refs/remotes/${remote}/`.length);
    const why = (ctx.fetch || require('../pr-loop').fetchBase)(root, base, remote); // ctx.fetch: test seam
    if (why) fail(`not approved by policy: git fetch ${remote} ${base} failed (${why}); the policy at the remote tip may be stale`);
  }
  return approveAs(args, ctx, (root, st, slug, gate) => {
    const f = st.features[slug];
    if (f.risk && f.risk.needsHuman) fail(`${f.risk.needsHuman}; a person approves the next gate`);
    // Both the policy where the feature started and the one at the remote tip must allow it,
    // so a policy tightened on the shared branch after the feature started applies at once.
    const { p, commit, tipP } = basePolicy(root, f);
    const tier = riskLib.effective(f.risk);
    const safe = p.safeServers.filter((n) => tipP.safeServers.includes(n));
    const deploy = policyLib.deployServers(root, safe).length > 0;
    for (const [pol, where] of [[p, 'where the feature started'], [tipP, 'at the tip of the remote default branch']]) {
      const ok = policyLib.mayApprove(pol, tier, gate, { deploy });
      if (!ok.ok) fail(`not approved by policy (${where}): ${ok.reason}`);
    }
    const why = verdict.blocker(root, slug, gate, f.gates[gate].hash, verdict.CODE_GATES.includes(gate) ? branchTip(root, f) : null);
    if (why) fail(`not approved by policy: ${why}`);
    return `policy:${policyLib.FILE}@${commit}`;
  });
}

// record-verdict <gate> --file <reviewer output> [--sha <reviewed commit>] [--reviewer <name>]: the runner stores the
// reviewer's own report for the document now awaiting approval. H1 denies it to agents.
function recordVerdict(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const gate = gateArg(pos);
  if (!flags.file || flags.file === true) fail('usage: record-verdict <gate> --file <reviewer output> [--sha <reviewed commit>] [--reviewer <name>]');
  let text;
  try { text = fs.readFileSync(path.resolve(ctx.cwd, flags.file), 'utf8'); } catch (e) { fail(`cannot read ${flags.file}: ${e.message}`); }
  requireState(root);
  const v = state.update(root, (st) => {
    const slug = resolveSlug(st, flags);
    const g = state.gateOf(st, slug, gate);
    if (g.status !== 'awaiting-approval') fail(`gate ${gate} is not awaiting approval (status: ${g.status})`);
    if (docHash(root, slug, gate) !== g.hash) fail(`${state.gateDoc(gate)} changed since approval was requested; run request again`);
    const f = st.features[slug];
    // A code verdict names the commit the reviewer saw; it must still be the branch tip.
    let codeSha = null;
    if (verdict.CODE_GATES.includes(gate)) {
      if (!flags.sha || flags.sha === true) fail(`record-verdict ${gate} needs --sha <the commit the reviewer reviewed>`);
      const tip = branchTip(root, f);
      if (!tip) fail(`no ${f.branch} branch: a code review verdict needs the reviewed commit`);
      let reviewed = null;
      try { reviewed = git(root, ['rev-parse', '--verify', `${flags.sha}^{commit}`]).trim(); } catch { /* unknown */ }
      if (reviewed !== tip) fail(`the reviewed commit ${flags.sha} is not the tip of ${f.branch} (${tip.slice(0, 12)}); review again`);
      codeSha = tip;
    }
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
  const done = state.update(root, (st) => {
    const slug = resolveSlug(st, flags);
    state.reject(st, slug, gate, pos.slice(1).join(' '));
    evidence.record(root, slug, st.features[slug], 'reject', { gate, reason: st.features[slug].gates[gate].reason });
    return { slug, reason: st.features[slug].gates[gate].reason };
  });
  ctx.stdout.write(`${done.slug}: ${gate} rejected\n`);
  tracker.emit(root, ctx, 'reject', { slug: done.slug, gate, reason: done.reason });
}

function reopen(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const gate = gateArg(pos);
  requireState(root);
  const slug = state.update(root, (st) => {
    const s = resolveSlug(st, flags);
    state.reopen(st, s, gate);
    evidence.record(root, s, st.features[s], 'reopen', { gate });
    return s;
  });
  ctx.stdout.write(`${slug}: ${gate} reopened; later gates marked stale where needed\n`);
  tracker.emit(root, ctx, 'reopen', { slug, gate });
}

module.exports = { request, approve, 'approve-by-policy': approveByPolicy, 'record-verdict': recordVerdict, reject, reopen };
// For the PR loop; not enumerable, since bin/playbook.js spreads this module into its commands.
Object.defineProperties(module.exports, { basePolicy: { value: basePolicy }, defaultRef: { value: defaultRef }, remoteOf: { value: remoteOf } });
