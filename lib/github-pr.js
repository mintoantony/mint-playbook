'use strict';
// The feature's pull request on GitHub, through the gh CLI and its login (#4): the issues the PR
// closes, CI checks and unresolved review threads as fix-task proposals. Nothing here changes the
// state; the CLI (lib/cli/pr.js) decides what to add. The runner's PR loop (L3-11, #18) reads the
// same results, so trust is decided here: only collaborators' review comments become proposals.
const { spawnSync, execFileSync } = require('node:child_process');
const { readMap } = require('./tracker');

// The GitHub repository of a remote URL (https, ssh or scp form) as HOST/OWNER/NAME, the form
// GH_REPO takes, or null when it is none of those (a local path, for example).
function repoOf(url) {
  const m = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:@]+)(?::\d+)?\/|(?:[^@/]+@)?([^/:@]+):)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(url || '').trim());
  return m ? `${m[1] || m[2]}/${m[3]}/${m[4]}`.toLowerCase() : null;
}

// The configured remote (config remote, default origin).
const remoteOf = (root) => require('./cli/git').readConfig(root).remote || 'origin';

// The repository of the configured remote, which gh calls are pinned to (GH_REPO), so the PR,
// its checks and the policy come from one place. Null: the PR loop and publish refuse.
function remoteRepo(root) {
  const remote = remoteOf(root);
  if (!/^\w[\w./-]*$/.test(remote)) return null;
  try { return repoOf(execFileSync('git', ['remote', 'get-url', remote], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString()); } catch { return null; }
}

// remoteRepo for the person-run paths (pr checks, pr comments, metrics, the github tracker):
// without it they fall back to gh's own default repository, with a warning, and go on.
function personRepo(root, stderr = process.stderr) {
  const repo = remoteRepo(root);
  if (!repo) stderr.write(`playbook: warning: the GitHub repository of remote ${remoteOf(root)} could not be read from its URL (https, ssh or scp form expected); gh uses its own default repository.\n`);
  return repo;
}

// The environment that pins gh to repo: GH_REPO for gh pr and the {owner}/{repo} placeholders
// of gh api, and GH_HOST, since gh api takes its host from GH_HOST, not GH_REPO (a GH_HOST
// inherited from the environment is dropped for github.com, so gh api does not follow it).
function ghEnv(repo) {
  if (!repo) return undefined;
  const host = repo.split('/')[0];
  const env = { ...process.env, GH_REPO: repo, GH_HOST: host };
  if (host === 'github.com') for (const k of Object.keys(env)) if (k.toUpperCase() === 'GH_HOST') delete env[k];
  return env;
}

// gh exec seam: (args) -> { code, out, err }. A missing gh is code null with err set.
// repo (HOST/OWNER/NAME): every call is pinned to it (ghEnv) instead of gh's default repository.
function ghRun(root, repo) {
  const env = ghEnv(repo);
  return (args) => {
    const r = spawnSync('gh', args, { cwd: root, env, encoding: 'utf8', timeout: 60000, windowsHide: true });
    if (r.error && r.error.code === 'ENOENT') return { code: null, out: '', err: 'gh is not installed; install the GitHub CLI and run gh auth login' };
    if (r.error) return { code: null, out: '', err: r.error.message };
    return { code: r.status, out: r.stdout || '', err: (r.stderr || '').trim() };
  };
}

// Why gh cannot answer at all (missing, logged out), or null.
function unavailable(r) {
  if (r.code === null) return r.err;
  if (/gh auth login|not logged in|authentication|HTTP 401/i.test(r.err)) return `gh is not logged in; run gh auth login (${r.err.split(/\r?\n/)[0]})`;
  return null;
}

// Why gh will never reach the host of repo, or null. A host other than github.com that gh has no
// login for (an ssh alias such as work-github, read from the remote URL) fails on every run, so
// the PR loop parks instead of waiting. Asked only after r, a gh call, failed.
function hostUnknown(gh, repo, r) {
  const host = String(repo || '').split('/')[0];
  if (r.code === 0 || r.code === null || !host || host === 'github.com') return null;
  if (!/^[A-Za-z0-9.-]+$/.test(host)) return `the remote URL names host ${JSON.stringify(host)}, which is not a host name gh can use`;
  const a = gh.exec(['auth', 'status', `--hostname=${host}`]);
  if (a.code === 0 || !/not logged in/i.test(`${a.err}\n${a.out}`)) return null;
  return `gh has no login for host ${host}, read from the remote URL (${r.err.split(/\r?\n/)[0] || `exit ${r.code}`}). If ${host} is an ssh alias (a Host entry in ~/.ssh/config), put the real host in the remote URL (git remote set-url; core.sshCommand can keep the ssh key); for GitHub Enterprise, run gh auth login --hostname ${host}`;
}

const ref = (key) => (/^\d+$/.test(String(key)) ? `#${key}` : String(key));

// "Closes #n" for each mapped requirement issue and the queue issue the feature came from.
// shortcut: every mapped requirement counts as covered, since tasks validate refuses a requirement
// no task covers; read task covers here if partial releases ever exist.
function closes(root, slug, f) {
  const items = (readMap(root).features[slug] || { items: {} }).items;
  const nums = Object.entries(items).filter(([k, v]) => /^R\d+$/.test(k) && v && /^\d+$/.test(String(v.key))).map(([, v]) => String(v.key));
  // Only a queue item from the GitHub tracker is an issue (its url is the issue's): a local
  // queue.md key can be numeric too, and must never close an unrelated issue.
  const src = (f && f.source) || {};
  const q = src.queue === undefined || src.queue === null ? '' : String(src.queue);
  if (/^\d+$/.test(q) && typeof src.url === 'string' && new RegExp(`/issues/${q}/?$`).test(src.url)) nums.push(q);
  return [...new Set(nums)].map((n) => `Closes #${n}`);
}

// The commit body line for a task's mapped issue, or ''.
function issueRef(root, slug, taskId) {
  const t = (readMap(root).features[slug] || { items: {} }).items[`task:${taskId}`];
  return t && t.key ? `Refs ${ref(t.key)}` : '';
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// gh pr checks buckets; only pass and skipping are green.
const BUCKETS = ['pass', 'skipping', 'fail', 'cancel', 'pending'];

// The PR's checks, polled until none is pending or waitMs has passed.
// -> { state: 'pass'|'fail'|'pending'|'none'|'unavailable'|'error', failing: [{ name, link }], why }
function checks(gh, branch, { waitMs = 0, pollMs = 20000, sleep = sleepSync, now = Date.now } = {}) {
  const end = now() + waitMs;
  for (;;) {
    // gh exits 1 when a check failed and 8 while one is pending; the JSON is printed either way.
    const r = gh.exec(['pr', 'checks', branch, '--json', 'name,bucket,link,workflow']);
    const why = unavailable(r);
    if (why) return { state: 'unavailable', failing: [], why };
    let list;
    try { list = JSON.parse(r.out); } catch {
      if (/no checks reported/i.test(r.err)) return { state: 'none', failing: [] };
      return { state: 'error', failing: [], why: r.err.split(/\r?\n/)[0] || `gh pr checks exit ${r.code}` };
    }
    // Fail closed: a result that is not a list, or a check gh cannot place, is never a pass.
    if (!Array.isArray(list)) return { state: 'error', failing: [], why: 'gh pr checks gave no list of checks' };
    const odd = list.find((c) => !c || !BUCKETS.includes(c.bucket));
    if (odd) return { state: 'error', failing: [], why: `a check with an unknown result (${odd && odd.bucket})` };
    const failing = list.filter((c) => c.bucket === 'fail' || c.bucket === 'cancel').map((c) => ({ name: c.workflow ? `${c.workflow} / ${c.name}` : c.name, link: c.link || null }));
    const pending = list.some((c) => c.bucket === 'pending');
    if (!pending) return { state: failing.length ? 'fail' : list.length ? 'pass' : 'none', failing };
    if (now() >= end) return { state: 'pending', failing };
    sleep(Math.min(pollMs, Math.max(0, end - now())));
  }
}

// MEMBER is left out: an organisation member may have no write access to the repository.
const TRUSTED = new Set(['OWNER', 'COLLABORATOR']);
const QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved path line comments(first:50){pageInfo{hasNextPage} nodes{author{login} authorAssociation body url}}}}}}}`;
// One line of untrusted text, safe to print and to use as a task title.
const oneLine = (s, n) => {
  // Bidi overrides and zero-width characters are dropped, so the text reads as it is.
  const t = String(s || '').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// The PR's unresolved review threads. Each thread whose first collaborator comment exists becomes
// one proposal; every comment from anyone else is reported as untrusted and never used.
// shortcut: reads the first 100 threads and 50 comments per thread, and is an error past that (an
// unseen thread must not pass as resolved); page with cursors if PRs grow past that.
// -> { state: 'ok'|'unavailable'|'error', why, proposals: [{ path, line, author, url, text }], untrusted: [{ author, association, url }] }
function reviewThreads(gh, branch) {
  const v = gh.exec(['pr', 'view', branch, '--json', 'url']);
  const why = unavailable(v);
  if (why) return { state: 'unavailable', why, proposals: [], untrusted: [] };
  let m;
  try { m = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(JSON.parse(v.out).url); } catch { m = null; }
  if (!m) return { state: 'error', why: v.err.split(/\r?\n/)[0] || `no pull request for ${branch}`, proposals: [], untrusted: [] };
  // --hostname: the PR's own host (GitHub Enterprise too); gh api graphql defaults to github.com.
  const r = gh.exec(['api', 'graphql', '--hostname', m[1], '-f', `query=${QUERY}`, '-f', `owner=${m[2]}`, '-f', `name=${m[3]}`, '-F', `number=${m[4]}`]);
  const why2 = unavailable(r);
  if (why2) return { state: 'unavailable', why: why2, proposals: [], untrusted: [] };
  let threads;
  let more = false;
  try {
    const rt = JSON.parse(r.out).data.repository.pullRequest.reviewThreads;
    threads = rt.nodes;
    if (!Array.isArray(threads)) throw new Error('no nodes');
    more = !!(rt.pageInfo && rt.pageInfo.hasNextPage) || threads.some((t) => t && t.comments && t.comments.pageInfo && t.comments.pageInfo.hasNextPage);
  } catch {
    return { state: 'error', why: r.err.split(/\r?\n/)[0] || 'gh api graphql gave no review threads', proposals: [], untrusted: [] };
  }
  if (more) return { state: 'error', why: 'more than 100 review threads or 50 comments in a thread; a person reads them', proposals: [], untrusted: [] };
  const proposals = [];
  const untrusted = [];
  for (const t of threads) {
    if (t.isResolved) continue;
    let first = null;
    for (const c of (t.comments && t.comments.nodes) || []) {
      const author = (c.author && c.author.login) || 'ghost';
      if (!TRUSTED.has(c.authorAssociation)) untrusted.push({ author, association: c.authorAssociation || 'NONE', url: c.url || null });
      else if (!first) first = { path: t.path || null, line: t.line || null, author, url: c.url || null, text: oneLine(c.body, 2000) };
    }
    if (first) proposals.push(first);
  }
  return { state: 'ok', proposals, untrusted };
}

module.exports = { TRUSTED, repoOf, remoteRepo, personRepo, ghEnv, ghRun, unavailable, hostUnknown, closes, issueRef, checks, reviewThreads, oneLine };
