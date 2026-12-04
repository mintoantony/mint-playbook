'use strict';
// publish (L3-12): the privileged half of a runner in GitHub Actions. `run --no-publish` works with
// a read-only token and leaves the GitHub writes it would make in .playbook/publish.json. publish
// runs in a job that never runs Claude and holds the write token. It takes from the plan only what
// it cannot work out again:
// - queue claims and questions, made through the tracker's own queue (a claim re-reads the issue);
// - failure statuses, posted as planned, because they only block.
// Pushes and new PRs come from the state. A merge is never taken from the plan: the PR loop runs
// again here with fresh reads, and only when the feature branch is still at the head the runner checked.
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const queue = require('../queue');
const tracker = require('../tracker');
const prLoop = require('../pr-loop');
const gpr = require('../github-pr');
const gates = require('./gates');
const { readJson } = require('../store');
const { park, planFile } = require('./run');
const { pr } = require('./pr');
const { fail, requireRoot, requireState } = require('./common');

const NAME = /^\w[\w./-]*$/;
const SHA = /^[0-9a-f]{40,64}$/;
const first = (s) => String(s || '').trim().split(/\r?\n/)[0];

// The release notes and Closes lines, as `pr body` prints them.
function body(root, slug, ctx) {
  let out = '';
  pr(['body', '--feature', slug], { ...ctx, cwd: root, stdout: { write: (s) => { out += s; } } });
  return out.trim() || slug;
}

function publish(args, ctx) {
  const root = requireRoot(ctx.cwd);
  const st = requireState(root);
  const plan = readJson(planFile(root), null);
  if (!plan || !Array.isArray(plan.queue) || !Array.isArray(plan.pr)) fail('no publish plan in .playbook/publish.json; run run --no-publish first');
  const gh = { exec: gpr.ghRun(root), ...(ctx.gh || {}) };
  const log = (s) => ctx.stdout.write(`${s}\n`);
  let failed = 0;
  const bad = (s) => { failed++; log(s); };

  // 1. Queue claims and questions, in the order the runner made them.
  if (plan.queue.length) {
    const src = queue.source(root, tracker.adapter(root, ctx));
    for (const q of plan.queue) {
      const key = String(q.claim !== undefined ? q.claim : q.ask);
      try {
        if (q.claim !== undefined) {
          if (src.claim(key, String(q.runner).replace(/[^\w.-]/g, '-'))) log(`queue ${key}: claimed`);
          else bad(`queue ${key}: another runner holds it; a person checks the feature started from it`);
        } else if (q.ask !== undefined) {
          src.ask(key, String(q.question || ''));
          log(`queue ${key}: a person is asked`);
        }
      } catch (e) { bad(`queue ${key}: ${e.message}`); }
    }
  }

  // 2. Each released feature the runner worked on: push its branch (never forced, no hooks), open
  // its PR when it has none, and anchor its evidence ledger on the PR when something changed.
  const remote = gates.remoteOf(root);
  const ref = gates.defaultRef(root);
  const base = ref && ref.startsWith(`refs/remotes/${remote}/`) ? ref.slice(`refs/remotes/${remote}/`.length) : null;
  const noHooks = path.join(os.tmpdir(), 'mint-playbook-no-hooks');
  for (const [slug, f] of Object.entries(st.features)) {
    if (!prLoop.inPrPhase(f)) continue;
    const head = prLoop.localHead(root, f.branch);
    if (!head || !base || !NAME.test(f.branch) || !NAME.test(remote) || f.branch === base) {
      bad(`${slug}: ${f.branch} not pushed (local head ${head || 'missing'}, remote default branch ${base || 'not found'})`);
      continue;
    }
    const v = gh.exec(['pr', 'view', f.branch, '--json', 'number,state']);
    if (gpr.unavailable(v)) { bad(`${slug}: PR not read (${gpr.unavailable(v)})`); continue; }
    let open = null;
    try { open = JSON.parse(v.out); } catch { /* no PR */ }
    if (open && open.number && open.state !== 'OPEN') continue; // merged or closed: the PR loop records it, and a deleted branch stays deleted
    let moved;
    try {
      const out = execFileSync('git', ['-c', `core.hooksPath=${noHooks}`, 'push', '--porcelain', remote, `refs/heads/${f.branch}:refs/heads/${f.branch}`], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, windowsHide: true }).toString();
      moved = /^[* ]\t/m.test(out); // new branch or fast-forward; "=" is up to date
    } catch (e) { bad(`${slug}: git push ${f.branch} failed (${first(e.stderr || e.message)})`); continue; }
    if (!open || !open.number) {
      const c = gh.exec(['pr', 'create', '--base', base, '--head', f.branch, '--title', f.title || slug, '--body', body(root, slug, ctx)]);
      if (c.code !== 0) { bad(`${slug}: PR not opened (${first(c.err || c.out)})`); continue; }
      log(`${slug}: pushed ${f.branch} and opened ${first(c.out)}`);
      moved = true;
    } else if (moved) log(`${slug}: pushed ${head.slice(0, 7)} to ${f.branch} (PR #${open.number})`);
    if (moved && f.evidence) {
      const anchor = `${f.evidence.count} ${f.evidence.head}`;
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
    const f = st.features[slug];
    const head = prLoop.localHead(root, f.branch);
    if (head !== sha) { bad(`${slug}: merge refused: the runner checked ${sha.slice(0, 7)}, but ${f.branch} is at ${head ? head.slice(0, 7) : 'nothing'}`); continue; }
    const res = prLoop.step(root, slug, { gh, log, park: (reason) => park(root, slug, { action: 'pr-loop', gate: null }, reason), ctx: { tracker: tracker.none } });
    if (res !== 'merge') bad(`${slug}: not merged; the checks do not hold now (${res})`);
  }
  return failed ? 1 : 0;
}

module.exports = { publish };
