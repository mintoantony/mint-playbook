'use strict';
const tr = require('../tracker');
const { loadList } = require('./tasks');
const { fail, parseArgs, requireRoot, requireState, resolveSlug } = require('./common');

// The feature with each task's title and covers from tasks.md: the state holds only its status.
function withDefs(root, slug, f) {
  const tasks = { ...f.tasks };
  for (const t of loadList(root, slug, f).tasks) tasks[t.id] = { ...tasks[t.id], title: t.title, covers: t.covers };
  return { ...f, tasks };
}

// tracker sync [--dry-run] | tracker adopt <issue> [--dry-run] | tracker pending | tracker pr <url>
function tracker(args, ctx) {
  const sub = args[0];
  const { pos, flags } = parseArgs(args.slice(1));
  const root = requireRoot(ctx.cwd);
  if (sub === 'pending') {
    const p = tr.readMap(root).pending;
    ctx.stdout.write(p.length ? p.map((e) => `${e.at} ${e.op}: ${e.error}`).join('\n') + '\n' : 'no pending tracker calls\n');
    return 0;
  }
  const usage = 'usage: tracker sync [--dry-run] [--feature <slug>] | tracker adopt <parent issue number> [--dry-run] [--feature <slug>] | tracker pending | tracker pr <url> [--feature <slug>]';
  if (!['sync', 'pr', 'adopt'].includes(sub)) fail(usage);
  const st = requireState(root);
  const slug = resolveSlug(st, flags);
  // tracker pr <url>: the feature's pull request, for the tracker (JIRA comments it on the Epic).
  if (sub === 'pr') {
    const url = pos[0];
    if (!url || !/^https?:\/\/\S+$/.test(url)) fail(usage);
    tr.emit(root, ctx, 'pr', { slug, url });
    ctx.stdout.write(`${slug}: pull request ${url} sent to the tracker\n`);
    return 0;
  }
  // tracker adopt <n>: use the issues a person already made, so sync does not make them again.
  if (sub === 'adopt') {
    const key = (pos[0] || '').replace(/^#/, '');
    if (!/^\d+$/.test(key)) fail(usage);
    let r;
    try { r = tr.adopt(root, slug, withDefs(root, slug, st.features[slug]), key, ctx, { dryRun: !!flags['dry-run'] }); } catch (e) { fail(e.message); }
    const lines = [`${slug}: ${flags['dry-run'] ? 'would adopt' : 'adopted'} ${r.adopted.length} task issue(s) under ${key}`];
    for (const t of r.adopted) lines.push(`  ${t.id}: ${t.key}`);
    for (const t of r.skipped) lines.push(`  ${t.id}: skipped, more than one issue fits (${t.keys.join(', ')})`);
    if (r.missing.length) lines.push(`  no issue yet, tracker sync creates them: ${r.missing.join(', ')}`);
    ctx.stdout.write(lines.join('\n') + '\n');
    return 0;
  }
  const a = tr.adapter(root, ctx);
  const todo = tr.sync(root, slug, withDefs(root, slug, st.features[slug]), ctx, { dryRun: !!flags['dry-run'] });
  if (!todo.length) ctx.stdout.write(`${slug}: tracker is up to date\n`);
  else if (flags['dry-run'] || a.name === 'none') {
    const why = a.name === 'none' ? ' (tracker none: nothing is sent)' : '';
    ctx.stdout.write(`${slug}: would create${why}\n${todo.map((w) => `  ${w.kind} ${w.title}`).join('\n')}\n`);
  } else {
    // Nothing may have been created (the tracker is down), or the map may be unreadable.
    let items = {};
    try { items = (tr.readMap(root).features[slug] || { items: {} }).items; } catch { /* all pending */ }
    ctx.stdout.write(`${slug}: synced\n${todo.map((w) => `  ${w.kind} ${w.title}: ${items[w.ref] ? items[w.ref].key : 'pending'}`).join('\n')}\n`);
  }
  return 0;
}

module.exports = { tracker };
