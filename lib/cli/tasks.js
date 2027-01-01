'use strict';
const tracker = require('../tracker');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const tasksLib = require('../tasks');
const glob = require('../glob');
const state = require('../state');
const evidence = require('../evidence');
const { rel, stateDir, featureDir, worktreeRoot } = require('../paths');
const { readJson, writeJsonAtomic, withLock } = require('../store');
const { fail, parseArgs, requireRoot, requireState, resolveSlug } = require('./common');
const gitLib = require('../git');
const gitCli = require('./git');

const STATUSES = ['todo', 'dispatched', 'in-progress', 'done', 'failed', 'blocked'];

function docFile(root, slug, name) {
  return path.join(featureDir(root, slug), name);
}

// Parsed tasks.md plus the feature's extraTasks. Always read from the main root.
function loadList(root, slug, f) {
  const file = docFile(root, slug, 'tasks.md');
  let parsed = { tasks: [], errors: [] };
  let exists = false;
  if (fs.existsSync(file)) {
    exists = true;
    parsed = tasksLib.parse(fs.readFileSync(file, 'utf8'));
  }
  const extras = (f.extraTasks || []).map((t) => ({
    covers: [], depends_on: [], owns: [], shared: [], kind: 'task', title: '', ...t,
  }));
  return { tasks: parsed.tasks.concat(extras), errors: parsed.errors, exists };
}

function ctxFor(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const st = requireState(root);
  const slug = resolveSlug(st, flags);
  return { pos, flags, root, st, slug, f: st.features[slug] };
}

function reportErrors(ctx, errs) {
  for (const e of errs) ctx.stderr.write(e.line ? `tasks.md:${e.line}: ${e.msg}\n` : `tasks.md: ${e.msg}\n`);
}

function specIds(root, slug) {
  const p = docFile(root, slug, 'spec.md');
  return fs.existsSync(p) ? tasksLib.requirementIds(fs.readFileSync(p, 'utf8')) : [];
}

// strict | bugfix (the default: only bugfix tasks lock a failing test first) | off
const tddMode = (root) => (readJson(path.join(stateDir(root), 'config.json'), {}) || {}).tdd || 'bugfix';
// The bug lane treats every task but T0 as a bug fix with red-then-green, whatever the config.
// By id, not kind: a task-splitter could mark any task bootstrap.
const bugLane = (f, t) => !!f && f.lane === 'bug' && (!t || t.id !== 'T0');
const tddFor = (root, f, t) => (bugLane(f, t) ? 'strict' : tddMode(root));

// One hash over the task's named test files, so a red and a green run can be shown to test the
// same thing. null when any of them is not a regular file inside the worktree: no hash, no match.
function testsHash(wt, tests) {
  const h = require('node:crypto').createHash('sha256');
  for (const p of [...tests].sort()) {
    const full = path.resolve(wt, p);
    if (rel(full, wt) === null) return null;
    try {
      if (!fs.statSync(full).isFile()) return null;
      h.update(p + '\0');
      h.update(fs.readFileSync(full));
      h.update('\0');
    } catch { return null; }
  }
  return 'sha256:' + h.digest('hex');
}

function validateCmd(args, ctx) {
  const { root, slug, f } = ctxFor(args, ctx);
  const list = loadList(root, slug, f);
  if (!list.exists) {
    reportErrors(ctx, [{ msg: `not found at ${rel(docFile(root, slug, 'tasks.md'), root)}` }]);
    return 1;
  }
  const errs = list.errors.length ? list.errors : tasksLib.validate(list.tasks, specIds(root, slug), { tdd: tddFor(root, f), lane: f && f.lane });
  if (errs.length) {
    reportErrors(ctx, errs);
    return 1;
  }
  const resets = [];
  state.update(root, (st) => {
    const feat = st.features[slug];
    const tf = feat.tasks;
    const defs = feat.taskDefs = feat.taskDefs || {};
    for (const t of list.tasks) {
      const def = tasksLib.definition(t);
      if (!tf[t.id]) tf[t.id] = { status: 'todo', attempts: 0 };
      else if (defs[t.id] !== undefined && defs[t.id] !== def && tf[t.id].status !== 'todo') {
        // Changed after a reopen: earlier work no longer matches the task.
        resets.push(`task ${t.id}: definition changed; reset to todo (was ${tf[t.id].status})`);
        tf[t.id] = { status: 'todo', attempts: 0 };
      }
      defs[t.id] = def;
    }
  });
  for (const line of resets) ctx.stdout.write(line + '\n');
  ctx.stdout.write(`tasks: ok (${list.tasks.length} tasks, ${tasksLib.waves(list.tasks).length} waves)\n`);
  return 0;
}

// Requirement -> test map. In tdd strict a requirement with no test is an error (exit 1).
function coverageCmd(args, ctx) {
  const { flags, root, slug, f } = ctxFor(args, ctx);
  const list = loadList(root, slug, f);
  if (list.errors.length) {
    reportErrors(ctx, list.errors);
    return 1;
  }
  const reqs = tasksLib.coverage(list.tasks, specIds(root, slug));
  const untested = reqs.filter((r) => !r.tests.length).map((r) => r.id);
  const tdd = tddFor(root, f);
  if (flags.json) ctx.stdout.write(JSON.stringify({ tdd, requirements: reqs, untested }) + '\n');
  else {
    for (const r of reqs) {
      const by = r.tasks.length ? r.tasks.join(', ') : 'no task';
      ctx.stdout.write(`${r.id}: ${by} -> ${r.tests.length ? r.tests.join(', ') : 'untested'}\n`);
    }
    ctx.stdout.write(`coverage: ${reqs.length - untested.length} of ${reqs.length} requirements have a test${untested.length ? `; untested: ${untested.join(', ')}` : ''}\n`);
  }
  if (tdd !== 'strict') return 0;
  for (const id of untested) ctx.stderr.write(`tasks coverage: requirement ${id} has no test (tdd strict)\n`);
  return untested.length ? 1 : 0;
}

function tasks(args, ctx) {
  if (args[0] === 'validate') return validateCmd(args.slice(1), ctx);
  if (args[0] === 'coverage') return coverageCmd(args.slice(1), ctx);
  fail('usage: tasks validate | tasks coverage [--json]');
  return 1;
}

function wavesCmd(args, ctx) {
  const { flags, root, slug, f } = ctxFor(args, ctx);
  const list = loadList(root, slug, f);
  if (!list.exists && !list.tasks.length) fail('tasks.md not found');
  if (list.errors.length) {
    reportErrors(ctx, list.errors);
    return 1;
  }
  if (flags.next) {
    const cfg = readJson(path.join(stateDir(root), 'config.json'), {}) || {};
    let limit = cfg.concurrency || 3;
    if (flags.limit !== undefined) {
      limit = Number(flags.limit);
      if (!Number.isInteger(limit) || limit < 1) fail('--limit must be a positive integer');
    }
    const ids = tasksLib.nextWave(list.tasks, f.tasks, limit);
    ctx.stdout.write(flags.json ? JSON.stringify(ids) + '\n' : `next: ${ids.length ? ids.join(', ') : 'none'}\n`);
    return 0;
  }
  const w = tasksLib.waves(list.tasks);
  if (flags.json) ctx.stdout.write(JSON.stringify(w) + '\n');
  else ctx.stdout.write(w.map((ids, i) => `wave ${i + 1}: ${ids.join(', ')}`).join('\n') + (w.length ? '\n' : ''));
  return 0;
}

function csv(v) {
  return v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : [];
}

// ---- worktree helpers ----
function requireWorktree(root, cwd, what) {
  const wt = worktreeRoot(cwd);
  if (!wt || rel(wt, root) === '') fail(`${what} must run inside a builder worktree`);
  return wt;
}
const activeFile = (wt) => path.join(wt, '.playbook', 'active-task.json');
function readActive(wt) {
  const a = readJson(activeFile(wt), null);
  if (!a) fail('no active task in this worktree; run task start <id>');
  return a;
}

// Shows a task's new status on its tracker item. why: the reason given with task set.
function showStatus(root, ctx, slug, id, from, to, why) {
  const phase = tracker.PHASES[to];
  if (from === to && !why) return;
  if (phase === 'doing' && tracker.PHASES[from] === 'doing') return; // dispatched, then started
  let text = why;
  if (!text && to === 'failed') text = 'The last attempt at this task failed.';
  if (!text && to === 'blocked') {
    const f = state.load(root).features[slug];
    const t = loadList(root, slug, f).tasks.find((x) => x.id === id);
    const open = ((t && t.depends_on) || []).filter((d) => (f.tasks[d] || {}).status !== 'done');
    if (open.length) text = `Waiting for ${open.join(', ')}.`;
  }
  tracker.progress(root, ctx, { slug, task: id, phase, text, reopen: from === 'done' && to !== 'done' });
}

function taskCmd(args, ctx) {
  const sub = args[0];
  const c = ctxFor(args.slice(1), ctx);
  const { pos, flags, root, slug } = c;
  const id = pos[0];
  const need = () => {
    if (!id) fail(`usage: task ${sub} <id>`);
    return id;
  };
  const known = (st) => {
    const list = loadList(root, slug, st.features[slug]);
    return list.tasks.find((t) => t.id === id) || null;
  };

  if (sub === 'start') {
    need();
    const wt = requireWorktree(root, ctx.cwd, 'task start');
    const t = known(c.st);
    if (!t) fail(`unknown task ${id}`);
    let from;
    let branch = null;
    try {
      branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ctx.cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch { /* leave null */ }
    const { line, ...fields } = t; // eslint-disable-line no-unused-vars
    const active = {
      ...fields, ...(bugLane(c.f, t) ? { kind: 'bugfix' } : {}),
      startedAt: new Date().toISOString(), lockedTests: [], lastEditAt: null, proofs: [],
      tdd: tddFor(root, c.f, t),
    };
    // The main checkout owns the lock. Re-read ownership inside it before touching either worktree.
    state.update(root, (st) => {
      const tf = st.features[slug].tasks;
      from = tf[id] && tf[id].status;
      if (tf[id]?.status === 'in-progress') fail('task ' + id + ' already claimed in ' + tf[id].worktree);
      if (tf[id]?.status === 'done') fail('task ' + id + ' is already done');
      for (const feature of Object.values(st.features)) {
        for (const [other, task] of Object.entries(feature.tasks || {})) {
          if (task.status === 'in-progress' && task.worktree && rel(wt, task.worktree) === '') {
            fail('worktree already claimed by ' + other);
          }
        }
      }
      writeJsonAtomic(activeFile(wt), active);
      tf[id] = { attempts: 0, ...(tf[id] || {}), status: 'in-progress', worktree: wt, branch };
    });
    ctx.stdout.write(`task ${id}: started in ${wt}\n`);
    showStatus(root, ctx, slug, id, from, 'in-progress');
    return 0;
  }

  if (sub === 'set') {
    need();
    const status = pos[1];
    let from;
    if (!STATUSES.includes(status)) fail(`invalid status "${status || ''}" (expected one of ${STATUSES.join(', ')})`);
    state.update(root, (st) => {
      const tf = st.features[slug].tasks;
      if (!tf[id] && !known(st)) fail(`unknown task ${id}`);
      const t = tf[id] = { attempts: 0, ...(tf[id] || {}) };
      from = t.status;
      if (status === 'dispatched' && ['dispatched', 'in-progress', 'done'].includes(t.status)) {
        fail('task ' + id + ' is already ' + t.status);
      }
      if (status === 'done' && bugLane(st.features[slug], known(st) || {})) {
        // shortcut: reads the last 10 proofs kept in the state; a red run older than that fails closed.
        const chk = tasksLib.checkProof({ tdd: 'strict', proofs: t.proofs || [] });
        if (!chk.ok) fail(`task ${id} cannot be done in the bug lane: ${chk.reason}`);
      }
      t.status = status;
      if (status === 'failed') t.attempts = (t.attempts || 0) + 1;
      if (status === 'dispatched') t.dispatchedAt = new Date().toISOString();
      for (const k of ['branch', 'worktree', 'sha']) if (flags[k] !== undefined) t[k] = flags[k];
      if (status === 'done') evidence.record(root, slug, st.features[slug], 'merge', { task: id, branch: t.branch || null, sha: t.sha || null });
      if (status === 'failed') evidence.record(root, slug, st.features[slug], 'task-failed', { task: id, sha: t.sha || null });
    });
    ctx.stdout.write(`task ${id}: ${status}\n`);
    // A task is done when its branch is merged into the feature branch.
    if (status === 'done') tracker.emit(root, ctx, 'task-done', { slug, task: id });
    showStatus(root, ctx, slug, id, from, status, pos.slice(2).join(' '));
    return 0;
  }

  if (sub === 'add') {
    need();
    if (!flags.proof) fail('task add needs --proof <cmd>');
    if (!flags.owns) fail('task add needs --owns a,b');
    state.update(root, (st) => {
      const f = st.features[slug];
      const list = loadList(root, slug, f).tasks;
      if (list.some((t) => t.id === id)) fail(`task ${id} already exists`);
      const t = {
        id, title: flags.title || id, covers: [], depends_on: csv(flags.depends),
        owns: csv(flags.owns), shared: [], proof: flags.proof, kind: 'task', tests: csv(flags.tests),
      };
      const tdd = tddFor(root, f);
      if (tdd === 'strict') {
        const errs = tasksLib.validate([t], [], { tdd }).filter((e) => e.msg.startsWith(`task ${id}`) && /\btests?\b/.test(e.msg) && !/glob \(path/.test(e.msg));
        if (errs.length) fail(errs.map((e) => `${e.msg}; pass --tests a,b`).join('\n'));
      }
      for (const d of t.depends_on) if (!list.some((x) => x.id === d)) fail(`task ${id} depends on unknown task ${d}`);
      const hits = tasksLib.conflicts(t, list, f.tasks);
      if (hits.length) {
        fail(hits.map((h) => `task ${id} owns ${h.mine}, which overlaps task ${h.id} (${h.theirs}); add --depends ${h.id}`).join('\n'));
      }
      f.extraTasks.push(t);
      if (!f.tasks[id]) f.tasks[id] = { status: 'todo', attempts: 0 };
    });
    ctx.stdout.write(`task ${id}: added\n`);
    return 0;
  }

  if (sub === 'lock-tests') {
    const wt = requireWorktree(root, ctx.cwd, 'task lock-tests');
    if (!pos.length) fail('usage: task lock-tests <path...>');
    const a = readActive(wt);
    for (const p of pos) {
      const r = rel(path.resolve(ctx.cwd, p), wt);
      if (r === null || r === '') fail(`${p} is outside the worktree`);
      if (!a.lockedTests.includes(r)) a.lockedTests.push(r);
    }
    writeJsonAtomic(activeFile(wt), a);
    ctx.stdout.write(`locked ${a.lockedTests.length} test path(s)\n`);
    return 0;
  }

  if (sub === 'check') {
    need();
    const t = c.f.tasks[id];
    if (!t || !t.worktree) {
      ctx.stderr.write(`task ${id}: no worktree recorded; no proof run\n`);
      return 1;
    }
    const a = readJson(activeFile(t.worktree), null);
    if (!a || a.id !== id) {
      ctx.stderr.write(`task ${id}: no active task in ${t.worktree}; no proof run\n`);
      return 1;
    }
    const chk = tasksLib.checkProof(a);
    if (!chk.ok) {
      ctx.stderr.write(`task ${id}: ${chk.reason}\n`);
      return 1;
    }
    const wrong = wrongCommitMessages(root, slug, c.f.branch, t.worktree, known(c.st) || { id });
    if (wrong) {
      ctx.stderr.write(`task ${id}: ${wrong}\n`);
      return 1;
    }
    ctx.stdout.write(`task ${id}: proof passed\n`);
    // Built and checked, not merged yet.
    if (['dispatched', 'in-progress'].includes(t.status)) tracker.progress(root, ctx, { slug, task: id, phase: 'review' });
    return 0;
  }

  if (sub === 'message') {
    need();
    const t = known(c.st);
    if (!t) fail(`unknown task ${id}`);
    ctx.stdout.write(gitCli.taskCommitMessage(root, gitCli.readConfig(root), slug, t) + '\n');
    return 0;
  }

  if (sub === 'merge') {
    need();
    const t = known(c.st);
    if (!t) fail(`unknown task ${id}`);
    return gitCli.integrate(root, slug, c.f, t, flags.branch, ctx);
  }

  if (sub === 'merged') {
    need();
    const t = known(c.st);
    if (!t) fail(`unknown task ${id}`);
    return gitCli.merged(root, slug, c.f, t, flags.branch, ctx);
  }

  if (sub === 'scope') {
    need();
    if (!flags.base || !flags.branch || flags.base === true || flags.branch === true) {
      fail('usage: task scope <id> --base <sha> --branch <b>');
    }
    // A ref that starts with "-" would reach git as an option (--output=... writes a file).
    if (/^-/.test(flags.base) || /^-/.test(flags.branch)) fail('--base and --branch must be git refs, not options');
    const t = known(c.st);
    if (!t) fail(`unknown task ${id}`);
    let out;
    try {
      out = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', `${flags.base}...${flags.branch}`],
        { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    } catch (e) {
      fail(`git diff failed: ${String((e.stderr || '')).trim() || e.message}`);
    }
    const files = out.split('\0').filter(Boolean);
    const allowed = (t.owns || []).concat(t.shared || []);
    const nocase = glob.caseInsensitiveFs();
    const outside = files.filter((p) => !glob.matchAny(allowed, p, { nocase }));
    if (outside.length) {
      ctx.stderr.write(`task ${id}: ${outside.length} path(s) outside owns and shared:
` + outside.map((p) => `  ${p}
`).join(''));
      return 1;
    }
    ctx.stdout.write(`task ${id}: scope ok (${files.length} files)
`);
    return 0;
  }

  fail('usage: task start|set|add|lock-tests|check|scope|message|merge|merged ...');
  return 1;
}

// The task's commits (in its worktree, not yet on the feature branch) must carry the message
// `task message` prints. -> null, or what is wrong. No feature branch yet: nothing to compare with.
function wrongCommitMessages(root, slug, featureBranch, wt, task) {
  if (!gitCli.git(root, ['rev-parse', '-q', '--verify', `refs/heads/${featureBranch}`]).ok) return null;
  const log = gitCli.git(wt, ['log', '--format=%s', `refs/heads/${featureBranch}..HEAD`]);
  if (!log.ok) return `could not read the task's commits: ${log.err}`;
  const want = gitLib.commitMessage(gitCli.readConfig(root), slug, task);
  const bad = log.out.split(/\r?\n/).filter((s) => s && s !== want);
  return bad.length ? `commit message "${bad[0]}" is not the expected "${want}" (see task message ${task.id})` : null;
}

// A red run must fail in the task's own test, not crash before it.
// shortcut: "in the named test" means the output names one of the test files and the command
// was found and not killed; upgrade to the runner's report (testReport) when one is configured.
function redProblem(r, exit, tests) {
  if (exit === 0) return 'the test passed; a red run must fail';
  if (r.signal) return `the proof was killed (${r.signal}), which is a crash, not a red run`;
  if (exit === 126 || exit === 127) return `the proof command could not run (exit ${exit}), which is a crash, not a red run`;
  const out = String(r.stdout || '') + String(r.stderr || '');
  if (!tests.some((p) => out.includes(path.basename(p)))) return `the output does not name the test (${tests.join(', ')}); a crash is not a red run`;
  return null;
}

function proofCmd(args, ctx) {
  const { flags } = parseArgs(args);
  const { root, slug } = ctxFor(args, ctx);
  const wt = requireWorktree(root, ctx.cwd, 'proof');
  const a = readActive(wt);
  if (!a.proof) fail(`task ${a.id} has no proof command`);
  const tests = a.tests || [];
  if (flags.red && !tests.length) fail(`task ${a.id} names no tests; proof --red needs a "tests" field`);
  const startedAt = new Date().toISOString();
  const r = require('../sandbox').run(a.proof, wt, ctx.sandbox);
  if (r.stdout) ctx.stdout.write(r.stdout);
  if (r.stderr) ctx.stderr.write(r.stderr);
  if (r.error) {
    ctx.stderr.write(`playbook: could not run proof: ${r.error.message}\n`);
    return 1;
  }
  const exit = typeof r.status === 'number' ? r.status : 1;
  const entry = { at: startedAt, exit };
  if (tests.length) entry.testsHash = testsHash(wt, tests);
  if (flags.red) {
    const why = entry.testsHash ? redProblem(r, exit, tests) : `a named test is missing or not a file inside the worktree (${tests.join(', ')})`;
    if (why) {
      ctx.stderr.write(`playbook: not recorded as red: ${why}\n`);
      return 1;
    }
    entry.red = true;
  }
  const outputHash = 'sha256:' + require('node:crypto').createHash('sha256').update(String(r.stdout || '') + String(r.stderr || '')).digest('hex');
  withLock(activeFile(wt), () => {
    const fresh = readActive(wt); // re-read: hooks may have updated lastEditAt while the proof ran
    fresh.proofs = (fresh.proofs || []).concat(entry);
    writeJsonAtomic(activeFile(wt), fresh);
  });
  state.update(root, (st) => {
    const tf = st.features[slug].tasks;
    const t = tf[a.id] = { status: 'in-progress', attempts: 0, ...(tf[a.id] || {}) };
    t.proofs = (t.proofs || []).concat(entry).slice(-10);
    evidence.record(root, slug, st.features[slug], 'proof', { task: a.id, command: a.proof, exit, outputHash, ...(entry.red ? { red: true, testsHash: entry.testsHash } : {}) });
  });
  if (entry.red) {
    ctx.stdout.write(`task ${a.id}: red recorded (exit ${exit})\n`);
    return 0;
  }
  return exit;
}

function progressCmd(args, ctx) {
  const { root, slug, f } = ctxFor(args, ctx);
  const list = loadList(root, slug, f);
  const rows = ['# Progress', '', '| id | title | status | attempts | branch | red (UTC) | green (UTC) |', '| --- | --- | --- | --- | --- | --- | --- |'];
  // shortcut: reads the last 10 proofs kept in the state; an older first red shows as "-".
  const time = (at) => (at ? String(at).slice(0, 19).replace('T', ' ') : '-');
  for (const t of list.tasks) {
    const s = f.tasks[t.id] || {};
    const cell = (v) => String(v === undefined || v === null ? '' : v).replace(/\|/g, '\\|');
    const rg = tasksLib.redGreen(s.proofs);
    rows.push(`| ${t.id} | ${cell(t.title)} | ${s.status || 'todo'} | ${s.attempts || 0} | ${cell(s.branch)} | ${time(rg.red)} | ${time(rg.green)} |`);
  }
  const file = docFile(root, slug, 'progress.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.join('\n') + '\n');
  ctx.stdout.write(`wrote ${rel(file, root)}\n`);
  return 0;
}

module.exports = { loadList, tasks, waves: wavesCmd, task: taskCmd, proof: proofCmd, progress: progressCmd };
