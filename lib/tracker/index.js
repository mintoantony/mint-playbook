'use strict';
// The issue-tracker layer. Skills never talk to a tracker: the CLI calls an adapter through
// this module. Adapter interface (each call returns { key, url }):
//   createEpic({ title, body }), createItem({ kind, title, body, parent }), link(from, to, kind),
//   transition(key, state), comment(key, text), find(query)
//   and optionally onEvent(name, data), which decides what a playbook event means.
// The default adapter is `none`: every call is a no-op. A tracker failure never blocks the
// playbook: it warns, records a pending entry in .playbook/tracker.json, and continues.
const fs = require('node:fs');
const path = require('node:path');
const { stateDir, featureDir } = require('../paths');
const { readJson, writeJsonAtomic, withLock } = require('../store');

const NONE_RESULT = { key: null, url: null };
const none = {
  name: 'none',
  createEpic: () => NONE_RESULT,
  createItem: () => NONE_RESULT,
  link: () => NONE_RESULT,
  transition: () => NONE_RESULT,
  comment: () => NONE_RESULT,
  find: () => NONE_RESULT,
};

// Real adapters register here. Each is make(opts, { root, stderr }).
const ADAPTERS = {
  none: () => none,
  github: (opts, env) => require('./github').github(opts, env),
  jira: (opts, env) => require('./jira').jira(opts, env),
  gitlab: (opts, env) => require('./gitlab').gitlab(opts, env),
  azure: (opts, env) => require('./azure').azure(opts, env),
  linear: (opts, env) => require('./linear').linear(opts, env),
};

const mapFile = (root) => path.join(stateDir(root), 'tracker.json');
const readMap = (root) => readJson(mapFile(root), null) || { features: {}, pending: [] };

function update(root, fn) {
  withLock(mapFile(root), () => {
    const m = readMap(root);
    fn(m);
    writeJsonAtomic(mapFile(root), m);
  });
}

// The adapter for this repository: ctx.tracker (a test seam), else config `tracker`.
function adapter(root, ctx = {}) {
  if (ctx.tracker) return ctx.tracker;
  const cfg = readJson(path.join(stateDir(root), 'config.json'), {}) || {};
  const name = cfg.tracker || 'none';
  const make = ADAPTERS[name];
  if (!make) throw new Error(`unknown tracker ${name} (available: ${Object.keys(ADAPTERS).join(', ')})`);
  const opts = {};
  for (const [k, v] of Object.entries(cfg)) if (k.startsWith('tracker.')) opts[k.slice(8)] = v;
  return make(opts, { root, stderr: ctx.stderr, timeoutMs: ctx.timeoutMs });
}

// Runs one adapter call. A failure warns, is recorded as pending, and returns null.
// Adapters are synchronous: a promise is a failure, never a silent "no key".
function attempt(root, ctx, op, args, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      r.then(null, () => {}); // never an unhandled rejection
      throw new Error('the adapter returned a promise; adapters must be synchronous');
    }
    return r;
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (ctx.stderr) ctx.stderr.write(`playbook: tracker ${op} failed (recorded as pending; the playbook continues): ${msg}\n`);
    try {
      update(root, (m) => { m.pending.push({ at: new Date().toISOString(), op, args, error: msg }); });
    } catch { /* the warning stands */ }
    return null;
  }
}

// Requirements from spec.md: [{ id: 'R1', text }].
function requirements(root, slug) {
  let text;
  try { text = fs.readFileSync(path.join(featureDir(root, slug), 'spec.md'), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const mm = /^\s*-\s*\*\*(R\d+)\*\*\s*[—–-]?\s*(.*)$/.exec(line);
    if (mm) out.push({ id: mm[1], text: mm[2].trim() });
  }
  return out;
}

// What sync would create for a feature: [{ ref, kind, title, body }]. ref is 'epic', 'R<n>'
// or 'task:<id>'. Items already mapped are left out, so a sync never creates a duplicate.
function plan(root, slug, f, map) {
  const have = (map.features[slug] && map.features[slug].items) || {};
  const intent = (() => { try { return fs.readFileSync(path.join(featureDir(root, slug), 'intent.md'), 'utf8'); } catch { return ''; } })();
  const want = [{ ref: 'epic', kind: 'epic', title: f.title || slug, body: intent }];
  for (const r of requirements(root, slug)) want.push({ ref: r.id, kind: 'requirement', title: `${r.id}: ${r.text}`, body: r.text });
  for (const [id, t] of Object.entries(f.tasks || {})) want.push({ ref: `task:${id}`, kind: 'task', title: `${id}: ${(t && t.title) || id}`, body: '', covers: (t && t.covers) || [] });
  return want.filter((w) => !have[w.ref]);
}

// tracker sync: creates what is missing for a feature and records the keys. Returns the plan.
// Keys created remotely whose record in tracker.json failed: appended here without the lock
// and folded into the map at the next sync, so the item is never created twice.
const recoverFile = (root) => path.join(stateDir(root), 'tracker-recover.jsonl');

function setKey(m, slug, ref, key, url) {
  m.features[slug] = m.features[slug] || { items: {} };
  m.features[slug].items[ref] = { key, url: url || null };
}

function recover(root) {
  let text;
  try { text = fs.readFileSync(recoverFile(root), 'utf8'); } catch { return; }
  const lines = text.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  update(root, (m) => { for (const r of lines) if (!((m.features[r.slug] || { items: {} }).items[r.ref])) setKey(m, r.slug, r.ref, r.key, r.url); });
  fs.rmSync(recoverFile(root), { force: true });
}

function record(root, ctx, slug, ref, res) {
  try {
    update(root, (m) => setKey(m, slug, ref, res.key, res.url));
  } catch (e) {
    fs.appendFileSync(recoverFile(root), JSON.stringify({ slug, ref, key: res.key, url: res.url || null }) + '\n');
    if (ctx.stderr) ctx.stderr.write(`playbook: tracker key ${res.key} for ${ref} kept for the next sync: ${e.message}\n`);
  }
}

// A feature started from a tracker issue has that issue as its epic, so sync creates no second one.
function linkEpic(root, slug, key, url) { update(root, (m) => setKey(m, slug, 'epic', String(key), url)); }

function sync(root, slug, f, ctx = {}, { dryRun = false } = {}) {
  const a = adapter(root, ctx);
  if (!dryRun && a.name !== 'none') recover(root);
  const todo = plan(root, slug, f, readMap(root));
  if (dryRun || a.name === 'none') return todo;
  const keys = { ...(readMap(root).features[slug] || { items: {} }).items };
  let epic = keys.epic || null;
  const reqIds = new Set(requirements(root, slug).map((r) => r.id));
  for (const w of todo) {
    // Items wait for their epic, so none is created without a parent.
    if (w.kind !== 'epic' && !epic) break;
    // story: the item of the first requirement a task covers (JIRA puts Sub-tasks under it).
    // An adapter that nests tasks (nestsTasks) leaves a task for a later sync while one of its
    // requirements has no key yet, so it is never created in the wrong place.
    const covered = (w.covers || []).filter((c) => reqIds.has(c));
    if (a.nestsTasks && covered.some((c) => !keys[c])) continue;
    const story = covered.length && keys[covered[0]] ? keys[covered[0]].key : undefined;
    const res = attempt(root, ctx, w.kind === 'epic' ? 'createEpic' : 'createItem', { slug, ref: w.ref },
      () => (w.kind === 'epic' ? a.createEpic({ title: w.title, body: w.body }) : a.createItem({ kind: w.kind, title: w.title, body: w.body, parent: epic.key, ...(story ? { story } : {}) })));
    if (!res || !res.key) continue;
    // Record each key as soon as it exists, so a later failure never causes a duplicate.
    record(root, ctx, slug, w.ref, res);
    keys[w.ref] = res;
    if (w.kind === 'epic') epic = res;
    else attempt(root, ctx, 'link', { slug, ref: w.ref }, () => a.link(res.key, epic.key, 'parent'));
  }
  return todo;
}

// A playbook event (request, approve, reject, reopen, task-done, merge, release). The adapter
// decides what it means; the event carries the mapped tracker keys for the feature.
function emit(root, ctx, name, data) {
  let a;
  try { a = adapter(root, ctx); } catch (e) {
    if (ctx.stderr) ctx.stderr.write(`playbook: tracker unavailable: ${e.message}\n`);
    return;
  }
  if (a.name === 'none' || typeof a.onEvent !== 'function') return;
  attempt(root, ctx, `event:${name}`, data, () => {
    const keys = (readMap(root).features[data.slug] || { items: {} }).items;
    return a.onEvent(name, { ...data, keys });
  });
}

module.exports = { ADAPTERS, none, adapter, requirements, plan, sync, emit, readMap, mapFile, linkEpic };
