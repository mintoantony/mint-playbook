'use strict';
// The work queue (L3-9). Ready items are tracker issues labelled agent-ready, or the items of
// docs/playbook/queue.md when no tracker is set. A runner claims one item at a time, and two
// runners never claim the same one. A queue source is { ready(), claim(key, runner), ask(key, question) }:
//   ready()  -> [{ key, title, body, url }], oldest first, without claimed or parked items
//   claim()  -> true when this runner won the item, false when another one has it
//   ask()    -> parks the item for a person with the question, and releases the claim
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

// queue.md: each "## <id>: <title>" heading starts an item; the text under it is its body.
function parse(text) {
  const items = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^##\s+([A-Za-z0-9][\w-]*):\s*(.+?)\s*$/.exec(line);
    if (m) { cur = { key: m[1], title: m[2], body: '', url: null }; items.push(cur); } else if (cur) cur.body += `${line}\n`;
  }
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
  };
}

// The queue of this repository: the tracker's, or the local file when the tracker is none.
function source(root, adapter) {
  if (adapter.name === 'none') return local(root);
  if (!adapter.queue) throw new Error(`the ${adapter.name} tracker has no work queue yet; use tracker github, or none with docs/playbook/queue.md`);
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

// A feature slug for a queue key: issue-12, or q-<key> for a local item.
const slugFor = (item, tracked) => (tracked ? `issue-${item.key}` : `q-${String(item.key).toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`).replace(/-+$/, '');

module.exports = { READY, CLAIMED, HUMAN, queueFile, claimFile, parse, local, source, take, triage, slugFor };
