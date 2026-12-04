'use strict';
// Evidence ledger: one append-only, hash-chained JSONL file per feature in
// .playbook/evidence/<slug>.jsonl (always denied to agents). Each record carries the hash of
// the one before it, and the feature's state keeps the head, so an edit breaks the chain.
// A rewrite that recomputes every hash is caught only against an anchor kept outside the
// agent's reach (the runner posts `evidence head` as a PR or issue comment).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { stateDir } = require('./paths');

const GENESIS = 'sha256:' + '0'.repeat(64);
const GATES = ['intent', 'spec', 'plan', 'tasks', 'review', 'release'];
// The bug fast lane: intent, spec and plan collapse into one bug.md gate.
const BUG_GATES = ['bug', 'tasks', 'review', 'release'];
const gatesOf = (f) => (f && f.lane === 'bug' ? BUG_GATES : GATES);

const ledgerFile = (root, slug) => path.join(stateDir(root), 'evidence', `${slug}.jsonl`);
const exportFile = (root, slug) => path.join(root, 'docs', 'playbook', slug, 'evidence.jsonl');
const sha = (s) => 'sha256:' + crypto.createHash('sha256').update(s).digest('hex');
const hashOf = (rec) => { const { hash, ...rest } = rec; return sha(JSON.stringify(rest)); }; // eslint-disable-line no-unused-vars

function read(root, slug) {
  let text;
  try { text = fs.readFileSync(ledgerFile(root, slug), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return text.split('\n').filter((l) => l.trim()).map((l, i) => {
    try { return JSON.parse(l); } catch { return { badLine: i + 1 }; }
  });
}

// Records wait here until the state that points at them is written: state.update calls
// flush() after writing and discard() when the command fails, so a failed command leaves
// neither a transition nor a record.
let pending = [];

// Queues a record and moves the head kept in the feature's state. Call inside state.update
// (or before init writes the state), after the transition succeeded.
function record(root, slug, f, type, data = {}) {
  if (!f.evidence && type !== 'feature') snapshot(root, slug, f);
  const head = (f.evidence && f.evidence.head) || GENESIS;
  const seq = ((f.evidence && f.evidence.count) || 0) + 1;
  const rec = { seq, at: new Date().toISOString(), type, ...data, prev: head };
  rec.hash = hashOf(rec);
  pending.push({ file: ledgerFile(root, slug), line: JSON.stringify(rec) + '\n' });
  f.evidence = { ...(f.evidence || {}), head: rec.hash, count: seq };
  return rec;
}

function flush() {
  const out = pending;
  pending = [];
  for (const { file, line } of out) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line);
  }
}
function discard() { pending = []; }

// First record of a feature that existed before the ledger: its state as found.
function snapshot(root, slug, f) {
  f.evidence = { head: GENESIS, count: 0 };
  const gates = Object.fromEntries(gatesOf(f).map((g) => [g, { status: (f.gates[g] || {}).status || 'pending', hash_doc: (f.gates[g] || {}).hash || null }]));
  const merged = Object.fromEntries(Object.entries(f.tasks || {}).filter(([, t]) => t.status === 'done').map(([id, t]) => [id, t.sha || null]));
  const approvals = (f.approvals || []).map((a) => ({ gate: a.gate, hash_doc: a.hash, by: a.by, tier: a.tier, approvedAt: a.at }));
  const r = f.risk || {};
  record(root, slug, f, 'snapshot', { gates, approvals, merged, risk: { floor: r.floor || null, proposed: r.proposed || null, kind: r.kind || null } });
}

// Records a tier computation only when the stored risk changed since the last one.
function recordTier(root, slug, f) {
  const r = f.risk || {};
  const now = { floor: r.floor || 'L0', proposed: r.proposed || null, kind: r.kind || null, controls: !!r.controls };
  const key = JSON.stringify(now);
  if (f.evidence && f.evidence.tierKey === key) return null;
  const rec = record(root, slug, f, 'tier', { ...now, reasons: r.reasons || [] });
  f.evidence.tierKey = key;
  return rec;
}

// Replays the gate records and compares them with the state. Returns a list of problems.
function verify(root, slug, f, { anchor } = {}) {
  const errs = [];
  const recs = read(root, slug);
  if (!recs.length) return [`${slug}: no evidence ledger (features created before it have none)`];
  let prev = GENESIS;
  recs.forEach((r, i) => {
    if (r.badLine) { errs.push(`record on line ${r.badLine} is not JSON`); return; }
    if (r.seq !== i + 1) errs.push(`record ${i + 1} has seq ${r.seq}`);
    if (r.prev !== prev) errs.push(`record ${i + 1} does not follow record ${i} (prev hash differs)`);
    if (r.hash !== hashOf(r)) errs.push(`record ${i + 1} was changed after it was written (hash differs)`);
    prev = r.hash;
  });
  const head = (f.evidence && f.evidence.head) || null;
  if (head !== prev) errs.push(`ledger head ${prev} does not match the head in state (${head})`);
  if (anchor !== undefined) {
    const parts = String(anchor).trim().split(/\s+/).filter(Boolean);
    if (!parts.length || parts.length > 2) return [...errs, `anchor "${anchor}" is not "<count> <hash>"`];
    const [seqPart, hashPart] = parts.length === 2 ? parts : [null, parts[0]];
    const hit = recs.find((r) => r.hash === hashPart);
    if (!hit) errs.push(`anchor ${hashPart} is not in the ledger: the chain was rewritten`);
    else if (seqPart && String(hit.seq) !== seqPart) errs.push(`anchor ${anchor} points at record ${hit.seq}`);
  }
  if (errs.length) return errs;

  // Every transition in the state needs a record: replay the gates and the approvals.
  const GATES = gatesOf(f);
  const gates = Object.fromEntries(GATES.map((g) => [g, { status: 'pending', hash: null }]));
  const approvals = [];
  const merged = {};
  let tier = null;
  for (const r of recs) {
    const g = gates[r.gate];
    if (r.type === 'snapshot') {
      if (r.seq !== 1) { errs.push(`record ${r.seq} is a snapshot; only the first record may be`); continue; }
      for (const gate of GATES) Object.assign(gates[gate], { status: r.gates[gate].status, hash: r.gates[gate].hash_doc });
      approvals.push(...r.approvals);
      Object.assign(merged, r.merged);
      if (r.risk.floor || r.risk.proposed || r.risk.kind) tier = r.risk;
    } else if (r.type === 'request') Object.assign(g, { status: 'awaiting-approval', hash: r.hash_doc });
    else if (r.type === 'approve') { Object.assign(g, { status: 'approved', hash: r.hash_doc }); approvals.push(r); }
    else if (r.type === 'reject') g.status = 'rejected';
    else if (r.type === 'reopen') {
      g.status = 'pending';
      for (const later of GATES.slice(GATES.indexOf(r.gate) + 1)) {
        if (['approved', 'awaiting-approval'].includes(gates[later].status)) gates[later].status = 'stale';
      }
    } else if (r.type === 'merge') merged[r.task] = r.sha;
    else if (r.type === 'tier') tier = r;
  }
  for (const gate of GATES) {
    const s = f.gates[gate] || {};
    if (s.status !== gates[gate].status) {
      errs.push(`gate ${gate} is ${s.status} in state but ${gates[gate].status} in the ledger`);
    } else if (s.status !== 'pending' && s.status !== 'stale' && s.hash !== gates[gate].hash) {
      errs.push(`gate ${gate} document hash in state has no record`);
    }
  }
  const fa = f.approvals || [];
  if (fa.length !== approvals.length) errs.push(`${fa.length} approvals in state, ${approvals.length} in the ledger`);
  fa.forEach((a, i) => {
    const r = approvals[i];
    if (r && (r.gate !== a.gate || r.hash_doc !== a.hash || r.by !== a.by || r.approvedAt !== a.at || (r.tier || null) !== (a.tier || null))) {
      errs.push(`approval ${i + 1} (${a.gate}) does not match its record`);
    }
  });
  for (const [id, t] of Object.entries(f.tasks || {})) {
    if (t.status !== 'done') continue;
    if (!(id in merged)) errs.push(`task ${id} is done with no merge record`);
    else if ((merged[id] || null) !== (t.sha || null)) errs.push(`task ${id} sha ${t.sha} in state does not match its merge record`);
  }
  const r = f.risk || {};
  if ((r.floor || r.kind || r.proposed) && (!tier || (tier.floor || 'L0') !== (r.floor || 'L0') || (tier.proposed || null) !== (r.proposed || null) || (tier.kind || null) !== (r.kind || null))) {
    errs.push(`risk ${r.floor || 'L0'}/${r.proposed || 'none'}/${r.kind || 'no kind'} in state has no tier record`);
  }
  return errs;
}

// Read-only copy beside the feature's documents, made when release is approved.
function exportLedger(root, slug) {
  const to = exportFile(root, slug);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try { fs.chmodSync(to, 0o644); } catch { /* first export */ }
  fs.copyFileSync(ledgerFile(root, slug), to);
  fs.chmodSync(to, 0o444);
  return to;
}

// Short Markdown summary for a pull request body.
function summary(root, slug, f) {
  const recs = read(root, slug);
  const count = (t) => recs.filter((r) => r.type === t).length;
  const lines = [
    '## Evidence',
    '',
    `- Ledger: ${recs.length} records, head \`${(f.evidence && f.evidence.head) || 'none'}\``,
    `- Risk: ${(f.risk && f.risk.floor) || 'L0'} floor, ${(f.risk && f.risk.proposed) || 'none'} proposed${f.risk && f.risk.controls ? ', touches control paths' : ''}`,
    `- Approvals: ${(f.approvals || []).map((a) => `${a.gate} by ${a.by}${a.tier ? ` at ${a.tier}` : ''}`).join(', ') || 'none'}`,
    `- Proof runs: ${count('proof')} (${recs.filter((r) => r.type === 'proof' && r.exit !== 0).length} failing, ${recs.filter((r) => r.type === 'proof' && r.red).length} recorded red); merges: ${count('merge')}; rejections: ${count('reject')}`,
  ];
  return lines.join('\n') + '\n';
}

module.exports = { GATES, BUG_GATES, gatesOf, GENESIS, flush, discard, ledgerFile, exportFile, read, record, recordTier, verify, exportLedger, summary, hashOf };
