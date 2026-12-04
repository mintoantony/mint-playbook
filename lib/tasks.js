'use strict';
// Pure task logic: parsing tasks.md, validation, waves. No fs, no git.
const yaml = require('./yaml-lite');
const { match, caseInsensitiveFs } = require('./glob');

const LIST_FIELDS = ['covers', 'depends_on', 'owns', 'shared', 'tests'];

function listOf(v) {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v.map(String);
  return null;
}

// Returns {tasks, errors}. Error lines are 1-based lines in the md file.
function parse(md) {
  const lines = String(md).split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*```ya?ml\s*$/.test(l));
  if (start < 0) return { tasks: [], errors: [{ line: 1, msg: 'no yaml task block found' }] };
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*```\s*$/.test(lines[i])) { end = i; break; }
  }
  if (end < 0) return { tasks: [], errors: [{ line: start + 1, msg: 'unterminated yaml block' }] };
  const body = lines.slice(start + 1, end);
  const offset = start + 1; // yaml line n is file line offset + n

  let items;
  try {
    items = yaml.parse(body.join('\n'));
  } catch (e) {
    if (e && e.name === 'YamlError') {
      return { tasks: [], errors: [{ line: offset + e.line, msg: e.message.replace(/^line \d+: /, '') }] };
    }
    throw e;
  }
  if (!Array.isArray(items)) {
    return { tasks: [], errors: [{ line: offset + 1, msg: 'yaml task block must be a list' }] };
  }
  // Start line of each top-level list entry, in order.
  const starts = [];
  body.forEach((l, i) => { if (/^-(\s|$)/.test(l)) starts.push(offset + i + 1); });

  const tasks = [];
  const errors = [];
  items.forEach((it, idx) => {
    const line = starts[idx] || offset + 1;
    if (!it || typeof it !== 'object' || Array.isArray(it)) {
      errors.push({ line, msg: 'task entry must be a map with id, title, covers, depends_on, owns, proof' });
      return;
    }
    if (it.id === undefined || it.id === null || String(it.id).trim() === '') {
      errors.push({ line, msg: 'task entry is missing "id"' });
      return;
    }
    const t = {
      id: String(it.id).trim(),
      title: it.title === undefined || it.title === null ? '' : String(it.title),
      covers: [], depends_on: [], owns: [], shared: [], tests: [],
      proof: it.proof === undefined || it.proof === null || it.proof === '' ? null : String(it.proof),
      kind: it.kind ? String(it.kind) : 'task',
      line,
    };
    for (const f of LIST_FIELDS) {
      const l = listOf(it[f]);
      if (l === null) {
        if (typeof it[f] === 'string') t[f] = [it[f]];
        else errors.push({ line, msg: `task ${t.id}: "${f}" must be a list` });
      } else t[f] = l;
    }
    tasks.push(t);
  });
  return { tasks, errors };
}

function requirementIds(specMd) {
  const out = [];
  const re = /^\s*[-*#]*\s*\**(R\d+)\b/;
  for (const l of String(specMd).split(/\r?\n/)) {
    const m = re.exec(l);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function literalPrefix(g) {
  const segs = String(g).split('/');
  const out = [];
  for (const s of segs) {
    if (/[*?]/.test(s)) break;
    out.push(s);
  }
  return caseInsensitiveFs() ? out.map((x) => x.toLowerCase()) : out;
}

// Conservative: may over-report, never misses a real overlap.
function globsOverlap(a, b) {
  if (a === b || match(a, b) || match(b, a)) return true;
  const pa = literalPrefix(a);
  const pb = literalPrefix(b);
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i++) if (pa[i] !== pb[i]) return false;
  return true;
}

function ancestors(id, byId, memo = new Map()) {
  if (memo.has(id)) return memo.get(id);
  const out = new Set();
  memo.set(id, out); // guards against cycles
  const t = byId.get(id);
  if (t) {
    for (const d of t.depends_on) {
      if (!byId.has(d)) continue;
      out.add(d);
      for (const x of ancestors(d, byId, memo)) out.add(x);
    }
  }
  return out;
}

function findCycle(tasks, byId) {
  const state = new Map(); // 1 visiting, 2 done
  const stack = [];
  let found = null;
  const visit = (id) => {
    if (found) return;
    state.set(id, 1);
    stack.push(id);
    for (const d of byId.get(id).depends_on) {
      if (!byId.has(d) || found) continue;
      if (state.get(d) === 1) {
        found = stack.slice(stack.indexOf(d)).concat(d);
        return;
      }
      if (!state.has(d)) visit(d);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const t of tasks) if (!state.has(t.id) && !found) visit(t.id);
  return found;
}

// opts.tdd: 'strict' makes every task (bootstrap aside) name its test files in `tests`, and own them.
function validate(tasks, requirementIdList, opts = {}) {
  const errors = [];
  // In the bug lane only T0 may skip red-then-green.
  if (opts.lane === 'bug') {
    for (const t of tasks) if (t.kind === 'bootstrap' && t.id !== 'T0') errors.push({ line: t.line, msg: `task ${t.id}: only T0 may be a bootstrap task in the bug lane` });
  }
  if (opts.tdd === 'strict') {
    for (const t of tasks) {
      if (t.kind === 'bootstrap' && (opts.lane !== 'bug' || t.id === 'T0')) continue;
      if (!(t.tests || []).length) errors.push({ line: t.line, msg: `task ${t.id} must name its test file(s) in "tests" (tdd strict)` });
      for (const p of t.tests || []) {
        if (/[*?[\]{}]/.test(p)) errors.push({ line: t.line, msg: `task ${t.id}: test "${p}" must be a file path, not a glob` });
        else if (/\\/.test(p) || /^(\/|[A-Za-z]:)/.test(p) || p.split('/').includes('..')) {
          errors.push({ line: t.line, msg: `task ${t.id}: test "${p}" must be a relative path with forward slashes, inside the repository` });
        }
        else if (!(t.owns || []).some((g) => match(g, p))) errors.push({ line: t.line, msg: `task ${t.id}: test ${p} is not in owns` });
      }
    }
  }
  const byId = new Map();
  for (const t of tasks) {
    if (byId.has(t.id)) errors.push({ line: t.line, msg: `duplicate task id ${t.id}` });
    else byId.set(t.id, t);
  }
  if (!byId.has('T0')) errors.push({ msg: 'task T0 (the bootstrap task) is required' });

  const covered = new Set();
  for (const t of tasks) {
    for (const c of t.covers || []) covered.add(c);
    if (!t.proof) errors.push({ line: t.line, msg: `task ${t.id} has no proof command` });
    if (t.kind !== 'bootstrap' && !(t.owns || []).some((g) => /test|spec/.test(g))) {
      errors.push({ line: t.line, msg: `task ${t.id} must own at least one test or spec glob (path containing "test" or "spec")` });
    }
    for (const d of t.depends_on || []) {
      if (!byId.has(d)) errors.push({ line: t.line, msg: `task ${t.id} depends on unknown task ${d}` });
    }
  }
  for (const r of requirementIdList || []) {
    if (!covered.has(r)) errors.push({ msg: `requirement ${r} is not covered by any task` });
  }

  const cycle = findCycle(tasks.filter((t) => byId.get(t.id) === t), byId);
  if (cycle) errors.push({ line: byId.get(cycle[0]).line, msg: `dependency cycle: ${cycle.join(' -> ')}` });

  const memo = new Map();
  const uniq = [...byId.values()];
  for (let i = 0; i < uniq.length; i++) {
    for (let j = i + 1; j < uniq.length; j++) {
      const a = uniq[i];
      const b = uniq[j];
      if (ancestors(a.id, byId, memo).has(b.id) || ancestors(b.id, byId, memo).has(a.id)) continue;
      let hit = null;
      for (const ga of a.owns || []) {
        for (const gb of b.owns || []) {
          if (!hit && globsOverlap(ga, gb)) hit = [ga, gb];
        }
      }
      if (hit) {
        errors.push({
          line: b.line,
          msg: `tasks ${a.id} and ${b.id} own overlapping paths (${hit[0]} vs ${hit[1]}) but neither depends on the other`,
        });
      }
    }
  }
  return errors;
}

// Owned-path conflicts of a new task with the other tasks that are not done and are not
// among its (transitive) dependencies. -> [{id, mine, theirs}], one per conflicting task.
function conflicts(task, tasks, statusById) {
  const all = tasks.filter((t) => t.id !== task.id).concat(task);
  const byId = new Map(all.map((t) => [t.id, t]));
  const deps = ancestors(task.id, byId);
  const out = [];
  for (const other of all) {
    if (other === task || deps.has(other.id) || statusOf(statusById, other.id).status === 'done') continue;
    let hit = null;
    for (const ga of task.owns || []) {
      for (const gb of other.owns || []) if (!hit && globsOverlap(ga, gb)) hit = { id: other.id, mine: ga, theirs: gb };
    }
    if (hit) out.push(hit);
  }
  return out;
}

// Fingerprint of the fields that define a task; a change after a reopen resets its status.
function definition(t) {
  return JSON.stringify([t.title || '', t.owns || [], t.shared || [], t.depends_on || [], t.proof || null]);
}

function statusOf(statusById, id) {
  const v = statusById && statusById[id];
  if (!v) return { status: 'todo', attempts: 0 };
  if (typeof v === 'string') return { status: v, attempts: 0 };
  return { status: v.status || 'todo', attempts: v.attempts || 0 };
}

// Level-by-level topological layers. Tasks on a cycle or with unknown deps are left out.
function waves(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const level = new Map();
  const visiting = new Set();
  const lvl = (id) => {
    if (level.has(id)) return level.get(id);
    if (visiting.has(id)) return -1;
    visiting.add(id);
    let n = 0;
    for (const d of byId.get(id).depends_on) {
      if (!byId.has(d)) { n = -1; break; }
      const l = lvl(d);
      if (l < 0) { n = -1; break; }
      n = Math.max(n, l + 1);
    }
    visiting.delete(id);
    level.set(id, n);
    return n;
  };
  const out = [];
  for (const t of tasks) {
    const l = lvl(t.id);
    if (l < 0) continue;
    (out[l] = out[l] || []).push(t.id);
  }
  return out.filter(Boolean);
}

function nextWave(tasks, statusById, limit) {
  const out = [];
  for (const t of tasks) {
    const s = statusOf(statusById, t.id);
    const runnable = s.status === 'todo' || (s.status === 'failed' && s.attempts < 2);
    if (!runnable) continue;
    if (!t.depends_on.every((d) => statusOf(statusById, d).status === 'done')) continue;
    out.push(t.id);
    if (out.length >= limit) break;
  }
  return out;
}

// Pure proof check for an active-task record. -> {ok, reason?}
function checkProof(a) {
  const proofs = (a && a.proofs) || [];
  const last = proofs[proofs.length - 1];
  if (!last) return { ok: false, reason: 'no proof run' };
  if (last.exit !== 0) return { ok: false, reason: `last proof failed (exit ${last.exit})` };
  if (a.lastEditAt && Date.parse(last.at) <= Date.parse(a.lastEditAt)) return { ok: false, reason: 'edited after last proof' };
  // tdd strict: red, then green, with the named tests unchanged between them.
  if (a.tdd === 'strict') {
    const reds = proofs.slice(0, -1).filter((p) => p.red);
    if (!reds.length) return { ok: false, reason: 'no red run before the green one (tdd strict: run proof --red with the test failing first)' };
    if (!reds.some((p) => p.testsHash && p.testsHash === last.testsHash)) {
      return { ok: false, reason: 'the tests changed between the red run and the green run (tdd strict)' };
    }
  }
  return { ok: true };
}

// Requirement -> test map: for each R-id, the tasks that cover it and their named test files.
// A requirement is untested when none of those tasks names a test.
function coverage(tasks, requirementIdList) {
  return (requirementIdList || []).map((id) => {
    const by = tasks.filter((t) => (t.covers || []).includes(id));
    const tests = [...new Set(by.flatMap((t) => t.tests || []))];
    return { id, tasks: by.map((t) => t.id), tests };
  });
}

// First red proof and last green proof of a task's recorded proofs: {red, green} ISO times or null.
function redGreen(proofs) {
  const list = proofs || [];
  const red = list.find((p) => p.red);
  const green = list.filter((p) => !p.red && p.exit === 0).pop();
  return { red: red ? red.at : null, green: green ? green.at : null };
}

module.exports = { coverage, redGreen, checkProof, parse, validate, requirementIds, waves, nextWave, conflicts, definition };
