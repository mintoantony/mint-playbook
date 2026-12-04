'use strict';
// Review verdicts for policy approvals. The runner captures each reviewer's own output (never a
// file under docs/playbook/) with `playbook.js record-verdict`, which stores the counts in
// .playbook/reviews/ (always denied to agents), tied to the hash of the reviewed document and,
// for review and release, to the commit of the feature branch that was reviewed.
const path = require('node:path');
const { stateDir } = require('./paths');
const { readJson, writeJsonAtomic } = require('./store');

// The reports each gate needs, all clean, before a policy may approve it.
const NEEDED = {
  intent: ['doc-reviewer'], spec: ['doc-reviewer'], plan: ['doc-reviewer'], tasks: ['doc-reviewer'],
  review: ['reviewer', 'security'], release: ['doc-reviewer'], bug: ['doc-reviewer'],
};
const CODE_GATES = ['review', 'release'];

const file = (root, slug, gate, format) => path.join(stateDir(root), 'reviews', `${slug}-${gate}-${format}.json`);

const ITEM = /^\s*(?:[-*+]|\d+[.)])\s*/;
const TAG = /^\s*(?:(?:[-*+>]|\d+[.)])\s*)*[*_]*\[(critical|important|needs user)\]/i;
// Headings that end the Important section of a code review report.
const NEXT = /^\s*(nits\b|requirements not covered|suite:|previous findings)/i;

// Every non-blank line under a heading ("Important") up to the next known heading, with or
// without a bullet: a finding written as plain text still counts.
function section(lines, heading) {
  const i = lines.findIndex((l) => l.trim().toLowerCase() === heading.toLowerCase());
  if (i < 0) return null;
  const out = [];
  for (const l of lines.slice(i + 1)) {
    if (NEXT.test(l)) break;
    if (l.trim()) out.push(l.replace(ITEM, '').replace(/^\s*>\s*/, '').trim());
  }
  return out;
}

// The format comes from the report's first line: a doc-reviewer report starts with
// "Verdict:", a code review with "Reviewer report:" or "Security report:". Anything else is
// not clean.
function parse(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const first = (lines.find((l) => l.trim()) || '').trim();
  const v = /^Verdict:\s*(clean|fix needed)$/i.exec(first);
  if (v) {
    const end = lines.findIndex((l) => /^\s*Previous findings/i.test(l));
    const current = end < 0 ? lines : lines.slice(0, end);
    const n = (t) => current.filter((l) => { const m = TAG.exec(l); return m && m[1].toLowerCase() === t; }).length;
    const counts = { critical: n('critical'), important: n('important'), needsUser: n('needs user') };
    const clean = v[1].toLowerCase() === 'clean' && !counts.critical && !counts.important && !counts.needsUser;
    return { format: 'doc-reviewer', clean, ...counts };
  }
  const code = /^(Reviewer|Security) report:/i.exec(first);
  if (code) {
    const format = code[1].toLowerCase() === 'reviewer' ? 'reviewer' : 'security';
    const items = section(lines, 'Important');
    const important = items === null ? null : items.filter((l) => !/^none\.?$/i.test(l)).length;
    const uncovered = format === 'security' || lines.some((l) => /^Requirements not covered by the diff:\s*none\.?\s*$/i.test(l.trim()));
    return { format, clean: important === 0 && uncovered, critical: 0, important, needsUser: 0 };
  }
  return { format: null, clean: false, critical: null, important: null, needsUser: null };
}

function record(root, slug, gate, docHash, codeSha, text, reviewer) {
  const p = parse(text);
  if (!p.format) return p;
  const v = { gate, docHash, codeSha: codeSha || null, reviewer: reviewer || null, at: new Date().toISOString(), ...p };
  writeJsonAtomic(file(root, slug, gate, p.format), v);
  return v;
}

// Null when the stored verdicts let a policy approve this exact document (and code);
// otherwise why not.
function blocker(root, slug, gate, docHash, codeSha) {
  for (const format of NEEDED[gate]) {
    let v;
    try { v = readJson(file(root, slug, gate, format), null); } catch (e) { return `${format} verdict unreadable: ${e.message}`; }
    if (!v) return `no ${format} verdict recorded for ${gate}; the runner records it with record-verdict`;
    if (v.gate !== gate || v.docHash !== docHash) return `the ${format} verdict is for another version of the ${gate} document`;
    if (CODE_GATES.includes(gate) && (!codeSha || v.codeSha !== codeSha)) {
      return `the ${format} verdict is for commit ${v.codeSha || 'none'}, not the branch tip ${codeSha || 'none'}`;
    }
    if (v.clean !== true) return `the ${format} verdict is not clean (critical ${v.critical}, important ${v.important}, needs user ${v.needsUser})`;
  }
  return null;
}

module.exports = { NEEDED, CODE_GATES, file, parse, record, blocker };
