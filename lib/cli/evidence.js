'use strict';
const ev = require('../evidence');
const { fail, parseArgs, requireRoot, requireState, resolveSlug } = require('./common');

// evidence verify [--anchor "<seq> <hash>"] | head | show | summary
function evidence(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const sub = pos[0] || 'verify';
  const root = requireRoot(ctx.cwd);
  const st = requireState(root);
  const slug = resolveSlug(st, flags);
  const f = st.features[slug];
  if (sub === 'verify') {
    const errs = ev.verify(root, slug, f, { anchor: flags.anchor });
    if (errs.length) fail(`evidence for ${slug} does not verify:\n` + errs.map((e) => `  ${e}`).join('\n'));
    const n = (f.evidence && f.evidence.count) || 0;
    ctx.stdout.write(`evidence ok: ${n} records${flags.anchor ? ', anchor found' : '; no anchor given, so a rewrite of the whole chain is not detectable'}\n`);
    return 0;
  }
  if (sub === 'head') {
    if (!f.evidence) fail(`${slug} has no evidence ledger yet`);
    ctx.stdout.write(`${f.evidence.count} ${f.evidence.head}\n`);
    return 0;
  }
  if (sub === 'show') {
    for (const r of ev.read(root, slug)) ctx.stdout.write(JSON.stringify(r) + '\n');
    return 0;
  }
  if (sub === 'export') { // redo the copy made at release approval, e.g. after it failed
    if (!f.gates.release || f.gates.release.status !== 'approved') fail('evidence export needs the release gate approved');
    const errs = ev.verify(root, slug, f);
    if (errs.length) fail('evidence does not verify; not exported:\n' + errs.map((e) => `  ${e}`).join('\n'));
    ctx.stdout.write(`evidence exported to ${ev.exportLedger(root, slug)}\n`);
    return 0;
  }
  if (sub === 'summary') {
    ctx.stdout.write(ev.summary(root, slug, f));
    return 0;
  }
  fail('usage: evidence verify [--anchor "<seq> <hash>"] | head | show | summary | export');
  return 1;
}

module.exports = { evidence };
