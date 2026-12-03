'use strict';
const path = require('node:path');
const pf = require('../preflight');
const { stateDir } = require('../paths');
const { readJson, writeJsonAtomic } = require('../store');
const { parseArgs, requireRoot } = require('./common');

// preflight [--settings <file>] [--json]: may a headless run start here? Records what it found in
// .playbook/preflight.json and exits 1 when it may not. The runner calls it before every run.
function preflight(args, ctx) {
  const { flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const config = readJson(path.join(stateDir(root), 'config.json'), {}) || {};
  const r = pf.check(root, config, { ...ctx.preflight, ...(flags.settings ? { settings: flags.settings } : {}) });
  writeJsonAtomic(path.join(stateDir(root), 'preflight.json'), { at: new Date().toISOString(), ...r });
  if (flags.json) ctx.stdout.write(JSON.stringify(r, null, 2) + '\n');
  else if (r.ok) {
    ctx.stdout.write(`preflight: ok; sandbox on${r.container ? ' (in a container)' : ''}, cap $${r.caps.run} a run and $${r.caps.stage} a stage\n`);
  } else {
    ctx.stdout.write(`preflight: a headless run may not start\n${r.problems.map((p) => `  - ${p}`).join('\n')}\n`);
  }
  return r.ok ? 0 : 1;
}

module.exports = { preflight };
