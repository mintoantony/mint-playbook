'use strict';
// pr body | pr checks [--wait <min>] [--add] | pr comments [--add]: the feature's pull request
// on GitHub (#4). Proposals become fix tasks only with --add, which a person asks for.
const fs = require('node:fs');
const path = require('node:path');
const gpr = require('../github-pr');
const { featureDir, stateDir } = require('../paths');
const { readJson } = require('../store');
const { fail, parseArgs, requireRoot, requireState, resolveSlug } = require('./common');

const USAGE = 'usage: pr body | pr title | pr checks [--wait <minutes>] [--add] [--json] | pr comments [--add] [--json]   (--add takes --owns a,b --proof <cmd> --tests a,b)';
const MAX_WAIT_MIN = 120;
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const csv = (v) => (v && v !== true ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : []);

// gh trouble never blocks the local finish: a warning and exit 0.
function warn(ctx, why) {
  ctx.stderr.write(`playbook: warning: ${why}. Nothing on GitHub was read; the local branch is unaffected.\n`);
  return 0;
}

// Next free F<n> and the titles of fix tasks still open, so a rerun does not add a task twice.
function existing(f) {
  const ids = new Set([...Object.keys(f.tasks || {}), ...(f.extraTasks || []).map((t) => t.id)]);
  const open = new Set((f.extraTasks || []).filter((t) => ((f.tasks || {})[t.id] || {}).status !== 'done').map((t) => t.title));
  let n = 0;
  for (const id of ids) { const m = /^F(\d+)$/.exec(id); if (m) n = Math.max(n, Number(m[1])); }
  return { next: () => `F${++n}`, open };
}

// proposals: [{ title, owns: [], detail }]. Prints each; with --add, adds them through task add.
function propose(proposals, { flags, root, slug, f }, ctx) {
  const ex = existing(f);
  const fresh = proposals.filter((p) => !ex.open.has(p.title));
  for (const p of proposals.filter((x) => ex.open.has(x.title))) ctx.stdout.write(`already a fix task: ${p.title}\n`);
  if (!fresh.length) return [];
  const cfg = readJson(path.join(stateDir(root), 'config.json'), {}) || {};
  const proof = flags.proof && flags.proof !== true ? flags.proof : cfg.test;
  const rows = fresh.map((p) => ({ ...p, id: ex.next(), owns: [...new Set([...p.owns, ...csv(flags.owns)])] }));
  if (!flags.add) {
    for (const r of rows) {
      ctx.stdout.write(`proposed: playbook.js task add ${r.id} --title ${q(r.title)} --owns ${q(r.owns.join(',') || '<files to change>')} --proof ${q(proof || '<command that fails now>')}\n  ${r.detail}\n`);
    }
    ctx.stdout.write(`${rows.length} fix task(s) proposed; nothing was added. A person adds them with --add (and --owns, --proof as needed), or adjusts and runs the task add lines.\n`);
    return rows;
  }
  if (!proof) fail('--add needs --proof <cmd> (or config test)');
  const none = rows.find((r) => !r.owns.length);
  if (none) fail(`--add needs --owns <files> for "${none.title}" (the files the fix changes)`);
  // Each depends on the one before, so overlapping owns never refuse the batch.
  let prev = null;
  for (const r of rows) {
    const argv = ['add', r.id, '--title', r.title, '--owns', r.owns.join(','), '--proof', proof, '--feature', slug];
    if (prev) argv.push('--depends', prev);
    if (flags.tests && flags.tests !== true) argv.push('--tests', flags.tests);
    require('./tasks').task(argv, ctx);
    ctx.stdout.write(`  ${r.detail}\n`);
    prev = r.id;
  }
  return rows;
}

// Fix-task proposals ({ title, owns, detail }) from failing checks and from collaborators' threads.
const ciFixes = (failing) => failing.map((x) => ({ title: `CI check ${gpr.oneLine(x.name, 80)} failed`, owns: [], detail: x.link || 'no link' }));
const commentFixes = (proposals) => proposals.map((p) => ({
  title: `Review${p.path ? ` ${p.path}${p.line ? `:${p.line}` : ''}` : ''}: ${gpr.oneLine(p.text, 72)}`,
  owns: p.path ? [p.path] : [],
  detail: `${p.author}: ${gpr.oneLine(p.text, 300)}${p.url ? ` ${p.url}` : ''}`,
}));

// The feature's tracker keys that are not GitHub issue numbers (JIRA keys): the Epic, then each requirement.
// JIRA's development panel links a PR whose title, body or branch names a key.
function trackerKeys(root, slug) {
  const items = (require('../tracker').readMap(root).features[slug] || { items: {} }).items;
  return Object.entries(items)
    .filter(([k, v]) => (k === 'epic' || /^R\d+$/.test(k)) && v && v.key && !/^\d+$/.test(String(v.key)))
    .map(([, v]) => String(v.key));
}

function pr(args, ctx) {
  const sub = args[0];
  const { flags } = parseArgs(args.slice(1));
  const root = requireRoot(ctx.cwd);
  const st = requireState(root);
  const slug = resolveSlug(st, flags);
  const f = st.features[slug];
  const c = { flags, root, slug, f };

  if (sub === 'body') {
    let notes = '';
    try { notes = fs.readFileSync(path.join(featureDir(root, slug), 'release-notes.md'), 'utf8').replace(/\s+$/, ''); } catch { /* no notes yet */ }
    const lines = [...gpr.closes(root, slug, f), ...trackerKeys(root, slug).map((k) => `Refs ${k}`)];
    ctx.stdout.write([notes, lines.join('\n')].filter(Boolean).join('\n\n') + '\n');
    return 0;
  }

  // The PR title: the feature title, after the Epic's JIRA key when there is one.
  if (sub === 'title') {
    const items = (require('../tracker').readMap(root).features[slug] || { items: {} }).items;
    const epic = items.epic && items.epic.key && !/^\d+$/.test(String(items.epic.key)) ? `${items.epic.key} ` : '';
    ctx.stdout.write(`${epic}${f.title || slug}\n`);
    return 0;
  }

  const gh = { ...(ctx.gh || {}) };
  if (!gh.exec) gh.exec = gpr.ghRun(root, gpr.personRepo(root, ctx.stderr));
  const json = (o) => { ctx.stdout.write(JSON.stringify(o) + '\n'); };

  if (sub === 'checks') {
    let min = 0;
    if (flags.wait !== undefined) {
      min = Number(flags.wait);
      if (!Number.isFinite(min) || min < 0) fail('--wait must be a number of minutes');
    }
    const r = gpr.checks(gh, f.branch, { waitMs: Math.min(min, MAX_WAIT_MIN) * 60000, ...(gh.sleep ? { sleep: gh.sleep } : {}), ...(gh.now ? { now: gh.now } : {}), ...(gh.pollMs ? { pollMs: gh.pollMs } : {}) });
    if (r.state === 'unavailable' || r.state === 'error') {
      if (flags.json) json(r);
      return warn(ctx, r.why);
    }
    const rows = r.failing.length && !flags.json ? propose(ciFixes(r.failing), c, ctx) : [];
    if (flags.json) json(r);
    else if (r.state === 'pass') ctx.stdout.write('CI passed\n');
    else if (r.state === 'none') ctx.stdout.write('no CI checks reported for this pull request\n');
    else if (r.state === 'pending') ctx.stdout.write(`CI is still running after ${Math.min(min, MAX_WAIT_MIN)} min; run pr checks again later\n`);
    // Exit 1: a check failed (even while others still run). 2: still running, nothing failed yet.
    if (r.failing.length) {
      if (!flags.json) ctx.stdout.write(`CI failed: ${r.failing.length} check(s). The release is not finished until ${rows.length ? 'the fix tasks are done and ' : ''}CI passes.\n`);
      return 1;
    }
    return r.state === 'pending' ? 2 : 0;
  }

  if (sub === 'comments') {
    const r = gpr.reviewThreads(gh, f.branch);
    if (r.state !== 'ok') {
      if (flags.json) json(r);
      return warn(ctx, r.why);
    }
    if (flags.json) { json(r); return 0; }
    for (const u of r.untrusted) ctx.stdout.write(`untrusted, skipped: a comment by ${u.author} (${u.association}, not a collaborator)${u.url ? ` ${u.url}` : ''}\n`);
    if (!r.proposals.length) { ctx.stdout.write('no unresolved review comments from collaborators\n'); return 0; }
    propose(commentFixes(r.proposals), c, ctx);
    return 0;
  }

  fail(USAGE);
  return 1;
}

module.exports = { pr, propose, ciFixes, commentFixes };
