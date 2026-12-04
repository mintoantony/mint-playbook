'use strict';
// Headless preconditions (L3-7). A headless run starts only when the Claude Code sandbox is the
// boundary for Bash, and a cost cap is set. The hooks (H2, H9) are best effort against Bash;
// sandbox.filesystem.denyWrite is what makes "always-deny" hold there.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The always-deny set of lib/guards.js decideAlwaysDeny, as paths a denyWrite rule must cover,
// plus the project settings files, so an agent cannot turn the sandbox off. Approved gate docs
// are locked per gate and stay with H2. Keep in sync with guards.js.
const ALWAYS_DENY = [
  '.playbook/**', 'playbook-policy.yaml', 'release/approved-changes.json', 'docs/playbook/*/evidence.jsonl',
  '.claude/settings.json', '.claude/settings.local.json', 'docs/playbook/queue.md',
];

function managedFile(platform = process.platform) {
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  return '/etc/claude-code/managed-settings.json';
}

// Settings files, highest precedence first, as Claude Code reads them. project: relative
// sandbox paths in it resolve to the repository root; elsewhere they do not.
function sources(root, { home = os.homedir(), platform = process.platform, env = process.env, managed, settings } = {}) {
  const userDir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  return [
    { file: managed || managedFile(platform), project: false },
    ...(settings ? [{ file: path.resolve(root, settings), project: false }] : []),
    { file: path.join(root, '.claude', 'settings.local.json'), project: true },
    { file: path.join(root, '.claude', 'settings.json'), project: true },
    { file: path.join(userDir, 'settings.json'), project: false },
  ];
}

// Reads each file; an unreadable or invalid one is a problem, a missing one is skipped, except
// the runner's --settings file, which must exist.
function readSources(list, settingsFile, problems) {
  const out = [];
  for (const src of list) {
    let text;
    try { text = fs.readFileSync(src.file, 'utf8'); } catch (e) {
      if (e.code !== 'ENOENT' || src.file === settingsFile) problems.push(`${src.file} cannot be read: ${e.code}`);
      continue;
    }
    try { out.push({ ...src, s: JSON.parse(text) || {} }); } catch { problems.push(`${src.file} is not valid JSON`); }
  }
  return out;
}

const box = (s) => (s && typeof s.sandbox === 'object' && s.sandbox) || {};

// The effective sandbox: a scalar from the highest source that sets it; lists from all.
function effectiveSandbox(read) {
  const first = (key) => {
    for (const { s } of read) if (box(s)[key] !== undefined) return box(s)[key];
    return undefined;
  };
  const denyWrite = [];
  const excludedCommands = [];
  for (const src of read) {
    const b = box(src.s);
    const d = b.filesystem && b.filesystem.denyWrite;
    if (Array.isArray(d)) for (const e of d) if (typeof e === 'string') denyWrite.push({ entry: e, project: src.project });
    if (Array.isArray(b.excludedCommands)) excludedCommands.push(...b.excludedCommands);
  }
  return {
    enabled: first('enabled'),
    allowUnsandboxedCommands: first('allowUnsandboxedCommands'),
    failIfUnavailable: first('failIfUnavailable'),
    excludedCommands,
    denyWrite,
  };
}

// A denyWrite entry as a repository-relative pattern, or null when it points outside the repo
// or is relative in a file where relative does not mean the repository.
function relEntry({ entry, project }, root, home) {
  let p = entry.trim();
  if (p === '~' || p.startsWith('~/')) p = path.join(home, p.slice(1));
  else if (!path.isAbsolute(p) && !project) return null;
  const abs = path.isAbsolute(p) ? p : path.join(root, p);
  const rel = path.relative(root, abs).split(path.sep).join('/');
  if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return null;
  return rel === '' ? '**' : rel;
}

// The part of a glob before its first wildcard segment.
const literalPrefix = (t) => {
  const segs = t.split('/');
  const i = segs.findIndex((s) => /[*?[]/.test(s));
  return (i < 0 ? segs : segs.slice(0, i)).join('/');
};

// True when a denyWrite entry covers every path the target can name: a wildcard-free entry that
// is the target's fixed part or a directory above it, or the very same pattern.
function covers(entry, target, nocase) {
  const lc = (s) => (nocase ? s.toLowerCase() : s);
  const e = lc(entry.replace(/\/+$/, ''));
  const t = lc(target);
  if (e === t || e === '**') return true;
  const base = e.replace(/\/\*\*$/, '');
  if (/[*?[]/.test(base)) return false;
  const fixed = literalPrefix(t);
  return fixed === base || fixed.startsWith(`${base}/`);
}

function inContainer(env = process.env, exists = fs.existsSync) {
  return exists('/.dockerenv') || exists('/run/.containerenv') || !!env.container || !!env.KUBERNETES_SERVICE_HOST;
}

const capOf = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

// { ok, problems, sandbox, container, caps, sources } for a headless run in root.
// opts: home, platform, env, exists, managed (path), settings (the runner's --settings file).
function check(root, config = {}, opts = {}) {
  const home = opts.home || os.homedir();
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const nocase = require('./glob').caseInsensitiveFs(platform);
  const problems = [];
  const list = sources(root, { home, platform, env, managed: opts.managed, settings: opts.settings });
  const settingsFile = opts.settings ? path.resolve(root, opts.settings) : null;
  const read = readSources(list, settingsFile, problems);
  const sb = effectiveSandbox(read);
  if (platform === 'win32') problems.push('native Windows runs commands outside the sandbox; run headless under WSL2, Linux or macOS');
  if (sb.enabled !== true) problems.push('sandbox.enabled is not true');
  if (sb.allowUnsandboxedCommands !== false) problems.push('sandbox.allowUnsandboxedCommands must be false (else a command can leave the sandbox)');
  if (sb.failIfUnavailable !== true) problems.push('sandbox.failIfUnavailable must be true (else commands run unsandboxed when the sandbox fails)');
  if (sb.excludedCommands.length) problems.push(`sandbox.excludedCommands must be empty (they run outside the sandbox): ${sb.excludedCommands.join(', ')}`);
  const entries = sb.denyWrite.map((d) => relEntry(d, root, home)).filter(Boolean);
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
    container: inContainer(env, opts.exists),
    caps,
    sources: read.map((r) => r.file),
  };
}

module.exports = { ALWAYS_DENY, managedFile, sources, effectiveSandbox, covers, check };
