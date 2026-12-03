'use strict';
// Best-effort list of the paths a Bash or PowerShell command writes to. It reads the
// command the way a shell would split it (quotes, here-strings, ; && || | ( ) newlines,
// redirects, heredocs, comments) and knows the common file-writing commands. It is a guard
// for an honest agent, not a sandbox: variables, eval, xargs and interpreters
// (node -e, python -c) are not seen.

const NULL_TARGETS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty', 'nul', '$null', '-']);
const BASH_DQ_ESCAPES = '$`"\\\n';

// Splits a command line into simple commands: { words: [...], redirs: [{op, target}] }.
function parse(command, ps) {
  const s = String(command);
  const cmds = [];
  let words = [];
  let redirs = [];
  let cur = null;
  let pending = null; // redirect operator waiting for its target
  let heredocs = []; // { delim, dash } whose bodies start at the next newline
  let heredocDash = false;
  let depth = 0; // open ( inside the current word
  const pushWord = () => {
    depth = 0;
    if (cur === null) return;
    if (pending === '<<') heredocs.push({ delim: cur, dash: heredocDash });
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
    // PowerShell here-string: @' or @" at the end of a line, closed by '@ or "@ at a line start.
    if (ps && c === '@' && (s[i + 1] === "'" || s[i + 1] === '"') && /^[ \t]*\r?\n/.test(s.slice(i + 2))) {
      const q = s[i + 1];
      const m = new RegExp(`\\n${q}@`).exec(s.slice(i + 2));
      const end = m ? i + 2 + m.index : s.length;
      cur = (cur || '') + s.slice(s.indexOf('\n', i) + 1, end);
      i = m ? end + 3 : s.length;
    } else if (c === "'") {
      const j = s.indexOf("'", i + 1);
      cur = (cur || '') + s.slice(i + 1, j < 0 ? s.length : j);
      i = j < 0 ? s.length : j + 1;
    } else if (c === '"') {
      let j = i + 1;
      let v = '';
      while (j < s.length && s[j] !== '"') {
        if (ps && s[j] === '`' && j + 1 < s.length) { v += s[j + 1]; j += 2; }
        else if (!ps && s[j] === '\\' && BASH_DQ_ESCAPES.includes(s[j + 1] || '')) { v += s[j + 1]; j += 2; }
        else v += s[j++];
      }
      cur = (cur || '') + v;
      i = j + 1;
    } else if (depth > 0) {
      // Inside $( ... ) or a call's ( ... ): everything up to the matching ) is one word.
      if (c === '(') depth++;
      else if (c === ')') depth--;
      cur += c;
      i++;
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
      // Skip heredoc bodies up to the delimiter line (exact; <<- also strips leading tabs).
      for (const h of heredocs) {
        while (i < s.length) {
          const nl = s.indexOf('\n', i);
          let line = s.slice(i, nl < 0 ? s.length : nl).replace(/\r$/, '');
          i = nl < 0 ? s.length : nl + 1;
          if (h.dash) line = line.replace(/^\t+/, '');
          if (line === h.delim) break;
        }
      }
      heredocs = [];
    } else if (!ps && c === '(' && s[i + 1] === '(' && cur === null) { // (( arithmetic ))
      const j = s.indexOf('))', i + 2);
      i = j < 0 ? s.length : j + 2;
    } else if (c === '(' && cur !== null) { // $( ... ), func( ... ) and method calls stay one word
      depth = 1;
      cur += c;
      i++;
    } else if (c === ';' || c === '(' || c === ')') { endCmd(); i++; }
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
        heredocDash = s[i] === '-';
        if (heredocDash) i++;
        pending = '<<';
        continue;
      }
      if (c === '>' && (s[i] === '>' || s[i] === '|')) i++;
      if (s[i] === '&') {
        i++;
        if (/[\d-]/.test(s[i] || '')) { while (i < s.length && /[\d-]/.test(s[i])) i++; continue; } // 2>&1
        // >& file is a redirect of stdout and stderr to that file
      }
      pending = c;
    } else if (/\s/.test(c)) { pushWord(); i++; }
    else { cur = (cur || '') + c; i++; }
  }
  endCmd();
  return cmds;
}

// Flags (by command) whose value is the next argument, so it is not read as a file.
const VALUE_FLAGS = {
  truncate: ['-s', '-r', '--size', '--reference'],
  touch: ['-d', '-t', '-r', '--date', '--reference'],
  cp: ['-S', '--suffix'], mv: ['-S', '--suffix'], install: ['-m', '-o', '-g', '-S', '--mode', '--owner', '--group', '--suffix'],
  ln: ['-S', '--suffix'], rm: [], tee: [], shred: ['-n', '-s', '--iterations', '--size'],
};
function fileArgs(name, args) {
  const takes = VALUE_FLAGS[name] || [];
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { out.push(...args.slice(i + 1)); break; }
    if (takes.includes(a)) { i++; continue; }
    if (!a.startsWith('-')) out.push(a);
  }
  return out;
}

// sed / perl: true when a short-option cluster holds i before a letter that takes an argument.
function hasInPlace(args, name) {
  const argLetters = name === 'perl' ? 'MmIeExlFfCd0' : 'efl';
  for (const a of args) {
    if (a.startsWith('--in-place')) return true;
    if (!/^-[^-]/.test(a)) continue;
    for (const ch of a.slice(1)) {
      if (ch === 'i') return true;
      if (argLetters.includes(ch)) break;
    }
  }
  return false;
}

// sed and perl with -i: the file arguments after the script (or after -e / -f scripts).
function inPlaceFiles(args, name) {
  if (!hasInPlace(args, name)) return [];
  const out = [];
  let needScript = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-e' || a === '-f' || a === '--expression' || a === '--file') { i++; needScript = false; continue; }
    if (/^-[^-]*[ef]$/.test(a)) { i++; needScript = false; continue; } // -pe 'script'
    if (a.startsWith('-')) continue;
    if (needScript) { needScript = false; continue; }
    out.push(a);
  }
  return out;
}

const PS_PATH = new Set(['path', 'literalpath', 'filepath', 'destination']);
const PS_VALUE = new Set([
  'value', 'encoding', 'itemtype', 'type', 'width', 'filter', 'include', 'exclude', 'name', 'inputobject', 'stream',
  'delimiter', 'newname', 'erroraction', 'ea', 'warningaction', 'wa', 'informationaction', 'infa', 'errorvariable',
  'ev', 'warningvariable', 'wv', 'informationvariable', 'iv', 'outvariable', 'ov', 'outbuffer', 'ob', 'pipelinevariable',
  'pv', 'credential', 'target',
]);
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
  let itemType = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-') && a.length > 1) {
      const colon = a.indexOf(':');
      const p = (colon > 0 ? a.slice(1, colon) : a.slice(1)).toLowerCase();
      const inline = colon > 0 ? a.slice(colon + 1) : null;
      const take = () => (inline !== null ? inline : args[++i]);
      if (PS_PATH.has(p)) { const v = take(); if (v !== undefined) named.push({ p, v }); }
      else if (PS_VALUE.has(p)) { const v = take(); if (p === 'itemtype' || p === 'type') itemType = String(v || ''); }
    } else pos.push(a);
  }
  // Creating a directory is not a file write (as with mkdir in Bash).
  if ((name === 'new-item' || name === 'ni') && /^dir/i.test(itemType)) return [];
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
    case 'tee': case 'rm': case 'rmdir': case 'touch': case 'truncate': case 'unlink': case 'shred': case 'mv':
      return fileArgs(name, args);
    case 'cp': case 'install': case 'ln': {
      const t = args.findIndex((a) => a === '-t' || a === '--target-directory');
      if (t >= 0 && args[t + 1]) return [args[t + 1]];
      const eq = args.find((a) => a.startsWith('--target-directory='));
      if (eq) return [eq.slice('--target-directory='.length)];
      const n = fileArgs(name, args);
      return n.length >= 2 ? [n[n.length - 1]] : [];
    }
    case 'sed': case 'perl':
      return inPlaceFiles(args, name);
    case 'dd':
      return args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3));
    case 'find': { // find <paths> ... -delete
      if (!args.includes('-delete')) return [];
      const first = args.findIndex((a) => a.startsWith('-') || a === '(' || a === '!');
      const roots = first < 0 ? args : args.slice(0, first);
      return roots.length ? roots : ['.'];
    }
    default:
      return [];
  }
}

const WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'exec', 'builtin']);
const DOTNET_WRITE = /\[(?:System\.)?IO\.File\]::(?:Write|Append)\w*\(\s*['"]([^'"]+)['"]/gi;

// Returns [{ path, cwd }]: each written path and the directory it is relative to
// ('' for the command's own working directory; cd, pushd, popd and Set-Location move it).
function writeTargets(command, shell) {
  const ps = /powershell|pwsh/i.test(String(shell || ''));
  const out = [];
  let dir = '';
  const stack = [];
  const join = (a, b) => (!a ? b : `${a}/${b}`);
  const add = (p) => { if (p && !NULL_TARGETS.has(p.toLowerCase())) out.push({ path: p, cwd: dir }); };
  for (const { words, redirs } of parse(command, ps)) {
    for (const r of redirs) if (r.op === '>') add(r.target);
    const w = words.slice();
    while (w.length && (WRAPPERS.has(w[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w.shift();
    if (!w.length) continue;
    const name = w[0].replace(/\\/g, '/').split('/').pop().replace(/\.exe$/i, '').toLowerCase();
    const args = w.slice(1);
    if (['cd', 'pushd', 'set-location', 'sl', 'push-location', 'chdir'].includes(name)) {
      const to = args.filter((a) => !a.startsWith('-'))[0];
      if (name === 'pushd' || name === 'push-location') stack.push(dir);
      if (to) dir = /^([A-Za-z]:)?[\\/]|^~/.test(to) ? to : join(dir, to);
      continue;
    }
    if (name === 'popd' || name === 'pop-location') { dir = stack.length ? stack.pop() : ''; continue; }
    const targets = ps && PS[name] ? psTargets(name, args) : bashTargets(name, args);
    for (const p of targets) add(p);
  }
  if (ps) for (const m of String(command).matchAll(DOTNET_WRITE)) out.push({ path: m[1], cwd: '' });
  return out;
}

module.exports = { writeTargets };
