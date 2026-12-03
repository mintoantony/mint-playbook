'use strict';
// Headless preconditions (L3-7). A headless run starts only when the Claude Code sandbox is the
// boundary for every tool, Bash included, and a cost cap is set. The hooks (H2, H9) are best
// effort; sandbox.filesystem.denyWrite is what makes "always-deny" hold against Bash.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const glob = require('./glob');

// The always-deny set of lib/guards.js decideAlwaysDeny, as paths a denyWrite rule must cover.
// Approved gate docs are locked per gate and stay with H2. Keep in sync with guards.js.
const ALWAYS_DENY = ['.playbook/**', 'playbook-policy.yaml', 'release/approved-changes.json', 'docs/playbook/*/evidence.jsonl'];

function managedFile(platform = process.platform) {
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

// Settings files, highest precedence first, as Claude Code reads them.
function sources(root, { home = os.homedir(), platform = process.platform } = {}) {
  return [
    managedFile(platform),
    path.join(root, '.claude', 'settings.local.json'),
    path.join(root, '.claude', 'settings.json'),
    path.join(home, '.claude', 'settings.json'),
  ];
}

// Reads each file; an unreadable or invalid one is a problem, a missing one is skipped.
function readSources(files, problems) {
  const out = [];
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (e.code !== 'ENOENT') problems.push(`${file} cannot be read: ${e.code}`);
      continue;
    }
    try { out.push({ file, s: JSON.parse(text) || {} }); } catch { problems.push(`${file} is not valid JSON`); }
  }
  return out;
}

// The effective sandbox: a scalar from the highest source that sets it; denyWrite from all.
function effectiveSandbox(read) {
  const box = (s) => (s && typeof s.sandbox === 'object' && s.sandbox) || {};
  const first = (key) => {
    for (const { s } of read) if (box(s)[key] !== undefined) return box(s)[key];
    return undefined;
  };
  const denyWrite = [];
  for (const { s } of read) {
    const d = box(s).filesystem && box(s).filesystem.denyWrite;
    if (Array.isArray(d)) denyWrite.push(...d.filter((x) => typeof x === 'string'));
  }
  return {
    enabled: first('enabled'),
    allowUnsandboxedCommands: first('allowUnsandboxedCommands'),
    failIfUnavailable: first('failIfUnavailable'),
    denyWrite,
  };
}

// A denyWrite entry as a repository-relative pattern, or null when it points outside the repo.
function relEntry(entry, root, home) {
  let p = entry.trim();
  if (p.startsWith('~/') || p === '~') p = path.join(home, p.slice(1));
  const abs = path.isAbsolute(p) ? p : path.join(root, p);
  const rel = path.relative(root, abs).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel === '' ? '**' : rel;
}

// True when a denyWrite entry covers every path the target glob can name: the same pattern, a
// directory above it, or a pattern that matches the target with its wildcards filled in.
// shortcut: the target's wildcards are tried with one sample name; exotic entry globs that cover
// only some names may pass. Upgrade if denyWrite entries get complex.
function covers(entry, target, nocase) {
  const lc = (s) => (nocase ? s.toLowerCase() : s);
  const e = lc(entry.replace(/\/+$/, ''));
  const t = lc(target);
  if (e === t || e === '**') return true;
  const base = e.replace(/\/\*\*$/, '');
  const tFixed = t.replace(/\*\*/g, 'x/x').replace(/\*/g, 'x');
  if (!/[*?[]/.test(base) && (tFixed === base || tFixed.startsWith(`${base}/`))) return true;
  return glob.match(e, tFixed, { nocase }) || glob.match(`${e.replace(/\/\*\*$/, '')}/**`, tFixed, { nocase });
}

function inContainer(env = process.env, exists = fs.existsSync) {
  return exists('/.dockerenv') || exists('/run/.containerenv') || !!env.container || !!env.KUBERNETES_SERVICE_HOST;
}

const capOf = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

// { ok, problems, sandbox, container, caps, sources } for a headless run in root.
function check(root, config = {}, opts = {}) {
  const home = opts.home || os.homedir();
  const platform = opts.platform || process.platform;
  const nocase = platform === 'win32';
  const problems = [];
  const read = readSources(opts.files || sources(root, { home, platform }), problems);
  const sb = effectiveSandbox(read);
  if (platform === 'win32') problems.push('native Windows runs commands outside the sandbox; run headless under WSL2, Linux or macOS');
  if (sb.enabled !== true) problems.push('sandbox.enabled is not true');
  if (sb.allowUnsandboxedCommands !== false) problems.push('sandbox.allowUnsandboxedCommands must be false (else a command can leave the sandbox)');
  if (sb.failIfUnavailable !== true) problems.push('sandbox.failIfUnavailable must be true (else commands run unsandboxed when the sandbox fails)');
  const entries = sb.denyWrite.map((e) => relEntry(e, root, home)).filter(Boolean);
  const protectedGlobs = Array.isArray(config.protected) ? config.protected : [];
  const missing = [...ALWAYS_DENY, ...protectedGlobs].filter((t) => !entries.some((e) => covers(e, t, nocase)));
  if (missing.length) problems.push(`sandbox.filesystem.denyWrite does not cover: ${missing.join(', ')}`);
  const caps = { run: capOf(config.maxRunUsd), stage: capOf(config.maxStageUsd) };
  if (!caps.run) problems.push('no per-run cost cap: config set maxRunUsd <dollars>');
  if (!caps.stage) problems.push('no per-stage cost cap: config set maxStageUsd <dollars>');
  if (caps.run && caps.stage && caps.stage > caps.run) problems.push('maxStageUsd is larger than maxRunUsd');
  return {
    ok: problems.length === 0,
    problems,
    sandbox: { ...sb, denyWrite: entries },
    container: inContainer(opts.env, opts.exists),
    caps,
    sources: read.map((r) => r.file),
  };
}

module.exports = { ALWAYS_DENY, managedFile, sources, effectiveSandbox, covers, check };
