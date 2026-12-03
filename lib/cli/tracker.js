'use strict';
const tr = require('../tracker');
const { fail, parseArgs, requireRoot, requireState, resolveSlug } = require('./common');

// tracker sync [--dry-run] [--feature <slug>] | tracker pending
function tracker(args, ctx) {
  const sub = args[0];
  const { flags } = parseArgs(args.slice(1));
  const root = requireRoot(ctx.cwd);
  if (sub === 'pending') {
    const p = tr.readMap(root).pending;
    ctx.stdout.write(p.length ? p.map((e) => `${e.at} ${e.op}: ${e.error}`).join('\n') + '\n' : 'no pending tracker calls\n');
    return 0;
  }
  if (sub !== 'sync') fail('usage: tracker sync [--dry-run] [--feature <slug>] | tracker pending');
  const st = requireState(root);
  const slug = resolveSlug(st, flags);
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
