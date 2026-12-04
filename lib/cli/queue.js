'use strict';
const fs = require('node:fs');
const path = require('node:path');
const q = require('../queue');
const tracker = require('../tracker');
const { readJson } = require('../store');
const { fail, requireRoot } = require('./common');

// queue [list]: the ready items a runner would take next, and local items parked for a person.
function queueCmd(args, ctx) {
  if (args[0] && args[0] !== 'list') fail('usage: queue [list]');
  const root = requireRoot(ctx.cwd);
  const a = tracker.adapter(root, ctx);
  const items = q.source(root, a).ready();
  const lines = items.length ? items.map((i) => `ready ${i.key}: ${i.title}`) : ['no ready items'];
  if (a.name === 'none') {
    let parsed = [];
    try { parsed = q.parse(fs.readFileSync(q.queueFile(root), 'utf8')); } catch { /* no queue file */ }
    for (const i of parsed) {
      const c = readJson(q.claimFile(root, i.key), null);
      if (c && c.needsHuman) lines.push(`needs a person ${i.key}: ${c.needsHuman.split('\n')[0]} (delete ${path.relative(root, q.claimFile(root, i.key))} to put it back)`);
      else if (c) lines.push(`claimed ${i.key} by ${c.runner}`);
    }
  }
  ctx.stdout.write(lines.join('\n') + '\n');
  return 0;
}

module.exports = { queue: queueCmd };
