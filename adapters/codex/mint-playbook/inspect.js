'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(fs.realpathSync(__dirname), '../../..');
const cli = path.join(root, 'bin', 'playbook.js');
const [feature, ...extra] = process.argv.slice(2);
if (extra.length || (feature !== undefined && !/^[a-z0-9][a-z0-9-]*$/.test(feature))) {
  console.error('Usage: node inspect.js [feature-slug]');
  process.exit(2);
}
function read(command, slug) {
  const args = [cli, command, '--json'];
  if (slug) args.push('--feature', slug);
  return JSON.parse(execFileSync(process.execPath, args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024,
  }));
}
try {
  const wcagTests = execFileSync(process.execPath, [cli, 'config', 'get', 'wcagTests'], { encoding: 'utf8' }).trim();
  const next = read('next', feature);
  const state = read('status', next.feature);
  const owners = Object.entries(state.tasks || {})
    .filter(([, t]) => ['dispatched', 'in-progress'].includes(t.status))
    .map(([id, {status, branch, worktree}]) => ({id, status, branch, worktree}));
  const gates = Object.fromEntries(Object.entries(state.gates).map(([k, v]) => [k, v.status]));
  console.log(JSON.stringify({root, cli, next, gates, owners, wcagTests}, null, 2));
} catch (err) {
  console.error('Cannot inspect shared playbook. Check the repository, installation and feature name.');
  process.exitCode = 1;
}
