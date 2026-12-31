'use strict';
// publish (L3-12): the privileged half of a runner in GitHub Actions. `run --no-publish` works with
// a read-only token and leaves the GitHub writes it would make in .playbook/publish.json. publish
// runs in a job that never runs Claude and holds the write token. It takes from the plan only what
// it cannot work out again:
// - queue claims, questions and releases of finished items, made through the tracker's own queue
//   (a claim re-reads the issue);
// - failure statuses, posted as planned, because they only block.
// Pushes and new PRs come from the state. A merge is never taken from the plan: the PR loop runs
// again here with fresh reads, and only when the feature branch is still at the head the runner checked.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const queue = require('../queue');
const tracker = require('../tracker');
const prLoop = require('../pr-loop');
const gpr = require('../github-pr');
const gates = require('./gates');
const { readJson } = require('../store');
const { park, planFile } = require('./run');
const { pr } = require('./pr');
const { fail, parseArgs, requireRoot, requireState } = require('./common');

const NAME = /^\w[\w./-]*$/;
const SHA = /^[0-9a-f]{40,64}$/;
const ANCHOR = /^\d+ sha256:[0-9a-f]{64}$/;
const first = (s) => String(s || '').trim().split(/\r?\n/)[0];

function paxPath(data) {
  let name = '';
  for (let start = 0; start < data.length;) {
    const space = data.indexOf(32, start);
    const length = data.toString('utf8', start, space);
    const end = start + Number(length);
    if (space < start || !/^[1-9]\d*$/.test(length) || end <= space + 2 || end > data.length || data[end - 1] !== 10) {
      throw new Error('invalid pax record length');
    }
    const record = data.toString('utf8', space + 1, end - 1);
    const split = record.indexOf('=');
    const key = record.slice(0, split);
    if (split < 1 || record.includes('\0')) throw new Error('invalid pax record');
    if (key === 'path') {
      if (name || split === record.length - 1) throw new Error('invalid pax path');
      name = record.slice(split + 1);
    } else if (!['mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname'].includes(key)) {
      throw new Error('unsupported pax attribute');
    }
    start = end;
  }
  return name;
}

// The entries of the runner job's state archive (a .tar.gz), or it throws. The runner job ran
// agent code, so only plain files and directories under .playbook/ and docs/playbook/ with clean
// relative names pass: a link, an absolute path, a ".." part or any other path refuses it all.
function readArchive(file) {
  const buf = zlib.gunzipSync(fs.readFileSync(file));
  const str = (b) => b.toString('utf8').replace(/\0[\s\S]*$/, '');
  const entries = [];
  let long = null;
  for (let off = 0; off + 512 <= buf.length;) {
    const h = buf.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = parseInt(str(h.subarray(124, 136)).trim() || '0', 8);
    if (!Number.isFinite(size) || size < 0) throw new Error('the state archive has a bad header');
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    const data = buf.subarray(off + 512, off + 512 + size);
    if (data.length < size) throw new Error('the state archive is truncated');
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L' || type === 'x') {
      if (long !== null || !size) throw new Error('invalid extended archive header');
      long = type === 'L' ? str(data) : paxPath(data);
      continue;
    }
    const prefix = str(h.subarray(257, 263)) === 'ustar' ? str(h.subarray(345, 500)) : '';
    const raw = long || (prefix ? `${prefix}/${str(h.subarray(0, 100))}` : str(h.subarray(0, 100)));
    long = null;
    const name = raw.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
    if (name === '' || name === '.') continue;
    const parts = name.split('/');
    const allowed = name === '.playbook' || name.startsWith('.playbook/') || name === 'docs' || name === 'docs/playbook' || name.startsWith('docs/playbook/');
    if (path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.includes('\\') || parts.some((p) => p === '..' || p === '.' || p === '') || !allowed) {
      throw new Error(`the state archive holds ${JSON.stringify(raw)}, outside .playbook/ and docs/playbook/ or not a clean relative path`);
    }
    if (type !== '0' && type !== '5') throw new Error(`the state archive holds ${JSON.stringify(raw)}, which is not a plain file or directory (type ${type})`);
    entries.push({ name, dir: type === '5', data });
  }
  if (long !== null) throw new Error('missing member after extended archive header');
  return entries;
}

// Writes the archive's entries into root, refusing to write through a symbolic link.
function unpack(root, file) {
  const entries = readArchive(file);
  const noLink = (p) => {
    let at = root;
    for (const part of path.relative(root, p).split(path.sep)) {
      at = path.join(at, part);
      let s = null;
      try { s = fs.lstatSync(at); } catch { return; }
      if (s.isSymbolicLink()) throw new Error(`${path.relative(root, at)} is a symbolic link; the state is not unpacked over it`);
    }
  };
  for (const e of entries) {
    const target = path.join(root, ...e.name.split('/'));
    noLink(target);
    if (e.dir) fs.mkdirSync(target, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, e.data);
    }
  }
  return entries.length;
}

// `pr body` or `pr title`, as the release skill uses them.
function prText(root, slug, sub, ctx) {
  let out = '';
  pr([sub, '--feature', slug], { ...ctx, cwd: root, stdout: { write: (s) => { out += s; } } });
  return out.trim() || slug;
}

// publish [--state <runner state .tar.gz>]
function publish(args, ctx) {
  const { flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  if (flags.state) {
    let n;
    try { n = unpack(root, path.resolve(ctx.cwd, flags.state)); } catch (e) { fail(`state archive refused, nothing published: ${e.message}`); }
    ctx.stdout.write(`unpacked ${n} entries of the runner state\n`);
  }
  const st = requireState(root);
  const plan = readJson(planFile(root), null);
  if (!plan || !Array.isArray(plan.queue) || !Array.isArray(plan.pr)) fail('no publish plan in .playbook/publish.json; run run --no-publish first');
  const repo = prLoop.remoteRepo(root);
  const gh = { repo, exec: gpr.ghRun(root, repo), ...(ctx.gh || {}) };
  const log = (s) => ctx.stdout.write(`${s}\n`);
  let failed = 0;
  const bad = (s) => { failed++; log(s); };

  // 1. Queue claims and questions, in the order the runner made them.
  if (plan.queue.length) {
    const src = queue.source(root, tracker.adapter(root, ctx));
    const lost = new Set();
    for (const q of plan.queue) {
      const key = String(q.claim !== undefined ? q.claim : q.ask !== undefined ? q.ask : q.finish);
      if (lost.has(key)) continue;
      try {
        if (q.claim !== undefined) {
          if (src.claim(key, String(q.runner).replace(/[^\w.-]/g, '-'))) log(`queue ${key}: claimed`);
          else throw new Error('another runner holds it; a person checks the feature started from it');
        } else if (q.ask !== undefined) {
          // The question is agent-influenced text: no hidden markers, and no @mentions that notify people.
          src.ask(key, String(q.question || '').replace(/<!--|-->/g, '').replace(/@(?=[\w-])/g, ''));
          log(`queue ${key}: a person is asked`);
        } else if (q.finish !== undefined) {
          src.finish(key);
          log(`queue ${key}: released; its feature is done`);
        }
      } catch (e) {
        if (q.claim !== undefined) lost.add(key);
        bad(`queue ${key}: ${e.message}`);
      }
    }
  }

  if (failed) return 1;

  // 2. Each released feature the runner worked on: push its branch (never forced, no hooks), open
  // its PR when it has none, and anchor its evidence ledger on the PR when something changed.
  const remote = gates.remoteOf(root);
  // Without the remote's repository, gh would open PRs, post statuses and merge in its own default one.
  if (!gh.repo) {
    bad(`the GitHub repository of remote ${remote} could not be read from its URL (https, ssh or scp form expected); nothing pushed, opened, posted or merged`);
    return 1;
  }
  const ref = gates.defaultRef(root);
  const base = ref && ref.startsWith(`refs/remotes/${remote}/`) ? ref.slice(`refs/remotes/${remote}/`.length) : null;
  const noHooks = path.join(os.tmpdir(), 'mint-playbook-no-hooks');
  const refused = new Set();
  for (const [slug, f] of Object.entries(st.features)) {
    if (!prLoop.inPrPhase(f)) continue;
    const head = prLoop.localHead(root, f.branch);
    if (!head || !base || !NAME.test(f.branch) || /^\d+$/.test(f.branch) || !NAME.test(remote) || f.branch === base) {
      refused.add(slug);
      bad(`${slug}: ${f.branch} not pushed (local head ${head || 'missing'}, remote default branch ${base || 'not found'})`);
      continue;
    }
    const v = gh.exec(['pr', 'view', f.branch, '--json', 'number,state,headRefOid']);
    if (gpr.unavailable(v)) { refused.add(slug); bad(`${slug}: PR not read (${gpr.unavailable(v)})`); continue; }
    let open = null;
    try { open = JSON.parse(v.out); } catch { /* no PR */ }
    if (open && open.number && open.state !== 'OPEN') continue; // merged or closed: the PR loop records it, and a deleted branch stays deleted
    const why = prLoop.unsafe(root, ref, f.branch);
    if (why) {
      refused.add(slug);
      const reason = `publish did not push ${f.branch}: ${why}.`;
      park(root, slug, { action: 'publish', gate: null }, reason);
      bad(`${slug}: parked (${reason})`);
      // An open PR shows it too; the park above lives only in this job's copy of the state, and
      // the runner would otherwise wait on a PR head that never moves.
      if (open && open.number && SHA.test(String(open.headRefOid))) prLoop.post(gh, open.headRefOid, 'failure', reason, log, slug);
      continue;
    }
    let moved;
    try {
      const out = execFileSync('git', ['-c', `core.hooksPath=${noHooks}`, 'push', '--porcelain', remote, `refs/heads/${f.branch}:refs/heads/${f.branch}`], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, windowsHide: true }).toString();
      moved = /^[* ]\t/m.test(out); // new branch or fast-forward; "=" is up to date
    } catch (e) { bad(`${slug}: git push ${f.branch} failed (${first(e.stderr || e.message)})`); continue; }
    if (!open || !open.number) {
      const c = gh.exec(['pr', 'create', '--base', base, '--head', f.branch, '--title', prText(root, slug, 'title', ctx), '--body', prText(root, slug, 'body', ctx)]);
      if (c.code !== 0) { bad(`${slug}: PR not opened (${first(c.err || c.out)})`); continue; }
      log(`${slug}: pushed ${f.branch} and opened ${first(c.out)}`);
      moved = true;
    } else if (moved) log(`${slug}: pushed ${head.slice(0, 7)} to ${f.branch} (PR #${open.number})`);
    const anchor = f.evidence ? `${f.evidence.count} ${f.evidence.head}` : '';
    if (moved && anchor) {
      if (!ANCHOR.test(anchor)) { bad(`${slug}: evidence anchor not posted: "${anchor}" is not "<count> sha256:<hash>"`); continue; }
      const a = gh.exec(['pr', 'comment', f.branch, '--body', `Evidence anchor for ${slug}: \`${anchor}\`\n\nCheck the ledger against it with \`playbook.js evidence verify --feature ${slug} --anchor "${anchor}"\`.`]);
      if (a.code !== 0) bad(`${slug}: evidence anchor not posted (${first(a.err || a.out)})`);
    }
  }

  // 3. Statuses and merges.
  const merges = new Map();
  for (const e of plan.pr) {
    if (!e || !st.features[e.slug] || !SHA.test(String(e.sha))) { bad(`plan entry refused: ${JSON.stringify(e)}`); continue; }
    if (e.merge) merges.set(e.slug, e.sha);
    else if (e.status === 'failure' && !prLoop.post(gh, e.sha, 'failure', String(e.description || ''), log, e.slug)) failed++;
    // A planned success is not posted: only the PR loop below posts success.
  }
  for (const [slug, sha] of merges) {
    if (refused.has(slug)) { bad(`${slug}: merge refused: its branch was refused above`); continue; }
    const f = st.features[slug];
    const head = prLoop.localHead(root, f.branch);
    if (head !== sha) { bad(`${slug}: merge refused: the runner checked ${sha.slice(0, 7)}, but ${f.branch} is at ${head ? head.slice(0, 7) : 'nothing'}`); continue; }
    const res = prLoop.step(root, slug, { gh, log, park: (reason) => park(root, slug, { action: 'pr-loop', gate: null }, reason), ctx: { tracker: tracker.none } });
    if (res !== 'merge') bad(`${slug}: not merged; the checks do not hold now (${res})`);
  }
  return failed ? 1 : 0;
}

module.exports = { publish, readArchive };
