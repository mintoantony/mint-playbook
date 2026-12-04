'use strict';
const fs = require('node:fs');
const path = require('node:path');
const suiteLib = require('../suite');
const sandbox = require('../sandbox');
const state = require('../state');
const { stateDir, worktreeRoot } = require('../paths');
const { readJson } = require('../store');
const { fail, parseArgs, requireRoot, requireState, resolveSlug } = require('./common');

// Runs config.test and returns {exit, failing, count}.
function runSuite(root, cwd, ctx) {
  const cfg = readJson(path.join(stateDir(root), 'config.json'), {}) || {};
  if (!cfg.test) fail('config.test not set; set it in .playbook/config.json');
  const wt = worktreeRoot(cwd) || root;
  const reportFile = cfg.testReport ? path.resolve(wt, cfg.testReport) : null;
  if (reportFile) fs.rmSync(reportFile, { force: true });
  const r = sandbox.run(cfg.test, wt, ctx.sandbox);
  if (r.stdout) ctx.stdout.write(r.stdout);
  if (r.stderr) ctx.stderr.write(r.stderr);
  if (r.error) fail(`could not run tests: ${r.error.message}`);
  const exit = typeof r.status === 'number' ? r.status : 1;
  let xml = null;
  if (reportFile && fs.existsSync(reportFile)) xml = fs.readFileSync(reportFile, 'utf8');
  return { exit, ...suiteLib.parseFailures((r.stdout || '') + '\n' + (r.stderr || ''), xml) };
}

function suite(args, ctx) {
  const sub = args[0];
  if (sub !== 'baseline' && sub !== 'check') fail('usage: suite baseline|check');
  const { flags } = parseArgs(args.slice(1));
  const root = requireRoot(ctx.cwd);
  const st = requireState(root);
  const slug = resolveSlug(st, flags);

  if (sub === 'baseline') {
    const cur = runSuite(root, ctx.cwd, ctx);
    state.update(root, (s) => {
      s.features[slug].baseline = { failing: cur.failing, count: cur.count, exit: cur.exit };
    });
    const n = cur.failing ? `${cur.failing.length} failing` : cur.count !== null ? `${cur.count} failing` : `exit ${cur.exit}`;
    ctx.stdout.write(`suite: baseline recorded (${n})\n`);
    return 0;
  }

  if (!st.features[slug].baseline) fail('no baseline; run suite baseline first');
  const problem = checkSuite(root, ctx.cwd, st.features[slug].baseline, ctx) || checkCoverage(root, ctx.cwd, ctx);
  ctx.stdout.write(`suite: ${problem || 'ok'}\n`);
  return problem ? 1 : 0;
}

// Runs the suite and compares it with the baseline. -> null when no new failures, else why.
function checkSuite(root, cwd, baseline, ctx) {
  const cur = runSuite(root, cwd, ctx);
  const res = suiteLib.compare(baseline, cur, cur.exit);
  if (res.ok) return null;
  if (res.reason) return res.reason;
  if (res.newFailures.length) return `new failures: ${res.newFailures.join(', ')}`;
  return `new failures: more failures than baseline (exit ${cur.exit})`;
}

// Optional coverage gate: runs config.coverage the way the test command runs (inside srt in a
// headless stage) and reads its total percentage. -> null when unset or met, else why.
// A plain test failure exit is ignored (a baseline with failing tests makes many coverage tools
// exit non-zero); a killed command or one that could not run (126, 127) fails the gate.
function checkCoverage(root, cwd, ctx) {
  const cfg = readJson(path.join(stateDir(root), 'config.json'), {}) || {};
  if (!cfg.coverage) return null;
  const r = sandbox.run(cfg.coverage, worktreeRoot(cwd) || root, ctx.sandbox);
  if (r.stdout) ctx.stdout.write(r.stdout);
  if (r.stderr) ctx.stderr.write(r.stderr);
  if (r.error) return `could not run coverage: ${r.error.message}`;
  if (r.signal) return `coverage command was killed (${r.signal})`;
  if (r.status === 126 || r.status === 127) return `coverage command could not run (exit ${r.status})`;
  const pct = suiteLib.parseCoverage((r.stdout || '') + '\n' + (r.stderr || ''));
  if (pct === null) return 'coverage: no total percentage found in the output of the coverage command';
  const min = typeof cfg.coverageMin === 'number' ? cfg.coverageMin : 0;
  ctx.stdout.write(`coverage: ${pct}% (minimum ${min}%)\n`);
  return pct < min ? `coverage ${pct}% is below the minimum ${min}%` : null;
}

module.exports = { suite, checkSuite };
