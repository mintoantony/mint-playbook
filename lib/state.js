'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readJson, writeJsonAtomic, withLock } = require('./store');
const { stateDir } = require('./paths');
const risk = require('./risk');
const evidence = require('./evidence');

const { GATES, BUG_GATES, gatesOf } = evidence;
const DOCS = {
  intent: 'intent.md', spec: 'spec.md', plan: 'plan.md', tasks: 'tasks.md',
  review: 'review-report.md', release: 'release-notes.md', bug: 'bug.md',
};
const STAGE = {
  intent: 'plan', spec: 'design', plan: 'build', tasks: 'build', build: 'build',
  review: 'deploy', release: 'deploy', done: 'maintain', bug: 'plan',
};
const WRITE = {
  intent: 'write-intent', spec: 'write-spec', plan: 'write-plan', tasks: 'split-tasks',
  release: 'write-release', bug: 'write-bug',
};

function gateDoc(gate) {
  if (!DOCS[gate]) throw new Error(`unknown gate ${gate} (expected one of ${GATES.concat('bug').join(', ')})`);
  return DOCS[gate];
}

function stateFile(mainRoot) {
  return path.join(stateDir(mainRoot), 'state.json');
}

function load(mainRoot) {
  return readJson(stateFile(mainRoot), null);
}

// fn must be synchronous; it mutates the state in place.
function update(mainRoot, fn) {
  const file = stateFile(mainRoot);
  return withLock(file, () => {
    const st = readJson(file, null);
    let out;
    try {
      out = fn(st);
      writeJsonAtomic(file, st);
    } catch (e) {
      evidence.discard();
      throw e;
    }
    evidence.flush(); // the records follow the state that points at them
    return out;
  });
}

function hashFile(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return 'sha256:' + crypto.createHash('sha256').update(text).digest('hex');
}

// branch: the feature branch from the git conventions in config (lib/git.js branchName).
// lane 'bug': the bug fast lane (bug, tasks, review, release); otherwise the full lane.
function newFeature(slug, title, branch, lane) {
  const gates = {};
  for (const name of lane === 'bug' ? BUG_GATES : GATES) {
    gates[name] = { status: 'pending', hash: null, requestedAt: null, approvedAt: null, reason: null };
  }
  return {
    ...(lane === 'bug' ? { lane } : {}),
    title: title || slug,
    branch: branch || `playbook/${slug}`,
    createdAt: new Date().toISOString(),
    gates,
    tasks: {},
    extraTasks: [],
    baseline: null,
    approvals: [],
  };
}

function feature(st, slug) {
  const f = st && st.features && st.features[slug];
  if (!f) throw new Error(`unknown feature ${slug}`);
  return f;
}

function gateOf(st, slug, gate) {
  gateDoc(gate);
  const f = feature(st, slug);
  if (!gatesOf(f).includes(gate)) throw new Error(`feature ${slug} has no ${gate} gate (its gates: ${gatesOf(f).join(', ')})`);
  return f.gates[gate];
}

function request(st, slug, gate, hash) {
  const f = feature(st, slug);
  const g = gateOf(st, slug, gate);
  const GATES = gatesOf(f);
  for (const earlier of GATES.slice(0, GATES.indexOf(gate))) {
    if (f.gates[earlier].status !== 'approved') throw new Error(`gate ${earlier} must be approved first`);
  }
  if (g.status === 'approved') throw new Error(`gate ${gate} is already approved; use reopen first`);
  const h = typeof hash === 'function' ? hash() : hash; // lazy: ordering errors win over missing-doc errors
  g.status = 'awaiting-approval';
  g.hash = h;
  g.requestedAt = new Date().toISOString();
  g.approvedAt = null;
  g.reason = null;
}

function requireAwaiting(g, gate) {
  if (g.status !== 'awaiting-approval') {
    throw new Error(`gate ${gate} is not awaiting approval (status: ${g.status})`);
  }
}

function approve(st, slug, gate, hash, by = 'human') {
  const f = feature(st, slug);
  const g = gateOf(st, slug, gate);
  requireAwaiting(g, gate);
  if (g.hash !== hash) throw new Error(`${gateDoc(gate)} changed since approval was requested; run request again`);
  // Approval is at the tier stored now; a person's approval clears any "risk rose" flag
  // (a policy never approves while it is set).
  const tier = risk.effective(f.risk);
  const entry = { gate, hash, at: new Date().toISOString(), by, tier };
  f.risk = { ...(f.risk || {}), approvedTier: tier, needsHuman: null };
  g.status = 'approved';
  g.approvedAt = entry.at;
  g.reason = null;
  f.approvals.push(entry);
  f.parked = null; // a decision on a gate un-parks the feature for the next headless run
  return entry;
}

function reject(st, slug, gate, reason) {
  const g = gateOf(st, slug, gate);
  requireAwaiting(g, gate);
  if (!reason || !String(reason).trim()) throw new Error('a reason is required to reject a gate');
  g.status = 'rejected';
  g.reason = String(reason).trim();
  feature(st, slug).parked = null;
}

function reopen(st, slug, gate) {
  const f = feature(st, slug);
  const g = gateOf(st, slug, gate);
  if (g.status !== 'approved' && g.status !== 'stale') {
    throw new Error(`gate ${gate} cannot be reopened (status: ${g.status})`);
  }
  g.status = 'pending';
  g.approvedAt = null;
  f.parked = null;
  const GATES = gatesOf(f);
  for (const later of GATES.slice(GATES.indexOf(gate) + 1)) {
    const lg = f.gates[later];
    if (lg.status === 'approved' || lg.status === 'awaiting-approval') lg.status = 'stale';
  }
}

function tasksDone(f) {
  const tasks = Object.values(f.tasks || {});
  return tasks.length > 0 && tasks.every((t) => t && t.status === 'done');
}

// In flight: some gate not approved, or some task not done (spec: post-done policy).
function inFlight(f) {
  return gatesOf(f).some((n) => f.gates[n].status !== 'approved')
    || Object.values(f.tasks || {}).some((t) => !t || t.status !== 'done');
}

function currentStep(st, slug) {
  const f = feature(st, slug);
  const gate = gatesOf(f).find((n) => f.gates[n].status !== 'approved');
  if (!gate) {
    // Fix tasks added after release (CI failures, review comments on the PR) are built first.
    if (Object.values(f.tasks || {}).some((t) => !t || t.status !== 'done')) return { stage: STAGE.build, gate: null, action: 'build' };
    return { stage: STAGE.done, gate: null, action: 'done' };
  }
  const g = f.gates[gate];
  if (g.status === 'awaiting-approval') return { stage: STAGE[gate], gate, action: 'await-approval' };
  if (gate === 'review') {
    // A rejected review whose reason became fix tasks goes back to build first.
    const reason = g.status === 'rejected' ? { reason: g.reason } : {};
    if (!tasksDone(f)) return { stage: STAGE.build, gate, action: 'build', ...reason };
    if (g.status === 'rejected') return { stage: STAGE.review, gate, action: 'rework', ...reason };
    return { stage: STAGE.review, gate, action: 'write-review' };
  }
  if (g.status === 'rejected') return { stage: STAGE[gate], gate, action: 'rework', reason: g.reason };
  return { stage: STAGE[gate], gate, action: WRITE[gate] };
}

module.exports = {
  GATES, BUG_GATES, gatesOf, gateOf, gateDoc, stateFile, load, update, hashFile, newFeature,
  request, approve, reject, reopen, currentStep, inFlight,
};
