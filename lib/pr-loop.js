'use strict';
// The runner's PR loop (L3-11): after release, a feature the runner worked on is kept until its
// pull request is merged or the feature is parked. Each step reads the PR, its CI and its review
// threads; failures become fix tasks (by policy at L0-L1, else a person decides), and the PR is
// merged only when every condition below holds. Runs in the runner process only, never from an
// agent stage. Nothing here approves a pull request or bypasses a required review.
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

const CONTEXT = 'playbook/policy';

// A feature in the PR phase: the runner worked on it, its gates and tasks are done, and its PR
// is not known to be merged. Parked ones are only checked for a merge made by a person.
const inPrPhase = (f) => !!(f && f.runner && !state.inFlight(f) && !(f.pr && f.pr.state === 'merged'));

function localHead(root, branch) {
  if (/^-/.test(String(branch))) return null;
  try { return execFileSync('git', ['rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null; } catch { return null; }
}

// A suite baseline that recorded something: failing ids or a failure count.
const baselineOk = (b) => !!(b && (Array.isArray(b.failing) || typeof b.count === 'number'));

const first = (r) => (r.err || r.out || '').split(/\r?\n/)[0] || `exit ${r.code}`;

// One step for feature slug. deps: { gh: { exec }, log(s), park(reason), ctx } where ctx is the
// CLI context used to add fix tasks. Returns what happened: wait, merged, parked, build, or merge.
function step(root, slug, deps) {
  const { gh, log, park } = deps;
  const stop = (reason) => { park(reason); log(`${slug}: parked (${reason.split('\n')[0]})`); return 'parked'; };
  const f0 = state.load(root).features[slug];
  const v = gh.exec(['pr', 'view', f0.branch, '--json', 'number,url,state,isDraft,headRefOid,reviewDecision']);
  const down = gpr.unavailable(v);
  if (down) { log(`${slug}: PR not read (${down}); trying again next run`); return 'wait'; }
  let pr = null;
  try { pr = JSON.parse(v.out); } catch { /* no PR */ }
  if (!pr || !pr.number) {
    if (f0.parked) return 'parked';
    return stop(`No pull request for ${f0.branch} (${first(v)}). Push the branch and open the PR (release-gate skill, section 3), then resume.`);
  }
  if (pr.state === 'MERGED') {
    state.update(root, (st) => { const f = st.features[slug]; f.pr = { state: 'merged', number: pr.number, url: pr.url || null, at: new Date().toISOString() }; f.parked = null; });
    log(`${slug}: PR #${pr.number} merged; feature done`);
    return 'merged';
  }
  if (f0.parked) return 'parked';
  if (pr.state !== 'OPEN') return stop(`PR #${pr.number} was closed without a merge. Reopen it and resume, or drop the feature.`);

  // (h) The checked sha: the local branch the risk is computed from must be the PR head.
  const sha = pr.headRefOid;
  const local = localHead(root, f0.branch);
  if (!sha || sha !== local) {
    return stop(`(h) PR #${pr.number} head ${sha || 'unknown'} is not the local branch ${f0.branch} (${local || 'missing'}). Push the local commits (git push) or bring the branch up to date; the runner neither pushes nor pulls.`);
  }

  const checks = gpr.checks(gh, f0.branch);
  if (checks.state === 'unavailable' || checks.state === 'error') { log(`${slug}: CI not read (${checks.why}); trying again next run`); return 'wait'; }
  if (checks.state === 'pending' && !checks.failing.length) { log(`${slug}: CI still running on PR #${pr.number}; checking again next run`); return 'wait'; }
  const threads = gpr.reviewThreads(gh, f0.branch);
  if (threads.state !== 'ok') { log(`${slug}: review threads not read (${threads.why}); trying again next run`); return 'wait'; }
  for (const u of threads.untrusted) log(`${slug}: untrusted, skipped: a comment by ${u.author} (${u.association})`);

  // (a)-(c) The tier at merge time, from the local diff and the PR's own file list.
  const d = gh.exec(['pr', 'diff', String(pr.number), '--name-only']);
  if (d.code !== 0) { log(`${slug}: PR diff not read (${first(d)}); trying again next run`); return 'wait'; }
  const prFiles = d.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const pl = policy.load(root);
  let r;
  try {
    r = state.update(root, (st) => {
      const f = st.features[slug];
      require('./cli/risk').refresh(root, f, true, slug);
      f.risk = risk.recompute(f.risk, risk.floor(prFiles, pl.policy.paths));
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
    const allowed = !pl.error && !r.controls && !r.needsHuman && policy.mayAddFixTasks(pl.policy, tier);
    if (!allowed) {
      post(gh, sha, 'failure', `fix tasks proposed; a person decides (${tier})`, log, slug);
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
  if (pl.error) why.push(`(a) the policy file is invalid: ${pl.error}`);
  else if (!policy.mayAutoMerge(pl.policy, tier, false)) why.push(`(a) the policy does not allow auto-merge at ${tier}`);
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
  const cfg = readJson(path.join(stateDir(root), 'config.json'), {}) || {};
  const strategy = cfg.mergeStrategy || 'merge';
  if (!MERGE_STRATEGIES.includes(strategy)) why.push(`mergeStrategy ${strategy} is not merge, squash or rebase`);

  if (why.length) {
    post(gh, sha, 'failure', why[0], log, slug);
    return stop(`PR #${pr.number} is not merged by the runner; a person reviews and merges it:\n${why.map((w) => `- ${w}`).join('\n')}`);
  }
  if (!post(gh, sha, 'success', `policy allows merge at ${tier}`, log, slug)) {
    return stop(`The ${CONTEXT} status could not be posted on ${sha}; the PR is not merged.`);
  }
  // (h) Nothing pushed after the check is merged: gh refuses when the head moved.
  const m = gh.exec(['pr', 'merge', String(pr.number), `--${strategy}`, '--match-head-commit', sha]);
  if (m.code !== 0) return stop(`gh pr merge failed for PR #${pr.number}: ${first(m)}`);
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

module.exports = { CONTEXT, inPrPhase, baselineOk, step };
