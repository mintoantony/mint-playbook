'use strict';
// The state relay for headless runs. The sandbox denies .playbook/ to the agent's Bash, so in a
// headless stage playbook.js does not write state itself: it drops a request in the relay
// directory and waits, and the runner (outside the sandbox) executes the command and answers.
// Commands that decide for a person are never relayed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const ENV = 'PLAYBOOK_RELAY';
const DIR = '.playbook-relay';
const TIMEOUT_MS = 30 * 60 * 1000;

// A person's commands, and the runner's own.
// tracker, queue, pr, publish: the runner would call the tracker or gh with the person's login, outside the sandbox.
// deps: npm would run outside the sandbox, reading the agent-writable .npmrc.
const REFUSED = new Set(['handoff', 'approve', 'approve-by-policy', 'reject', 'reopen', 'record-verdict', 'resume', 'run', 'preflight', 'tracker', 'queue', 'deps', 'pr', 'publish']);
// The runner is outside the sandbox, so it never runs agent-written code itself: suite and
// proof are relayed because they start their command inside srt (lib/sandbox.js), and config
// set, which chooses those commands, is refused below. sync and task merge run git commits and
// merges, which run the repository's hooks and merge drivers (code the agent can write, e.g.
// under core.hooksPath), outside srt.
const SHELL = new Set(['sync', 'release', 'worktrees']); // release commits and tags; worktrees removes checkouts

function refusal(argv) {
  const [cmd, sub] = argv;
  if (REFUSED.has(cmd)) return `${cmd} is for a person or the runner, not a headless agent`;
  if (SHELL.has(cmd) || (cmd === 'task' && sub === 'merge')) {
    return `${cmd === 'task' ? 'task merge' : cmd} runs a shell command, which the runner never does outside the sandbox; it cannot run in a headless stage yet`;
  }
  if (cmd === 'config' && sub !== 'get') return 'config is changed only by a person';
  return null;
}

function writeAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

// Agent side (inside the sandbox): send argv, wait for the answer. Returns the exit code.
function send(dir, argv, cwd, io) {
  const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const res = path.join(dir, `res-${id}.json`);
  writeAtomic(path.join(dir, `req-${id}.json`), { argv, cwd });
  const end = Date.now() + TIMEOUT_MS;
  let r = null;
  while (!r) {
    // A just-renamed answer can be briefly locked on Windows, so a failed read retries.
    try { r = JSON.parse(fs.readFileSync(res, 'utf8')); } catch { /* not there yet */ }
    if (r) break;
    if (Date.now() > end) {
      io.stderr.write('playbook: the runner did not answer the relayed command\n');
      return 1;
    }
    sleep(50);
  }
  try { fs.rmSync(res, { force: true }); } catch { /* the runner clears the relay at the end */ }
  if (r.out) io.stdout.write(r.out);
  if (r.err) io.stderr.write(r.err);
  return r.code;
}

// Runner side: answers every pending request. exec(argv, cwd) -> { code, out, err }.
// inRepo(cwd) says whether a request's cwd belongs to this repository.
// Returns the refusals, as "<command>: <why>", so the runner can park on them.
function serve(dir, exec, inRepo) {
  const refused = [];
  let names;
  try { names = fs.readdirSync(dir).filter((n) => /^req-[\w-]+\.json$/.test(n)).sort(); } catch { return refused; }
  for (const name of names) {
    const file = path.join(dir, name);
    let req;
    try { req = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; } // not fully written yet
    fs.rmSync(file, { force: true });
    const argv = Array.isArray(req.argv) ? req.argv.map(String) : [];
    const why = refusal(argv) || (typeof req.cwd === 'string' && inRepo(req.cwd) ? null : 'the command must run inside this repository');
    if (why) refused.push(`${argv.slice(0, 2).join(' ')}: ${why}`);
    const r = why ? { code: 1, out: '', err: `playbook: refused by the runner: ${why}\n` } : exec(argv, req.cwd);
    writeAtomic(path.join(dir, name.replace(/^req-/, 'res-')), r);
  }
  return refused;
}

module.exports = { ENV, DIR, refusal, send, serve };
