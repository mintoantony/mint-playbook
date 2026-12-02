'use strict';
// Best-effort list of the paths a Bash or PowerShell command writes to. It reads the
// command the way a shell would split it (quotes, ; && || | newlines, redirects, heredocs,
// comments) and knows the common file-writing commands. It is a guard for an honest agent,
// not a sandbox: variables, eval, subshells and interpreters (node -e, python -c) are not seen.

const NULL_TARGETS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty', 'nul', '$null', '-']);

// Splits a command line into simple commands: { words: [...], redirs: [{op, target}] }.
function parse(command, ps) {
  const s = String(command);
  const cmds = [];
  let words = [];
  let redirs = [];
  let cur = null;
  let pending = null; // redirect operator waiting for its target
  let heredocs = []; // delimiters whose bodies start at the next newline
  const pushWord = () => {
    if (cur === null) return;
    if (pending === '<<') heredocs.push(cur);
    else if (pending) redirs.push({ op: pending, target: cur });
    else words.push(cur);
    pending = null;
    cur = null;
  };
  const endCmd = () => {
    pushWord();
    if (words.length || redirs.length) cmds.push({ words, redirs });
    words = [];
    redirs = [];
    pending = null;
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      cur = (cur || '') + s.slice(i + 1, j < 0 ? s.length : j);
      i = j < 0 ? s.length : j + 1;
    } else if (c === '"') {
      let j = i + 1;
      let v = '';
      while (j < s.length && s[j] !== '"') {
        const esc = ps ? '`' : '\\';
        if (s[j] === esc && j + 1 < s.length) { v += s[j + 1]; j += 2; } else v += s[j++];
      }
      cur = (cur || '') + v;
      i = j + 1;
    } else if (!ps && c === '\\' && i + 1 < s.length) {
      cur = (cur || '') + s[i + 1];
      i += 2;
    } else if (ps && c === '`' && i + 1 < s.length) {
      cur = (cur || '') + s[i + 1];
      i += 2;
    } else if (c === '#' && cur === null) {
      while (i < s.length && s[i] !== '\n') i++;
    } else if (c === '\n') {
      endCmd();
      i++;
      // Skip heredoc bodies: every line up to its delimiter line.
      for (const delim of heredocs) {
        while (i < s.length) {
          const nl = s.indexOf('\n', i);
          const line = s.slice(i, nl < 0 ? s.length : nl);
          i = nl < 0 ? s.length : nl + 1;
          if (line.replace(/^\t+/, '').trim() === delim) break;
        }
      }
      heredocs = [];
    } else if (c === ';') { endCmd(); i++; }
    else if (c === '&' && s[i + 1] === '&') { endCmd(); i += 2; }
    else if (c === '|') { endCmd(); i += s[i + 1] === '|' ? 2 : 1; }
    else if (c === '&' && s[i + 1] === '>') { pushWord(); pending = '>'; i += s[i + 2] === '>' ? 3 : 2; }
    else if (c === '&') { endCmd(); i++; }
    else if (c === '>' || c === '<') {
      if (cur !== null && /^\d+$/.test(cur)) cur = null; else pushWord(); // fd prefix: 2>
      i++;
      if (c === '<' && s[i] === '<') { // heredoc (<<, <<-) or here-string (<<<)
        i++;
        if (s[i] === '<') { i++; pending = '<'; continue; }
        if (s[i] === '-') i++;
        pending = '<<';
        continue;
      }
      if (c === '>' && (s[i] === '>' || s[i] === '|')) i++;
      if (s[i] === '&') { i++; while (i < s.length && /[\d-]/.test(s[i])) i++; continue; } // 2>&1
      pending = c;
    } else if (/\s/.test(c)) { pushWord(); i++; }
    else { cur = (cur || '') + c; i++; }
  }
  endCmd();
  return cmds;
}

const nonFlags = (args) => args.filter((a) => !a.startsWith('-'));

// sed and perl: with -i, the file arguments after the script (or after -e / -f scripts).
function inPlaceFiles(args) {
  if (!args.some((a) => /^-[^-]*i/.test(a) || a.startsWith('--in-place'))) return [];
  const out = [];
  let script = false;
  let needScript = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-e' || a === '-f' || a === '--expression' || a === '--file') { i++; needScript = false; continue; }
    if (/^-[^-]*[ef]$/.test(a) && !a.startsWith('--')) { i++; needScript = false; continue; } // -pe 'script'
    if (a.startsWith('-')) continue;
    if (needScript && !script) { script = true; continue; }
    out.push(a);
  }
  return out;
}

const PS_PATH = new Set(['path', 'literalpath', 'filepath', 'destination']);
const PS_VALUE = new Set(['value', 'encoding', 'itemtype', 'width', 'filter', 'include', 'exclude', 'name', 'inputobject', 'stream', 'delimiter', 'newname']);
const PS = {
  'set-content': 'first', sc: 'first', 'add-content': 'first', ac: 'first', 'out-file': 'first',
  'new-item': 'first', ni: 'first', 'clear-content': 'all', clc: 'all',
  'remove-item': 'all', ri: 'all', del: 'all', erase: 'all', rd: 'all', rmdir: 'all', rm: 'all',
  'move-item': 'all', mi: 'all', move: 'all', mv: 'all', 'rename-item': 'all', ren: 'all', rni: 'all',
  'copy-item': 'dest', cpi: 'dest', copy: 'dest', cp: 'dest',
};

function psTargets(name, args) {
  const mode = PS[name];
  const named = [];
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      const p = a.slice(1).replace(/:.*$/, '').toLowerCase();
      if (PS_PATH.has(p)) { if (args[i + 1] !== undefined) named.push({ p, v: args[++i] }); }
      else if (PS_VALUE.has(p)) i++;
    } else pos.push(a);
  }
  if (mode === 'dest') {
    const d = named.find((n) => n.p === 'destination');
    if (d) return [d.v];
    return pos.length >= 2 ? [pos[pos.length - 1]] : [];
  }
  const paths = named.filter((n) => n.p !== 'destination').map((n) => n.v);
  const dests = named.filter((n) => n.p === 'destination').map((n) => n.v);
  if (mode === 'first') return paths.length ? paths : pos.slice(0, 1);
  return [...paths, ...(paths.length ? [] : pos), ...dests];
}

function bashTargets(name, args) {
  switch (name) {
    case 'tee': case 'rm': case 'rmdir': case 'touch': case 'truncate': case 'unlink': case 'shred':
      return nonFlags(args);
    case 'mv':
      return nonFlags(args);
    case 'cp': case 'install': case 'ln': {
      const n = nonFlags(args);
      return n.length >= 2 ? [n[n.length - 1]] : [];
    }
    case 'sed': case 'perl':
      return inPlaceFiles(args);
    case 'dd':
      return args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3));
    default:
      return [];
  }
}

const WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'exec', 'builtin']);

// Returns [{ path, cwd }]: each written path and the directory it is relative to
// ('' for the command's own working directory; cd and Set-Location move it).
function writeTargets(command, shell) {
  const ps = /powershell|pwsh/i.test(String(shell || ''));
  const out = [];
  let dir = '';
  const join = (a, b) => (!a ? b : `${a}/${b}`);
  for (const { words, redirs } of parse(command, ps)) {
    for (const r of redirs) {
      if (r.op === '>' && !NULL_TARGETS.has(r.target.toLowerCase())) out.push({ path: r.target, cwd: dir });
    }
    let w = words.slice();
    while (w.length && (WRAPPERS.has(w[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w.shift();
    if (!w.length) continue;
    const name = w[0].replace(/\\/g, '/').split('/').pop().replace(/\.exe$/i, '').toLowerCase();
    const args = w.slice(1);
    if (name === 'cd' || name === 'pushd' || name === 'set-location' || name === 'sl') {
      const to = nonFlags(args)[0];
      if (to) dir = /^([A-Za-z]:)?[\\/]|^~/.test(to) ? to : join(dir, to);
      continue;
    }
    const targets = ps && PS[name] ? psTargets(name, args) : bashTargets(name, args);
    for (const p of targets) if (!NULL_TARGETS.has(p.toLowerCase())) out.push({ path: p, cwd: dir });
  }
  return out;
}

module.exports = { writeTargets };
