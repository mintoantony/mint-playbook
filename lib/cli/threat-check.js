'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { stateDir, worktreeRoot } = require('../paths');
const { readJson, writeJsonAtomic, withLock } = require('../store');
const { fail, parseArgs, requireRoot, requireState } = require('./common');
const { headSha } = require('./risk');
const sandbox = require('../sandbox');

const file = (root, target) => path.join(stateDir(root), 'threat-' + target + '.json');
const command = root => readJson(path.join(stateDir(root), 'config.json'), {})?.threatTest;
const checks = ['vendor', 'kev', 'dependencies', 'regression'];

function passed(report) {
  if (typeof report?.checkedAt !== 'string' || !report.checkedAt.endsWith('Z')) return false;
  const age = Date.now() - Date.parse(report.checkedAt);
  return age >= 0 && age < 86400000 && checks.every(k => report[k] === 'pass')
    && Number.isSafeInteger(report.tests) && report.tests > 0 && report.unresolved === 0;
}

function verified(root, wt, target, version) {
  const record = readJson(file(root, target), null);
  return !!record?.commit && !!record.command && record.version === version && record.target === target
    && record.command === command(root) && passed(record.report) && record.commit === headSha(wt);
}

function threatCheck(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const target = pos[0];
  const version = flags.version?.trim();
  if (pos.length !== 1 || !['test', 'staging'].includes(target) || !version) {
    fail('usage: threat-check test|staging --version <version>');
  }
  const root = requireRoot(ctx.cwd);
  requireState(root);
  const wt = worktreeRoot(ctx.cwd);
  const dest = file(root, target);
  if (flags.verify) {
    if (!verified(root, wt, target, version)) fail('Missing or outdated threat check for this candidate');
    ctx.stdout.write('Verified threat check for ' + target + ' ' + version + '\n');
    return;
  }
  const run = randomUUID();
  withLock(dest, () => writeJsonAtomic(dest, { run }));
  const cmd = command(root);
  if (typeof cmd !== 'string' || !cmd.trim()) fail('Configure a trusted threatTest command before release');
  const commit = headSha(wt);
  if (!commit) fail('No candidate commit');
  const result = sandbox.run(cmd, wt, ctx.sandbox);
  if (result.error || result.status !== 0) fail('Threat tests failed or could not run');
  let report;
  try { report = JSON.parse(result.stdout); } catch { fail('Expected a JSON threat test report'); }
  if (!passed(report)) fail('Threat report missing, stale, incomplete or failing');
  if (headSha(wt) !== commit || command(root) !== cmd) fail('Candidate or command changed during testing');
  const summary = Object.fromEntries([...checks, 'checkedAt', 'tests', 'unresolved'].map(k => [k, report[k]]));
  withLock(dest, () => {
    if (readJson(dest, null)?.run !== run) fail('Superseded by another threat check');
    writeJsonAtomic(dest, {target, version, commit, command: cmd, report: summary});
  });
  ctx.stdout.write('Threat checks passed for ' + target + ' ' + version + ' at ' + commit + '\n');
}

module.exports = { threatCheck, verified };
