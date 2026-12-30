'use strict';
const path = require('node:path');
const { stateDir } = require('../paths');
const { readJson, writeJsonAtomic, withLock } = require('../store');
const { fail, requireRoot } = require('./common');

const STRING_KEYS = ['threatTest', 'setup', 'test', 'lint', 'format'];
const COST_KEYS = ['maxRunUsd', 'maxStageUsd'];
const GIT_KEYS = ['branchPrefix', 'branchTemplate', 'commitStyle', 'commitTemplate', 'mergeStrategy', 'remote', 'pushRemote', 'releaseTag', 'changelog'];
const KEYS = ['wcagTests', 'concurrency', ...STRING_KEYS, 'testReport', 'protected', ...COST_KEYS, 'tracker', 'tdd', 'coverage', 'coverageMin', 'prPendingHours', 'queue.finishRetries', ...GIT_KEYS];
// Adapter options, for example tracker.repo or tracker.project.
const isKey = (k) => KEYS.includes(k) || /^tracker\.[A-Za-z][\w-]*$/.test(k);

function parseValue(key, raw) {
  if (key === 'wcagTests') {
    if (!['on', 'off'].includes(raw)) fail('WCAG tests must be on or off');
    return raw;
  }
  if (key === 'concurrency' || key === 'queue.finishRetries') {
    if (!/^\d+$/.test(raw) || Number(raw) < 1) fail(`${key} must be an integer >= 1 (got "${raw}")`);
    return Number(raw);
  }
  if (COST_KEYS.includes(key)) {
    if (raw === 'null') return null;
    const n = Number(raw);
    if (!/^\d+(\.\d+)?$/.test(raw) || !(n > 0)) fail(`${key} must be a number of dollars > 0 (got "${raw}")`);
    return n;
  }
  // Credentials come from the environment or the adapter's own login, never from config.json.
  if (/^tracker\./.test(key) && /token|secret|password|passwd|credential|api[-_]?key/i.test(key)) {
    fail(`${key} looks like a credential; trackers read credentials from the environment or their own login, never from config`);
  }
  if (key === 'tdd') {
    if (!['strict', 'bugfix', 'off'].includes(raw)) fail(`tdd must be strict, bugfix or off (got "${raw}")`);
    return raw;
  }
  if (key === 'coverage') {
    if (raw === 'null') return null;
    if (!raw.trim()) fail('coverage must be a command (or null to clear it)');
    return raw;
  }
  if (key === 'prPendingHours') {
    if (raw === 'null') return null;
    if (!/^\d+(\.\d+)?$/.test(raw) || !(Number(raw) > 0)) fail(`prPendingHours must be a number of hours > 0 (got "${raw}")`);
    return Number(raw);
  }
  if (key === 'coverageMin') {
    if (raw === 'null') return null;
    const n = Number(raw);
    if (!/^\d+(\.\d+)?$/.test(raw) || n > 100) fail(`coverageMin must be a percentage from 0 to 100 (got "${raw}")`);
    return n;
  }
  if (GIT_KEYS.includes(key)) return parseGitValue(key, raw);
  if (key === 'tracker') {
    const { ADAPTERS } = require('../tracker');
    if (!ADAPTERS[raw]) fail(`unknown tracker ${raw} (available: ${Object.keys(ADAPTERS).join(', ')})`);
    return raw;
  }
  if (key === 'protected') return raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (key === 'testReport' && raw === 'null') return null;
  return raw;
}

function placeholders(key, raw, allowed, required) {
  if (!raw.includes(`{${required}}`)) fail(`${key} must contain {${required}} (got "${raw}")`);
  const bad = (raw.match(/\{[^}]*\}/g) || []).filter((p) => !allowed.includes(p.slice(1, -1)));
  if (bad.length) fail(`${key}: unknown placeholder ${bad.join(', ')} (allowed: ${allowed.map((a) => `{${a}}`).join(', ')})`);
}

// A branch name git accepts, for a sample slug and key.
function checkBranch(key, raw, name) {
  const { execFileSync } = require('node:child_process');
  try {
    if (/^-/.test(name)) throw new Error('starts with -');
    execFileSync('git', ['check-ref-format', '--branch', name], { stdio: 'ignore' });
  } catch {
    fail(`${key} does not make a valid git branch name (got "${raw}", which gives "${name}")`);
  }
}

function parseGitValue(key, raw) {
  const { branchName, MERGE_STRATEGIES, COMMIT_TEMPLATES } = require('../git');
  if (['branchTemplate', 'commitTemplate', 'remote', 'pushRemote'].includes(key) && raw === 'null') return null;
  if (key === 'remote' || key === 'pushRemote') {
    if (!/^[A-Za-z0-9][\w.-]*$/.test(raw)) fail(`${key} must be a git remote name (got "${raw}")`);
    return raw;
  }
  if (key === 'releaseTag' || key === 'changelog') {
    if (raw !== 'true' && raw !== 'false') fail(`${key} must be true or false (got "${raw}")`);
    return raw === 'true';
  }
  if (key === 'branchPrefix') {
    if (/[{}]/.test(raw)) fail(`branchPrefix takes no placeholders; use branchTemplate (got "${raw}")`);
    checkBranch(key, raw, branchName({ branchPrefix: raw }, 'slug'));
  }
  if (key === 'branchTemplate') {
    placeholders(key, raw, ['prefix', 'slug', 'key'], 'slug');
    checkBranch(key, raw, branchName({ branchTemplate: raw }, 'slug', 'KEY-1'));
    checkBranch(key, raw, branchName({ branchTemplate: raw }, 'slug'));
  }
  if (key === 'commitStyle' && !COMMIT_TEMPLATES[raw]) fail(`commitStyle must be conventional or plain (got "${raw}")`);
  if (key === 'commitTemplate') {
    if (/[\r\n]/.test(raw)) fail('commitTemplate must be one line');
    placeholders(key, raw, ['type', 'slug', 'id', 'title'], 'id');
  }
  if (key === 'mergeStrategy' && !MERGE_STRATEGIES.includes(raw)) fail(`mergeStrategy must be merge, squash or rebase (got "${raw}")`);
  return raw;
}

function config(args, ctx) {
  const sub = args[0];
  const root = requireRoot(ctx.cwd);
  const file = path.join(stateDir(root), 'config.json');
  if (sub === 'set') {
    const [key, value] = [args[1], args[2]];
    if (!key || value === undefined) fail('usage: config set <key> <value>');
    if (!isKey(key)) fail(`unknown config key ${key} (allowed: ${KEYS.join(', ')})`);
    const parsed = parseValue(key, value);
    withLock(file, () => {
      const cfg = readJson(file, {}) || {};
      cfg[key] = parsed;
      writeJsonAtomic(file, cfg);
    });
    ctx.stdout.write(`config ${key} = ${JSON.stringify(parsed)}\n`);
    return 0;
  }
  if (sub === 'get') {
    const cfg = readJson(file, {}) || {};
    const key = args[1];
    if (!key) {
      ctx.stdout.write(JSON.stringify(cfg, null, 2) + '\n');
      return 0;
    }
    if (!isKey(key)) fail(`unknown config key ${key} (allowed: ${KEYS.join(', ')})`);
    if (key === 'wcagTests' && cfg.wcagTests === undefined) cfg.wcagTests = 'off';
    // remote defaults to origin and pushRemote to remote, so skills can use the answer as it is.
    const v = key === 'remote' ? cfg.remote || 'origin' : key === 'pushRemote' ? cfg.pushRemote || cfg.remote || 'origin' : cfg[key];
    ctx.stdout.write((typeof v === 'string' ? v : JSON.stringify(v === undefined ? null : v)) + '\n');
    return 0;
  }
  fail('usage: config set <key> <value> | config get [<key>]');
  return 1;
}

module.exports = { config, parseValue };
