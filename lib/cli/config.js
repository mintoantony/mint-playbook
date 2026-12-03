'use strict';
const path = require('node:path');
const { stateDir } = require('../paths');
const { readJson, writeJsonAtomic, withLock } = require('../store');
const { fail, requireRoot } = require('./common');

const STRING_KEYS = ['setup', 'test', 'lint', 'format'];
const COST_KEYS = ['maxRunUsd', 'maxStageUsd'];
const KEYS = ['concurrency', ...STRING_KEYS, 'testReport', 'protected', ...COST_KEYS, 'tracker', 'tdd'];
// Adapter options, for example tracker.repo or tracker.project.
const isKey = (k) => KEYS.includes(k) || /^tracker\.[A-Za-z][\w-]*$/.test(k);

function parseValue(key, raw) {
  if (key === 'concurrency') {
    if (!/^\d+$/.test(raw) || Number(raw) < 1) fail(`concurrency must be an integer >= 1 (got "${raw}")`);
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
  if (key === 'tracker') {
    const { ADAPTERS } = require('../tracker');
    if (!ADAPTERS[raw]) fail(`unknown tracker ${raw} (available: ${Object.keys(ADAPTERS).join(', ')})`);
    return raw;
  }
  if (key === 'protected') return raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (key === 'testReport' && raw === 'null') return null;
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
    const v = cfg[key];
    ctx.stdout.write((typeof v === 'string' ? v : JSON.stringify(v === undefined ? null : v)) + '\n');
    return 0;
  }
  fail('usage: config set <key> <value> | config get [<key>]');
  return 1;
}

module.exports = { config };
