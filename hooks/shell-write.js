#!/usr/bin/env node
'use strict';
// H9: the write rules of H2/H3 and the always-deny set, applied to files a Bash or
// PowerShell command writes. Best effort; the sandbox is the boundary (README).
const os = require('node:os');
const path = require('node:path');
const lib = (n) => require(path.join(__dirname, '..', 'lib', n));
const hookio = lib('hookio.js');
const headless = lib('headless.js');
const guards = lib('guards.js');
const paths = lib('paths.js');
const state = lib('state.js');
const { writeTargets } = lib('shellwrites.js');
const { readJson } = lib('store.js');

const EVENT = 'PreToolUse';
const safeJson = (file, fallback) => {
  try { return readJson(file, fallback); } catch { return fallback; }
};
const sameDir = (a, b) => paths.rel(a, b) === '';
const mentionsPlaybook = (text) => /(^|[\s/"'=\\])\.playbook([\\/"'\s]|$)/i.test(text);
// ~ to the home folder; on Windows, Git Bash's /d/repo to D:/repo.
const native = (p) => {
  let s = String(p).replace(/^~(?=$|[\\/])/, os.homedir());
  if (process.platform === 'win32') s = s.replace(/^\/([A-Za-z])(?=\/|$)/, (m, d) => `${d.toUpperCase()}:`);
  return s;
};
const inGitDir = (r) => typeof r === 'string' && (r === '.git' || r.toLowerCase().startsWith('.git/'));

function handler(input) {
  const command = input && input.tool_input && input.tool_input.command;
  if (typeof command !== 'string' || !command.trim()) return null;
  const cwd = input.cwd || process.cwd();
  const loc = paths.locate(cwd);
  if (!loc) return null;
  const { mainRoot, wtRoot } = loc;
  let st;
  try { st = state.load(mainRoot); } catch { st = 'corrupt'; }
  if (!st) return null;

  const targets = writeTargets(command, input.tool_name);
  if (!targets.length) return null;
  if (st === 'corrupt' && headless.isHeadless()) return hookio.deny(EVENT, 'playbook state is unreadable; a headless run fails closed');
  const inMainSession = !input.agent_id || sameDir(wtRoot, mainRoot);
  const slug = st === 'corrupt' ? null : st.activeFeature;
  let activeTask = !inMainSession ? safeJson(path.join(wtRoot, '.playbook', 'active-task.json'), null) : null;
  if (activeTask && typeof activeTask !== 'object') activeTask = null;
  const config = (headless.isHeadless() ? readJson(path.join(mainRoot, '.playbook', 'config.json'), {}) : safeJson(path.join(mainRoot, '.playbook', 'config.json'), {})) || {};

  for (const t of targets) {
    // A variable or substitution cannot be resolved here; only a mention of .playbook is denied.
    if (/[$`]/.test(t.path + t.cwd)) {
      if (mentionsPlaybook(command)) return hookio.deny(EVENT, `shell write to ${t.path} in a command that names .playbook; playbook state is changed only through playbook.js`);
      continue;
    }
    const abs = path.resolve(path.resolve(cwd, native(t.cwd || '.')), native(t.path));
    const relMain = paths.rel(abs, mainRoot);
    const relWt = paths.rel(abs, wtRoot);
    if (relMain === null && relWt === null) continue; // outside the repository
    if (inGitDir(relMain) || inGitDir(relWt)) continue; // git's own files
    const shown = relWt !== null ? relWt : relMain;
    let reason;
    if (st === 'corrupt') {
      reason = guards.underPlaybook(relMain, relWt) ? 'playbook state is unreadable; fix .playbook/state.json first' : null;
    } else {
      reason = guards.decideAlwaysDeny({ relMain, relWt, state: st, slug, config })
        || guards.decideTestEdit({ relWt, activeTask })
        || guards.decideWrite({ relMain, relWt, inMainSession, state: st, slug, activeTask, config });
    }
    if (reason) return hookio.deny(EVENT, `shell write to ${shown}: ${reason}`);
  }
  return null;
}

// Allow on internal error, except a command that writes and names .playbook.
handler.onError = (err, raw) => {
  let text = String(raw || '');
  try { text = String(JSON.parse(raw).tool_input.command || ''); } catch { /* use raw text */ }
  const writes = /(>|\btee\b|\bcp\b|\bmv\b|\brm\b|\btouch\b|sed\s+-i|set-content|add-content|out-file|remove-item|new-item|move-item|copy-item)/i;
  return mentionsPlaybook(text) && writes.test(text)
    ? hookio.deny(EVENT, 'playbook state is protected (hook error)') : null;
};

module.exports = { handler };
if (require.main === module) hookio.run(handler);
