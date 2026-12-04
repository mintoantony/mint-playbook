'use strict';
// The work queue (L3-9). Ready items are tracker issues labelled agent-ready, or the items of
// docs/playbook/queue.md when no tracker is set. A runner claims one item at a time, and two
// runners never claim the same one. A queue source is { ready(), claim(key, runner), ask(key, question), add(item) }:
//   ready()  -> [{ key, title, body, url, kind?, tier?, human?, bad? }], oldest first, without claimed or parked items
//   claim()  -> true when this runner won the item, false when another one has it
//   ask()    -> parks the item for a person with the question, and releases the claim
//   add()    -> files { title, body, kind, tier?, human? } unless an open item has that title: { key, url, existed? }
//   finish(key) (trackers only) -> the item's feature is done: releases the claim, closes the issue
//   finished(key), held(key) (trackers only, read only) -> what finish leaves; whether a claim still stands
const fs = require('node:fs');
const path = require('node:path');
const { stateDir } = require('./paths');
const { readJson, writeJsonAtomic } = require('./store');

const READY = 'agent-ready';
const CLAIMED = 'in-progress';
const HUMAN = 'needs-human';

const queueFile = (root) => path.join(root, 'docs', 'playbook', 'queue.md');
const claimDir = (root) => path.join(stateDir(root), 'queue');
const claimFile = (root, key) => path.join(claimDir(root), `${key}.json`);

// What the filer of an item preset (L3-13): its kind, a minimum tier, and human (only a person may
// start it). It fails closed: human set anywhere stays set, the highest tier wins, and two kinds
// or a value that is not understood are kept in `bad`, so the item parks.
const KINDS = ['feature', 'bugfix', 'maintenance'];
const TIERS = ['L0', 'L1', 'L2', 'L3'];
const maxTier = (a, b) => (!a ? b : !b ? a : TIERS.indexOf(a) >= TIERS.indexOf(b) ? a : b);
function presetOf(pairs) {
  const p = {};
  const bad = [];
  for (const [k, raw] of pairs) {
    const key = k.toLowerCase();
    const v = raw.trim();
    if (key === 'kind' && KINDS.includes(v.toLowerCase())) {
      if (p.kind && p.kind !== v.toLowerCase()) bad.push(`two kinds, ${p.kind} and ${v.toLowerCase()}`);
      p.kind = p.kind || v.toLowerCase();
    } else if (key === 'tier' && /^L[0-3]$/i.test(v)) p.tier = maxTier(p.tier, v.toUpperCase());
    else if (key === 'human' && /^(|true|yes)$/i.test(v)) p.human = true;
    else if (!(key === 'human' && /^(false|no)$/i.test(v))) bad.push(`${k}: ${v}`);
  }
  if (bad.length) p.bad = bad.join('; ');
  return p;
}

// On GitHub the preset is a marker in the issue body: <!-- playbook-item kind:maintenance tier:L2 human -->.
// Every marker counts (see presetOf); an opener that does not close cleanly is `bad`.
const markerText = (p) => `<!-- playbook-item kind:${p.kind}${p.tier ? ` tier:${p.tier}` : ''}${p.human ? ' human' : ''} -->`;
const OPENER = /<!--\s*playbook-item\b/gi;
const hasMarker = (body) => /<!--\s*playbook-item\b/i.test(String(body || ''));
function marker(body) {
  const text = String(body || '');
  const openers = [...text.matchAll(OPENER)].length;
  const ms = [...text.matchAll(/<!--\s*playbook-item\b((?:(?!<!--|-->)[\s\S])*)-->/gi)];
  const words = ms.flatMap((m) => m[1].trim().split(/\s+/).filter(Boolean));
  const p = presetOf(words.map((w) => (w.includes(':') ? [w.slice(0, w.indexOf(':')), w.slice(w.indexOf(':') + 1)] : [w, ''])));
  if (ms.length !== openers) p.bad = [p.bad, 'a playbook-item marker that does not close'].filter(Boolean).join('; ');
  return p;
}
// Text that goes into an issue body cannot carry a marker of its own.
const noMarker = (s) => String(s || '').replace(/<!--|-->/g, '');

// queue.md: each "## <id>: <title>" heading starts an item; the text under it is its body.
// "kind:", "tier:" and "human:" lines right under the heading are the item's preset.
function parse(text) {
  const items = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^##\s+([A-Za-z0-9][\w-]*):\s*(.+?)\s*$/.exec(line);
    const field = cur && !cur.body && /^(kind|tier|human):(.*)$/i.exec(line);
    if (m) { cur = { key: m[1], title: m[2], body: '', url: null }; cur.pairs = []; items.push(cur); } else if (field) cur.pairs.push([field[1], field[2]]);
    else if (cur) cur.body += `${line}\n`;
  }
  for (const i of items) { Object.assign(i, presetOf(i.pairs)); delete i.pairs; }
  // Claim files and slugs fold case and punctuation, so two keys that fold alike are refused.
  const seen = new Set();
  for (const i of items) {
    const k = i.key.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    if (seen.has(k)) throw new Error(`queue.md has two items with key ${i.key} (keys must differ beyond letter case and punctuation)`);
    seen.add(k);
  }
  for (const i of items) i.body = i.body.trim();
  return items;
}

// The local queue. A claim is a file created exclusively under .playbook/queue/ (agents cannot
// write there); a parked item keeps its file, with the question, until a person deletes it.
function local(root) {
  return {
    ready() {
      let text;
      try { text = fs.readFileSync(queueFile(root), 'utf8'); } catch { return []; }
      return parse(text).filter((i) => !fs.existsSync(claimFile(root, i.key)));
    },
    claim(key, runner) {
      fs.mkdirSync(claimDir(root), { recursive: true });
      try {
        fs.writeFileSync(claimFile(root, key), JSON.stringify({ runner, at: new Date().toISOString() }), { flag: 'wx' });
        return true;
      } catch (e) {
        if (e.code === 'EEXIST') return false;
        throw e;
      }
    },
    ask(key, question) {
      const prev = readJson(claimFile(root, key), {}) || {};
      writeJsonAtomic(claimFile(root, key), { ...prev, needsHuman: question, at: new Date().toISOString() });
    },
    // Appends an item as Q<n>, or returns the item already in the file with this title.
    add({ title: raw, body, ...p }) {
      const title = String(raw).trim();
      let text = '';
      try { text = fs.readFileSync(queueFile(root), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const items = parse(text);
      const same = items.find((i) => i.title === title);
      if (same) return { key: same.key, url: null, existed: true };
      const keys = new Set(items.map((i) => i.key.toLowerCase()));
      let n = 1;
      // A parked item's claim file outlives its heading, so its key is not reused.
      while (keys.has(`q${n}`) || fs.existsSync(claimFile(root, `Q${n}`))) n++;
      const fields = [`kind: ${p.kind}`, p.tier && `tier: ${p.tier}`, p.human && 'human: true'].filter(Boolean).join('\n');
      // A heading inside the description would start a new item, so it is indented.
      const desc = (body || '').trim().replace(/^(##\s)/gm, ' $1');
      const head = text ? `${text.endsWith('\n') ? '' : '\n'}\n` : '# Work queue\n\n';
      fs.mkdirSync(path.dirname(queueFile(root)), { recursive: true });
      fs.appendFileSync(queueFile(root), `${head}## Q${n}: ${title}\n${fields}\n${desc ? `\n${desc}\n` : ''}`);
      return { key: `Q${n}`, url: null };
    },
  };
}

// The queue of this repository: the tracker's, or the local file when the tracker is none.
function source(root, adapter) {
  if (adapter.name === 'none') return local(root);
  if (!adapter.queue) throw new Error(`the ${adapter.name} tracker has no work queue yet; use tracker github or jira, or none with docs/playbook/queue.md`);
  return adapter.queue;
}

// Claims the first ready item this runner wins, or returns null when none is left.
function take(src, runner) {
  for (const item of src.ready()) if (src.claim(item.key, runner)) return item;
  return null;
}

// The triage answer of a stage: { kind, tier } or { question }. Anything else is a question,
// so an unclear answer parks the item instead of guessing.
function triage(text) {
  const q = /^QUESTION:\s*(.+)$/m.exec(text);
  if (q) return { question: q[1].trim() };
  const kind = /^KIND:\s*(feature|bugfix|maintenance)\s*$/mi.exec(text);
  const tier = /^TIER:\s*(L[0-3])\s*$/mi.exec(text);
  if (kind && tier) return { kind: kind[1].toLowerCase(), tier: tier[1].toUpperCase() };
  return { question: 'Triage gave no kind and tier. Please say what this item is (feature, bugfix or maintenance) and what it should change.' };
}

// A feature slug for a queue key: issue-12, issue-proj-123 for a JIRA key, or q-<key> for a local item.
// A tracker key maps character by character (MY_PROJ-1 is issue-my-proj-1): a JIRA project key has
// no dash, so two keys never fold alike. A slug that is taken anyway makes feature new fail.
const slugFor = (item, tracked) => (tracked
  ? `issue-${String(item.key).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`
  : `q-${String(item.key).toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`).replace(/-+$/, '');

module.exports = { READY, CLAIMED, HUMAN, KINDS, queueFile, claimFile, parse, presetOf, marker, markerText, hasMarker, noMarker, maxTier, local, source, take, triage, slugFor };
