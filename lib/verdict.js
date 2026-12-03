'use strict';
// Review verdicts for policy approvals. The runner captures a reviewer's own output (never a
// file under docs/playbook/) with `playbook.js record-verdict`, which stores the counts here,
// in .playbook/reviews/ (always denied to agents), tied to the hash of the reviewed document.
const path = require('node:path');
const { stateDir } = require('./paths');
const { readJson, writeJsonAtomic } = require('./store');

const file = (root, slug, gate) => path.join(stateDir(root), 'reviews', `${slug}-${gate}.json`);

// Reads a doc-reviewer report ("Verdict: clean | fix needed" plus tagged findings) or a code
// reviewer report ("Reviewer report:" with an Important section). Anything else is not clean.
function parse(text) {
  const s = String(text || '').replace(/\r\n/g, '\n');
  const current = s.split(/^Previous findings/m)[0];
  const tag = (t) => (current.match(new RegExp(`^\\s*-\\s*\\[${t}\\]`, 'gmi')) || []).length;
  const v = /^Verdict:\s*(clean|fix needed)\s*$/mi.exec(s);
  if (v) {
    const counts = { critical: tag('Critical'), important: tag('Important'), needsUser: tag('Needs user') };
    const clean = v[1].toLowerCase() === 'clean' && !counts.critical && !counts.important && !counts.needsUser;
    return { format: 'doc-reviewer', clean, ...counts };
  }
  if (/^Reviewer report:/m.test(s)) {
    const sec = /^Important\s*\n([\s\S]*?)(?:\n\s*\n|$)/m.exec(s);
    const items = sec ? sec[1].split('\n').map((l) => l.trim()).filter(Boolean) : null;
    const important = items === null ? null : items.filter((l) => !/^-?\s*none\.?$/i.test(l)).length;
    const uncovered = /^Requirements not covered by the diff:\s*none\.?\s*$/mi.test(s);
    return { format: 'reviewer', clean: important === 0 && uncovered, critical: 0, important, needsUser: 0 };
  }
  return { format: null, clean: false, critical: null, important: null, needsUser: null };
}

function record(root, slug, gate, docHash, text, reviewer) {
  const v = { gate, docHash, reviewer: reviewer || null, at: new Date().toISOString(), ...parse(text) };
  writeJsonAtomic(file(root, slug, gate), v);
  return v;
}

// Null when the stored verdict lets a policy approve this exact document; otherwise why not.
function blocker(root, slug, gate, docHash) {
  let v;
  try { v = readJson(file(root, slug, gate), null); } catch (e) { return `review verdict unreadable: ${e.message}`; }
  if (!v) return `no review verdict recorded for ${gate}; the runner records it with record-verdict`;
  if (v.gate !== gate || v.docHash !== docHash) return `the review verdict is for another version of the ${gate} document`;
  if (v.clean !== true) return `the review verdict is not clean (critical ${v.critical}, important ${v.important}, needs user ${v.needsUser})`;
  return null;
}

module.exports = { file, parse, record, blocker };
