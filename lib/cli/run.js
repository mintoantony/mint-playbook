'use strict';
// run: the headless runner (L3-8). One fresh `claude -p` per stage, never waiting for a person:
// every stop is a park with a written reason. resume: a person's answer to a parked question.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const state = require('../state');
const queue = require('../queue');
const tracker = require('../tracker');
const headless = require('../headless');
const relay = require('../relay');
const pf = require('../preflight');
const prLoop = require('../pr-loop');
const { stateDir, featureDir, locate, rel } = require('../paths');
const { readJson, writeJsonAtomic } = require('../store');
const { fail, parseArgs, requireRoot, requireState, resolveSlug } = require('./common');

const questionsFile = (root, slug) => path.join(featureDir(root, slug), 'questions.md');

function appendQuestion(root, slug, heading, text) {
  const file = questionsFile(root, slug);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const head = fs.existsSync(file) ? '' : `# Questions for a person: ${slug}\n`;
  fs.appendFileSync(file, `${head}\n## ${heading}\n\n${text}\n`);
}

function park(root, slug, step, reason) {
  const at = new Date().toISOString();
  state.update(root, (st) => { st.features[slug].parked = { reason, at, gate: step.gate, action: step.action }; });
  appendQuestion(root, slug, `${at}: parked at ${step.action}${step.gate ? ` (gate ${step.gate})` : ''}`,
    `${reason}\n\nAnswer with approve, reject or reopen on the gate, or \`playbook.js resume --feature ${slug} <answer>\`.`);
}

// What a stage must change: the step, the gate's status, or a task's status.
const snapshot = (f, step) => JSON.stringify([step.gate, step.action, step.gate && f.gates[step.gate].status,
  Object.values(f.tasks || {}).map((t) => t && t.status)]);

function prompt(root, slug, step) {
  const q = questionsFile(root, slug);
  return [
    `Headless mint-playbook run for feature ${slug}. Do the next step only: ${step.action}${step.gate ? ` (gate ${step.gate})` : ''}.`,
    step.reason ? `The gate was rejected with this reason: ${step.reason}` : '',
    'Follow the playbook skill for this step and record progress with playbook.js as usual.',
    'Never approve, reject or reopen a gate.',
    'Before test or staging deployment require threat-check for the exact candidate and pause for human confirmation.',
    'Before frontend planning or implementation, verify one-time project theme approval after the initial spec. Reuse the existing decision across features. If missing, pause with a QUESTION.',
    'Before UX implementation or dispatch, verify manual mockup approval by the owner for the exact revision and scope. If missing or changed, stop with a QUESTION for the owner.',
    'If only a person can answer something, stop and end your reply with one line: QUESTION: <the question>.',
    (state.load(root).features[slug] || {}).lane === 'bug'
      ? 'This is the bug lane. If the bug cannot be reproduced as a failing test, stop and end with one line: QUESTION: Could not reproduce: <what was tried>.' : '',
    fs.existsSync(q) ? `Earlier questions and a person's answers are in ${rel(q, root)}.` : '',
    fs.existsSync(requestFile(root, slug)) ? `The work request this feature comes from is in ${rel(requestFile(root, slug), root)}.` : '',
  ].filter(Boolean).join('\n');
}

const requestFile = (root, slug) => path.join(featureDir(root, slug), 'request.md');

function triagePrompt(item) {
  return [
    'Triage one work item from the mint-playbook queue. Do not change any file and do not run playbook.js.',
    'Reply with exactly two lines:',
    'KIND: feature, bugfix or maintenance',
    'TIER: L0, L1, L2 or L3 (the risk of the change: L0 docs or trivial, L1 small and contained, L2 wide or sensitive, L3 security, personal data or money)',
    'If the item is unclear and only a person can say what is wanted, reply instead with one line: QUESTION: <the question>. Never guess.',
    '',
    `Title: ${item.title}`,
    '',
    item.body || '(no description)',
  ].join('\n');
}

// Runs one claude stage, answering relayed playbook.js commands while it runs. A stage that
// outlives timeoutMs is killed, so the runner never blocks.
function spawnStage(cmd, args, opts, tick, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(cmd[0], [...cmd.slice(1), ...args], { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { resolve({ code: -1, out, error: e.message }); return; }
    let timedOut = false;
    const t = setInterval(tick, 100);
    const kill = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    const end = (r) => { clearInterval(t); clearTimeout(kill); tick(); resolve(r); };
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', () => {});
    child.on('error', (e) => end({ code: -1, out, error: e.message }));
    child.on('close', (code) => end(timedOut ? { code: -1, out, error: `timed out after ${Math.round(timeoutMs / 60000)} min` } : { code, out }));
  });
}

const cents = (n) => Math.floor(n * 100) / 100;

function parseResult(out) {
  try {
    const j = JSON.parse(out);
    const c = j.total_cost_usd;
    return { text: String(j.result || ''), cost: Number.isFinite(c) && c >= 0 ? c : null, error: j.is_error ? (j.subtype || 'error') : null };
  } catch { return { text: out, cost: null, error: null }; }
}

function ensureIgnored(root, entry) {
  const file = path.join(root, '.gitignore');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (text.split(/\r?\n/).some((l) => l.trim() === entry)) return;
  fs.writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${entry}\n`);
}

// The GitHub writes a run --no-publish leaves for publish (L3-12).
const planFile = (root) => path.join(stateDir(root), 'publish.json');

// run [--once|--loop] [--max-cost <usd>] [--settings <file>] [--no-publish]
async function run(args, ctx) {
  const { flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  requireState(root);
  // --no-publish (GitHub Actions): no GitHub write at all. Queue claims and questions, statuses
  // and merges go to .playbook/publish.json, for publish in a job that never runs Claude.
  const plan = flags['no-publish'] ? { at: new Date().toISOString(), queue: [], pr: [] } : null;
  if (flags.once && flags.loop) fail('use --once or --loop, not both');
  const config = readJson(path.join(stateDir(root), 'config.json'), {}) || {};
  const check = pf.check(root, config, { ...ctx.preflight, ...(flags.settings ? { settings: flags.settings } : {}) });
  if (!check.ok) {
    ctx.stderr.write(`run: a headless run may not start\n${check.problems.map((p) => `  - ${p}`).join('\n')}\n`);
    return 1;
  }
  let cap = check.caps.run;
  if (flags['max-cost'] !== undefined) {
    const n = Number(flags['max-cost']);
    if (!(n > 0)) fail('--max-cost must be a number of dollars > 0');
    cap = Math.min(cap, n); // it may lower the configured cap, never raise it
  }
  const { main } = require('../../bin/playbook');
  const relayDir = path.join(root, relay.DIR);
  fs.mkdirSync(relayDir, { recursive: true });
  ensureIgnored(root, `${relay.DIR}/`);
  const sameRoot = (a, b) => (require('../glob').caseInsensitiveFs() ? a.toLowerCase() === b.toLowerCase() : a === b);
  const inRepo = (cwd) => { const loc = locate(cwd); return !!loc && sameRoot(path.resolve(loc.mainRoot), path.resolve(root)); };
  // suite and proof run their command inside srt; the runner records the result.
  // timeoutMs: within the stage's own limit; unset, sandbox.js's 30 minutes (the relay's wait).
  const box = { root, srt: ctx.srt || ['srt'], protected: Array.isArray(config.protected) ? config.protected : [], timeoutMs: ctx.stageTimeoutMs };
  const exec = (argv, cwd) => {
    let out = '';
    let err = '';
    // shortcut: relayed commands send no tracker events, because the runner holds the person's
    // tracker login outside the sandbox and the text would be agent-written. #4 decides how
    // headless events reach the tracker.
    const code = main(['node', 'playbook', ...argv], { cwd, tracker: require('../tracker').none, sandbox: box, fetch: ctx.fetch, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return { code, out, err };
  };
  let refused = [];
  const tick = () => { refused.push(...relay.serve(relayDir, exec, inRepo)); };
  const timeoutMs = (ctx.stageTimeoutMs || 60 * 60 * 1000); // shortcut: one hour per stage; make it config when a stage needs longer
  const env = { ...process.env, [headless.ENV]: '1', [headless.ROOT_ENV]: root, [relay.ENV]: relayDir };
  if (plan) { delete env.GH_TOKEN; delete env.GITHUB_TOKEN; } // the runner's gh token stays out of Claude's stages
  const log = (s) => ctx.stdout.write(`${s}\n`);
  let spent = 0;
  // Every git the runner starts (outside the sandbox) ignores core.fsmonitor, a command the
  // repository config could name. shortcut: only when no other GIT_CONFIG_COUNT is set.
  if (!process.env.GIT_CONFIG_COUNT) {
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false' });
  }
  const runner = `${os.hostname()}-${process.pid}-${Date.now()}`.replace(/[^\w.-]/g, '-');
  const claude = ctx.claude || ['claude'];
  const stageArgs = (text, stageCap) => ['-p', text, '--output-format', 'json', '--max-budget-usd', String(stageCap), ...(flags.settings ? ['--settings', flags.settings] : [])];
  // No feature in flight: claim the next queue item, triage it, and start a feature from it.
  // Returns false when there is nothing to take or no budget left.
  const fromQueue = async () => {
    const stageCap = cents(Math.min(check.caps.stage, cap - spent));
    if (stageCap <= 0) { log(`cost cap reached: $${spent.toFixed(2)} of $${cap}; stopping`); return false; }
    const a = tracker.adapter(root, ctx);
    let src;
    try { src = queue.source(root, a); } catch (e) { log(`nothing to do: every feature is done or parked; ${e.message}`); return false; }
    if (plan && a.name !== 'none') {
      // shortcut: the claim is taken as won here and made by publish; a runner elsewhere that
      // claims the same issue in between makes publish report it. Fine while one workflow runs the queue.
      const read = src;
      src = { ready: () => read.ready(), claim: (key, by) => { plan.queue.push({ claim: key, runner: by }); return true; }, ask: (key, question) => { plan.queue.push({ ask: key, question }); } };
    }
    // A queue failure (gh missing, signed out, offline) is logged and the run ends normally, as
    // before the queue existed; an item claimed before the failure stays claimed for a person.
    let item = null;
    let slug = null;
    let started = false;
    try {
      item = queue.take(src, runner);
      if (!item) { log('nothing to do: every feature is done or parked, and the queue is empty'); return false; }
      // The filer's preset (L3-13): human items wait for a person; a preset kind is kept, and
      // triage may raise the preset tier but never lower it. With both preset, triage is skipped.
      let t;
      if (item.bad) t = { question: `The item's preset is not understood (${item.bad}). Fix it to kind: feature, bugfix or maintenance, tier: L0 to L3, human: true or false.` };
      else if (item.human) t = { question: 'This item was filed for a person to start (for example a 3-sigma production finding). Remove its human flag (the "human: true" line in queue.md, or "human" in the issue\'s playbook-item marker) to let the runner take it, or work on it yourself.' };
      else if (item.kind && item.tier) {
        t = { kind: item.kind, tier: item.tier };
        log(`queue ${item.key}: claimed (${item.title}); preset ${t.kind}, ${t.tier}`);
      } else {
        log(`queue ${item.key}: claimed (${item.title}); triage, stage cap $${stageCap}`);
        const res = await spawnStage(claude, stageArgs(triagePrompt(item), stageCap), { cwd: root, env }, tick, timeoutMs);
        const r = parseResult(res.out);
        spent += r.cost === null ? stageCap : r.cost;
        t = res.code !== 0 || r.error ? { question: `Triage failed (${r.error || res.error || `exit ${res.code}`}); a person should check the item and put it back.` } : queue.triage(r.text);
        if (!t.question) t = { kind: item.kind || t.kind, tier: queue.maxTier(t.tier, item.tier) };
      }
      slug = queue.slugFor(item, a.name !== 'none');
      const failed = (x) => `The runner could not start feature ${slug}: ${(x.err || x.out).replace(/^playbook: /, '').trim()}`;
      let why = t.question;
      if (!why) {
        const made = exec(['feature', 'new', slug, '--title', item.title, ...(t.kind === 'bugfix' ? ['--bug'] : [])], root);
        if (made.code !== 0) why = failed(made);
        else started = true;
      }
      if (!why) {
        fs.mkdirSync(featureDir(root, slug), { recursive: true });
        fs.writeFileSync(requestFile(root, slug), `# ${item.title}\n\nQueue item ${item.key}${item.url ? ` (${item.url})` : ''}, triaged as ${t.kind} at ${t.tier}.\n\n${item.body}\n`);
        state.update(root, (s) => { s.features[slug].source = { queue: item.key, url: item.url || null }; });
        if (a.name !== 'none') tracker.linkEpic(root, slug, item.key, item.url || null);
        const proposed = exec(['risk', 'propose', t.tier, '--kind', t.kind, '--feature', slug], root);
        if (proposed.code !== 0) {
          why = failed(proposed);
          // The feature exists but has no kind or tier: it waits for the person, never runs unclassified.
          park(root, slug, { action: 'triage', gate: null }, why);
        }
      }
      if (why) {
        src.ask(item.key, why.slice(0, 2000));
        log(`queue ${item.key}: needs a person (${why.split('\n')[0]})`);
        return true;
      }
      log(`queue ${item.key}: started feature ${slug} (${t.kind}, ${t.tier})`);
      return true;
    } catch (e) {
      // A failure after feature new (request.md, the state): the feature parks, never runs
      // unclassified, and the item goes to a person, which releases the claim.
      if (started) {
        const why = `The runner could not start feature ${slug}: ${e.message}`;
        try { park(root, slug, { action: 'triage', gate: null }, why); } catch { /* the question below still reaches a person */ }
        try {
          src.ask(item.key, why.slice(0, 2000));
          log(`queue ${item.key}: needs a person (${why})`);
          return false;
        } catch { /* stays claimed, below */ }
      }
      log(`queue: ${e.message}${item ? ` (item ${item.key} stays claimed; a person must check it)` : ''}`);
      return false;
    }
  };
  // A feature from a tracker issue whose PR merged (or a person marked done): its claim is
  // released and the issue closed or moved to Done, once. In plan mode publish does it, so the
  // release is planned on every run until a read of the tracker shows it done; then it is stamped.
  // The retry stops (#76) once a planned finish has left no claim but the issue open (a person
  // reopened it, or JIRA has no Done transition), or after queue.finishRetries plans; either is
  // noted in the feature's questions.md for a person.
  const maxTries = Number(config['queue.finishRetries']) || 5;
  const stopRelease = (slug, key, released, why) => {
    state.update(root, (s) => { Object.assign(s.features[slug].source, { released, releaseNote: why }); });
    appendQuestion(root, slug, `${new Date().toISOString()}: queue item ${key} not released by the runner`, why);
    log(`queue ${key}: ${why}`);
  };
  const finishDone = () => {
    for (const [slug, f] of Object.entries(state.load(root).features)) {
      if (!f.source || f.source.released !== false) continue;
      const key = String(f.source.queue);
      try {
        // A local queue.md item stays until a person removes it, as before.
        const a = tracker.adapter(root, ctx);
        if (a.name !== 'none') {
          const src = queue.source(root, a);
          if (plan) {
            if (!src.finished(key)) {
              if (plan.queue.some((q) => q.finish === key)) continue;
              const tries = f.source.finishTries || 0;
              if (tries > 0 && src.held && !src.held(key)) {
                stopRelease(slug, key, new Date().toISOString(), `Feature ${slug} is done and its claim is released, but the issue is open (a person reopened it, or the tracker has no transition to Done). The runner leaves it as it is.`);
              } else if (tries >= maxTries) {
                stopRelease(slug, key, null, `Feature ${slug} is done, but ${tries} planned releases did not close the item or drop its claim. The runner stops trying; a person releases and closes it (publish's log says why it failed).`);
              } else {
                state.update(root, (s) => { s.features[slug].source.finishTries = tries + 1; });
                plan.queue.push({ finish: key });
                log(`queue ${key}: release left to publish; feature ${slug} is done`);
              }
              continue;
            }
          } else if (src.finish) src.finish(key);
        }
        state.update(root, (s) => { s.features[slug].source.released = new Date().toISOString(); });
        log(`queue ${key}: released; feature ${slug} is done`);
      } catch (e) { log(`queue ${key}: not released (${e.message}); trying again next run`); }
    }
  };
  const repo = prLoop.remoteRepo(root);
  const gh = { repo, exec: require('../github-pr').ghRun(root, repo), ...(ctx.gh || {}) };
  const visited = new Set(); // each PR is read once per run; pending CI is checked again next run
  headless.mark(root, runner);
  try {
    for (;;) {
      const stop = headless.stopped(root);
      if (stop) { log(`stopped by .playbook/STOP: ${stop}`); return 0; }
      finishDone();
      const st = state.load(root);
      const slug = Object.keys(st.features).find((s) => state.inFlight(st.features[s]) && !st.features[s].parked);
      if (!slug) {
        // The PR loop (L3-11): features the runner released, until merged or parked.
        const prSlug = Object.keys(st.features).find((s) => prLoop.inPrPhase(st.features[s]) && !visited.has(s));
        if (prSlug) {
          visited.add(prSlug);
          prLoop.step(root, prSlug, { gh, log, park: (reason) => park(root, prSlug, { action: 'pr-loop', gate: null }, reason), ctx: { tracker: tracker.none, sandbox: box }, ...(plan ? { plan: plan.pr } : {}) });
          finishDone();
          if (!flags.loop) return 0;
          continue;
        }
        if (!(await fromQueue()) || !flags.loop) return 0;
        continue;
      }
      // The PR loop keeps only features the runner worked on.
      if (!st.features[slug].runner) state.update(root, (s) => { s.features[slug].runner = true; });
      const step = state.currentStep(st, slug, root);
      if (step.action === 'await-approval') {
        const r = exec(['approve-by-policy', step.gate, '--feature', slug], root);
        if (r.code === 0) log(`${slug}: ${step.gate} approved by policy`);
        else {
          park(root, slug, step, `Gate ${step.gate} needs a person: ${(r.err || r.out).replace(/^playbook: /, '').trim()}`);
          log(`${slug}: parked at gate ${step.gate}`);
        }
      } else {
        const stageCap = cents(Math.min(check.caps.stage, cap - spent));
        if (stageCap <= 0) { log(`cost cap reached: $${spent.toFixed(2)} of $${cap}; stopping`); return 0; }
        const before = snapshot(st.features[slug], step);
        const hookParks = headless.parked(root).length;
        refused = [];
        log(`${slug}: ${step.action}${step.gate ? ` (gate ${step.gate})` : ''}, stage cap $${stageCap}`);
        const res = await spawnStage(claude, stageArgs(prompt(root, slug, step), stageCap), { cwd: root, env }, tick, timeoutMs);
        const r = parseResult(res.out);
        spent += r.cost === null ? stageCap : r.cost; // unknown cost counts as the whole stage cap
        const after = state.load(root);
        const question = /^QUESTION:\s*(.+)$/m.exec(r.text);
        const parkedByHook = headless.parked(root).slice(hookParks).map((p) => `${p.tool}: ${p.reason}`);
        let reason = null;
        if (question) reason = `Question: ${question[1].trim()}`;
        else if (parkedByHook.length) reason = `Needs a person:\n${parkedByHook.map((p) => `- ${p}`).join('\n')}`;
        else if (refused.length) reason = `The stage needed commands the runner refuses:\n${refused.map((p) => `- ${p}`).join('\n')}`;
        else if (res.code !== 0 || r.error) reason = `The stage failed (${r.error || res.error || `exit ${res.code}`}).`;
        else if (snapshot(after.features[slug], step) === before) reason = `No progress at ${step.action}; the stage changed nothing in the playbook state.`;
        if (reason) { park(root, slug, step, reason); log(`${slug}: parked (${reason.split('\n')[0]})`); }
      }
      if (!flags.loop) return 0;
    }
  } finally {
    tick();
    headless.clear(root);
    if (plan) writeJsonAtomic(planFile(root), plan);
  }
}

// resume [--feature <slug>] [--done] <answer...>: a person answers a parked question; the next run continues.
// --done: a person ends a feature parked in the PR loop (its PR merged elsewhere, for example).
// Person-only, as resume is: the relay refuses resume and H1 denies it to agents.
function resume(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const st = requireState(root);
  const slug = resolveSlug(st, flags);
  if (!st.features[slug].parked) fail(`${slug} is not parked`);
  const answer = pos.join(' ').trim();
  if (!answer) fail(`usage: resume [--feature <slug>] ${flags.done ? '--done <why it is done...>' : '<answer...>'}`);
  if (flags.done) {
    if (!prLoop.inPrPhase(st.features[slug])) fail(`${slug} is not in the PR loop; --done ends only a feature parked on its pull request`);
    const who = ['user.name', 'user.email'].map((k) => { try { return execFileSync('git', ['config', k], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return ''; } }).filter(Boolean).join(' ') || os.userInfo().username;
    const at = new Date().toISOString();
    state.update(root, (s) => {
      const f = s.features[slug];
      f.pr = { ...(f.pr || {}), state: 'merged', by: 'human', reason: answer, at };
      f.parked = null;
      prLoop.releaseDue(f);
      require('../evidence').record(root, slug, f, 'done', { by: 'human', who, reason: answer });
    });
    appendQuestion(root, slug, `${at}: marked done by a person (${who})`, answer);
    ctx.stdout.write(`${slug} done; the PR loop no longer reads it${st.features[slug].source ? ', and the next run releases its queue item' : ''}\n`);
    return 0;
  }
  appendQuestion(root, slug, `${new Date().toISOString()}: answer from a person`, answer);
  state.update(root, (s) => {
    const f = s.features[slug];
    // A PR-loop park ends the wait on that head: the next run times pending CI from now again.
    if (prLoop.inPrPhase(f)) delete f.prSeen;
    f.parked = null;
  });
  ctx.stdout.write(`${slug} resumed; the next run continues it\n`);
  return 0;
}

module.exports = { run, resume, park, planFile };
