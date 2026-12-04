'use strict';
const tr = require('../tracker');
const { fail, parseArgs, requireRoot, requireState, resolveSlug } = require('./common');

// tracker sync [--dry-run] [--feature <slug>] | tracker pending | tracker pr <url>
function tracker(args, ctx) {
  const sub = args[0];
  const { pos, flags } = parseArgs(args.slice(1));
  const root = requireRoot(ctx.cwd);
  if (sub === 'pending') {
    const p = tr.readMap(root).pending;
    ctx.stdout.write(p.length ? p.map((e) => `${e.at} ${e.op}: ${e.error}`).join('\n') + '\n' : 'no pending tracker calls\n');
    return 0;
  }
  const usage = 'usage: tracker sync [--dry-run] [--feature <slug>] | tracker pending | tracker pr <url> [--feature <slug>]';
  if (sub !== 'sync' && sub !== 'pr') fail(usage);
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
  const a = tr.adapter(root, ctx);
  const todo = tr.sync(root, slug, st.features[slug], ctx, { dryRun: !!flags['dry-run'] });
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
