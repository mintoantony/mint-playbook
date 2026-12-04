'use strict';
// The runner's PR loop (L3-11): after release, a feature the runner worked on is kept until its
// pull request is merged or the feature is parked. Each step reads the PR, its CI and its review
// threads; failures become fix tasks (by policy at L0-L1, else a person decides), and the PR is
// merged only when every condition below holds. Runs in the runner process only, never from an
// agent stage. Nothing here approves a pull request or bypasses a required review.
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const state = require('./state');
const risk = require('./risk');
const policy = require('./policy');
const evidence = require('./evidence');
const gpr = require('./github-pr');
const { MERGE_STRATEGIES } = require('./git');
const { stateDir } = require('./paths');
const { readJson } = require('./store');
const { decideSecrets } = require('./guards');

const gates = require('./cli/gates');

const CONTEXT = 'playbook/policy';
const GRACE_MS = 10 * 60 * 1000; // how long "no checks reported" on a new head counts as CI not started yet

// A feature in the PR phase: the runner worked on it, its gates and tasks are done, and its PR
// is not known to be merged. Parked ones are only checked for a merge made by a person.
const inPrPhase = (f) => !!(f && f.runner && !state.inFlight(f) && !(f.pr && f.pr.state === 'merged'));

function localHead(root, branch) {
  if (/^-/.test(String(branch))) return null;
  try { return execFileSync('git', ['rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null; } catch { return null; }
}

function ancestor(root, a, b) {
  try { execFileSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: root, stdio: 'ignore' }); return true; } catch { return false; }
}

// The GitHub repository of a remote URL (https, ssh or scp form) as HOST/OWNER/NAME, the form
// GH_REPO takes, or null when it is none of those (a local path, for example).
function repoOf(url) {
  const m = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:@]+)(?::\d+)?\/|(?:[^@/]+@)?([^/:@]+):)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(url || '').trim());
  return m ? `${m[1] || m[2]}/${m[3]}/${m[4]}`.toLowerCase() : null;
}

// The repository of the configured remote, which every gh call of the PR loop and publish is
// pinned to (GH_REPO), so the PR, its checks and the policy come from one place. Null: park.
function remoteRepo(root) {
  const remote = gates.remoteOf(root);
  if (!/^\w[\w./-]*$/.test(remote)) return null;
  try { return repoOf(execFileSync('git', ['remote', 'get-url', remote], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString()); } catch { return null; }
}

// The PR loop's limit on checks that stay pending, in hours (config prPendingHours).
const PENDING_HOURS = 24;

// Updates <remote>/<base> from the remote. Returns null, or why it failed. Hooks are pointed at a
// directory that does not exist, so no repository hook (reference-transaction) runs.
function fetchBase(root, base, remote) {
  const name = /^\w[\w./-]*$/;
  if (!base || !name.test(base)) return `not a branch name: ${base}`;
  if (!remote || !name.test(remote)) return `not a remote name: ${remote}`;
  const noHooks = path.join(os.tmpdir(), 'mint-playbook-no-hooks');
  try {
    execFileSync('git', ['-c', `core.hooksPath=${noHooks}`, 'fetch', '-q', '--no-tags', remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, windowsHide: true });
    return null;
  } catch (e) { return String(e.stderr || e.message).trim().split(/\r?\n/)[0] || 'git fetch failed'; }
}

// Why a branch must not be pushed with the write token, or null: its diff against the remote
// default branch touches a control path (a workflow could then take the token), or adds text
// that looks like a secret (H4's patterns).
function unsafe(root, baseRef, branch) {
  const range = `${baseRef}...refs/heads/${branch}`;
  const git = (args) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, windowsHide: true }).toString();
  let files;
  let diff;
  try {
    files = git(['diff', '--no-renames', '--name-only', '-z', range]).split('\0').filter(Boolean);
    diff = git(['diff', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', range]);
  } catch (e) { return `its diff against ${baseRef} could not be read (${String(e.stderr || e.message).trim().split(/\r?\n/)[0]})`; }
  const fl = risk.floor(files);
  if (fl.controls) return `it changes a control path (${fl.reasons.filter((r) => /control path/.test(r)).join('; ')}); a person reviews and pushes it`;
  const added = diff.split(/\r?\n/).filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n');
  if (decideSecrets({ toolName: 'Write', content: added })) return 'its diff adds text that looks like a secret (key or token); a person checks it';
  return null;
}

// A suite baseline that recorded something: failing ids or a failure count.
const baselineOk = (b) => !!(b && (Array.isArray(b.failing) || typeof b.count === 'number'));

const first = (r) => (r.err || r.out || '').split(/\r?\n/)[0] || `exit ${r.code}`;

// One step for feature slug. deps: { gh: { exec, repo }, log(s), park(reason), ctx, now?, fetch?, plan? } where ctx is the
// CLI context used to add fix tasks and gh.repo the remote's repository (remoteRepo), which gh is
// pinned to. Returns what happened: wait, merged, parked, build, merge, or
// planned (with plan: the statuses and the merge are pushed to it instead of sent to GitHub).
function step(root, slug, deps) {
  const { gh, log, park } = deps;
  const stop = (reason) => { park(reason); log(`${slug}: parked (${reason.split('\n')[0]})`); return 'parked'; };
  const f0 = state.load(root).features[slug];
  const now = deps.now || Date.now;
  if (!gh.repo) {
    if (f0.parked) return 'parked';
    return stop(`The GitHub repository of remote ${gates.remoteOf(root)} could not be read from its URL (https, ssh or scp form expected), so gh would use its own default repository. Fix the remote (git remote -v) or config remote, then resume.`);
  }
  const v = gh.exec(['pr', 'view', f0.branch, '--json', 'number,url,state,isDraft,headRefOid,baseRefName,isCrossRepository,reviewDecision']);
  const down = gpr.unavailable(v);
  if (down) { log(`${slug}: PR not read (${down}); trying again next run`); return 'wait'; }
  let pr = null;
  try { pr = JSON.parse(v.out); } catch { /* no PR */ }
  if (!pr || !pr.number) {
    if (f0.parked) return 'parked';
    return stop(`No pull request for ${f0.branch} (${first(v)}). Push the branch and open the PR (release-gate skill, section 3), then resume.`);
  }
  // gh is pinned to the remote's repository; a PR from anywhere else is never this feature's.
  const at = /^https?:\/\/([^/]+)\/([\w.-]+)\/([\w.-]+)\/pull\/\d+/.exec(String(pr.url || ''));
  const prRepo = at ? `${at[1]}/${at[2]}/${at[3]}`.toLowerCase() : null;
  if (prRepo !== gh.repo) {
    if (f0.parked) return 'parked';
    return stop(`PR #${pr.number} is in ${prRepo || 'an unknown repository'}, not in ${gh.repo}, the repository of remote ${gates.remoteOf(root)}. A person checks which repository the PR belongs to.`);
  }
  // Only a PR from this repository into the remote default branch (the one the policy is read
  // from) counts, and a merged one only when it merged this feature's tip: an old PR from a
  // reused branch name is not this feature's work.
  const ref = gates.defaultRef(root);
  const remote = gates.remoteOf(root);
  const prefix = `refs/remotes/${remote}/`;
  const base = ref && ref.startsWith(prefix) ? ref.slice(prefix.length) : null;
  const local = localHead(root, f0.branch);
  const where = `base ${pr.baseRefName || 'unknown'}${pr.isCrossRepository === false ? '' : ' from another repository'}`;
  const samePlace = !!base && pr.baseRefName === base && pr.isCrossRepository === false;
  if (pr.state === 'MERGED') {
    if (!samePlace || !pr.headRefOid || pr.headRefOid !== local) {
      if (f0.parked) return 'parked';
      return stop(`PR #${pr.number} for ${f0.branch} is merged, but it is not this feature's work (${where}, head ${pr.headRefOid || 'unknown'}; want base ${base || 'none found'} and head ${local || 'missing'}). Open a PR from the current branch, then resume.`);
    }
    state.update(root, (st) => { const f = st.features[slug]; f.pr = { state: 'merged', number: pr.number, url: pr.url || null, at: new Date().toISOString() }; f.parked = null; });
    log(`${slug}: PR #${pr.number} merged; feature done`);
    return 'merged';
  }
  if (f0.parked) return 'parked';
  if (pr.state !== 'OPEN') return stop(`PR #${pr.number} was closed without a merge. Reopen it and resume, or drop the feature.`);
  if (!samePlace) return stop(`PR #${pr.number} has ${where}; the runner handles only PRs from this repository into the remote default branch (${base || 'none found'}). A person reviews and merges it.`);

  // (h) The checked sha: the local branch the risk is computed from must be the PR head.
  const sha = pr.headRefOid;
  // With deps.plan (run --no-publish) every GitHub write is left in the plan for publish.
  const status = (st, d) => (deps.plan ? (deps.plan.push({ slug, sha, status: st, description: d }), true) : post(gh, sha, st, d, log, slug));
  if (!sha || sha !== local) {
    // In Actions publish pushes the local commits after this run, so a head behind local waits.
    if (deps.plan && sha && local && ancestor(root, sha, local)) {
      // ...unless publish refuses to push them (see unsafe): then a person pushes, and the feature parks.
      const why = ref && unsafe(root, ref, f0.branch);
      if (why) return stop(`PR #${pr.number}: publish will not push ${f0.branch}: ${why}.`);
      log(`${slug}: local commits not on PR #${pr.number} yet; publish pushes them`);
      return 'wait';
    }
    return stop(`(h) PR #${pr.number} head ${sha || 'unknown'} is not the local branch ${f0.branch} (${local || 'missing'}). Push the local commits (git push) or bring the branch up to date; the runner neither pushes nor pulls.`);
  }

  const checks = gpr.checks(gh, f0.branch);
  if (checks.state === 'unavailable' || checks.state === 'error') { log(`${slug}: CI not read (${checks.why}); trying again next run`); return 'wait'; }
  const cfg = readJson(path.join(stateDir(root), 'config.json'), {}) || {};
  const waiting = checks.state === 'pending' && !checks.failing.length;
  if (waiting || checks.state === 'none') {
    // Both are measured from when the runner first saw this sha without a result (runner state only).
    const seen = f0.prSeen && f0.prSeen.sha === sha ? Date.parse(f0.prSeen.at) : null;
    if (seen === null) state.update(root, (st) => { st.features[slug].prSeen = { sha, at: new Date(now()).toISOString() }; });
    const age = seen === null ? 0 : now() - seen;
    if (waiting) {
      // A check stuck pending would wait forever, with no one told: past the limit, it parks.
      const hours = cfg.prPendingHours || PENDING_HOURS;
      if (age < hours * 3600000) { log(`${slug}: CI still running on PR #${pr.number}; checking again next run`); return 'wait'; }
      status('failure', `CI pending for more than ${hours} h`);
      return stop(`CI on PR #${pr.number} has been pending for more than ${hours} h (since ${f0.prSeen.at}) at ${sha}. A person checks the stuck checks; push or re-run CI, then resume (config prPendingHours sets the limit).`);
    }
    // Right after a push CI may not have reported yet: wait a grace period.
    if (age < GRACE_MS) { log(`${slug}: no CI checks reported yet on PR #${pr.number}; checking again next run`); return 'wait'; }
  }
  const threads = gpr.reviewThreads(gh, f0.branch);
  if (threads.state === 'unavailable') { log(`${slug}: review threads not read (${threads.why}); trying again next run`); return 'wait'; }
  if (threads.state !== 'ok') {
    status('failure', `review threads not read: ${threads.why}`);
    return stop(`(g) The review threads of PR #${pr.number} could not all be read (${threads.why}); a person reviews and merges it.`);
  }
  for (const u of threads.untrusted) log(`${slug}: untrusted, skipped: a comment by ${u.author} (${u.association})`);

  // The shared policy, read as approve-by-policy reads it: both where the feature started and at
  // the remote tip must allow. A policy only in the working tree or a local commit grants nothing.
  // The remote-tip policy is read from <remote>/<default> as fetched now: a stale copy could be
  // looser than the policy on the shared branch, so a failed fetch parks.
  const fetched = (deps.fetch || fetchBase)(root, base, remote);
  if (fetched) {
    status('failure', `could not fetch ${base}`);
    return stop(`git fetch ${remote} ${base} failed (${fetched}); the policy at the remote tip may be stale, so the runner neither merges nor adds fix tasks. Resume when the remote is reachable.`);
  }
  let bp = null;
  let bpErr = null;
  try { bp = gates.basePolicy(root, f0); } catch (e) { bpErr = e.message; }
  const pols = bp ? [[bp.p, 'where the feature started'], [bp.tipP, 'at the tip of the remote default branch']] : [];
  const paths = bp ? [...bp.p.paths, ...bp.tipP.paths] : [];

  // (a)-(c) The tier at merge time, from the local diff and the PR's own file list.
  const d = gh.exec(['pr', 'diff', String(pr.number), '--name-only']);
  if (d.code !== 0) { log(`${slug}: PR diff not read (${first(d)}); trying again next run`); return 'wait'; }
  const prFiles = d.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  let r;
  try {
    r = state.update(root, (st) => {
      const f = st.features[slug];
      require('./cli/risk').refresh(root, f, true, slug);
      f.risk = risk.recompute(f.risk, risk.floor(prFiles, paths));
      evidence.recordTier(root, slug, f);
      return f.risk;
    });
  } catch (e) { return stop(`The risk tier could not be computed at merge time: ${e.message}`); }
  const tier = risk.effective(r);

  // Fix tasks: proposals not already a fix task (open or done) are added by policy, or park.
  const f1 = state.load(root).features[slug];
  const known = new Set((f1.extraTasks || []).map((t) => t.title));
  const prOwns = (p) => (p.owns.length ? p.owns : prFiles);
  const { ciFixes, commentFixes, propose } = require('./cli/pr');
  const fresh = [...ciFixes(checks.failing), ...commentFixes(threads.proposals)].filter((p) => !known.has(p.title)).map((p) => ({ ...p, owns: prOwns(p) }));
  if (fresh.length) {
    const list = fresh.map((p) => `- ${p.title} (${p.detail})`).join('\n');
    const allowed = !!bp && !r.controls && !r.needsHuman && pols.every(([p]) => policy.mayAddFixTasks(p, tier));
    if (!allowed) {
      status('failure', `fix tasks proposed; a person decides (${tier})`);
      return stop(`PR #${pr.number} needs fixes, and the policy does not let the runner accept fix tasks at ${tier}${r.controls ? ' with a control path in the diff' : ''}. Proposed:\n${list}\nAdd them with playbook.js pr checks --add / pr comments --add (or task add), then resume.`);
    }
    let out = '';
    const ctx = { ...deps.ctx, cwd: root, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { out += s; } } };
    try {
      propose(fresh, { flags: { add: true }, root, slug, f: f1 }, ctx);
    } catch (e) { return stop(`The runner could not add the fix tasks: ${e.message}\nProposed:\n${list}`); }
    log(`${slug}: ${fresh.length} fix task(s) added by policy at ${tier}; back to build`);
    return 'build';
  }

  // Every condition for a merge, each with its reason when it fails.
  const why = [];
  if (bpErr) why.push(`(a) no shared policy: ${bpErr}`);
  for (const [p, at] of pols) if (!policy.mayAutoMerge(p, tier, false)) why.push(`(a) the policy ${at} does not allow auto-merge at ${tier}`);
  if (risk.rank(tier) > 1) why.push(`(b) the tier is ${tier}; L2 and above never auto-merge`);
  if (r.controls) why.push('(c) the diff touches a control path');
  if (r.needsHuman) why.push(r.needsHuman);
  const ev = evidence.verify(root, slug, state.load(root).features[slug]);
  if (ev.length) why.push(`(d) evidence does not verify: ${ev[0]}`);
  if (!baselineOk(f1.baseline)) why.push('(e) the suite baseline is empty (run suite baseline)');
  if (checks.state !== 'pass') why.push(`(f) CI is not green (${checks.failing.length ? `${checks.failing.length} failing` : checks.state === 'none' ? 'no checks reported' : checks.state})`);
  if (threads.proposals.length) why.push(`(g) ${threads.proposals.length} unresolved review thread(s) from collaborators`);
  if (pr.isDraft) why.push('the PR is a draft');
  // Required reviews stay with people: the runner never approves and never bypasses them.
  if (pr.reviewDecision && pr.reviewDecision !== 'APPROVED') why.push(`review is ${pr.reviewDecision}; a person reviews the PR`);
  const strategy = cfg.mergeStrategy || 'merge';
  if (!MERGE_STRATEGIES.includes(strategy)) why.push(`mergeStrategy ${strategy} is not merge, squash or rebase`);

  if (why.length) {
    status('failure', why[0]);
    return stop(`PR #${pr.number} is not merged by the runner; a person reviews and merges it:\n${why.map((w) => `- ${w}`).join('\n')}`);
  }
  if (!status('success', `policy allows merge at ${tier}`)) {
    return stop(`The ${CONTEXT} status could not be posted on ${sha}; the PR is not merged.`);
  }
  if (deps.plan) {
    deps.plan.push({ slug, sha, merge: { number: pr.number, strategy, tier } });
    log(`${slug}: PR #${pr.number} may merge by policy (${strategy}, ${tier}, ${sha.slice(0, 7)}); left to publish`);
    return 'planned';
  }
  // (h) Nothing pushed after the check is merged: gh refuses when the head moved.
  const m = gh.exec(['pr', 'merge', String(pr.number), `--${strategy}`, '--match-head-commit', sha]);
  if (m.code !== 0) {
    status('failure', `merge failed: ${first(m)}`);
    return stop(`gh pr merge failed for PR #${pr.number}: ${first(m)}`);
  }
  state.update(root, (st) => { st.features[slug].pr = { state: 'merged', number: pr.number, url: pr.url || null, at: new Date().toISOString(), by: 'policy', tier, sha }; });
  log(`${slug}: PR #${pr.number} merged by policy (${strategy}, ${tier}, ${sha.slice(0, 7)})`);
  return 'merge';
}

// The playbook/policy commit status on the PR head. Returns whether it was posted.
function post(gh, sha, st, description, log, slug) {
  const r = gh.exec(['api', '-X', 'POST', `repos/{owner}/{repo}/statuses/${sha}`, '-f', `state=${st}`, '-f', `context=${CONTEXT}`, '-f', `description=${gpr.oneLine(description, 140)}`]);
  if (r.code !== 0) log(`${slug}: ${CONTEXT} status not posted (${first(r)})`);
  return r.code === 0;
}

module.exports = { CONTEXT, inPrPhase, baselineOk, step, post, localHead, unsafe, fetchBase, repoOf, remoteRepo };
