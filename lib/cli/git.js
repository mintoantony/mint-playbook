'use strict';
// Git operations on the feature branch: integrating a task branch (task merge) and bringing the
// feature branch up to date with its base (sync). Both leave the branch at its previous commit
// when they cannot finish. Hooks and signing always apply: nothing here skips them.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const gitLib = require('../git');
const { stateDir } = require('../paths');
const { readJson } = require('../store');
const { fail, parseArgs, requireRoot, requireState, resolveSlug } = require('./common');

const readConfig = (root) => readJson(path.join(stateDir(root), 'config.json'), {}) || {};
// The task's commit message, with a "Refs #n" body line when the task has a tracker issue.
// Checks compare only the subject (%s), so the body never makes a commit look wrong.
function taskCommitMessage(root, cfg, slug, task) {
  const refs = require('../github-pr').issueRef(root, slug, task.id);
  return gitLib.commitMessage(cfg, slug, task) + (refs ? `\n\n${refs}` : '');
}

function git(root, args) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() || String(r.stdout || '').trim() };
}

const head = (root) => git(root, ['rev-parse', 'HEAD']).out;

// A ref that starts with "-" would reach git as an option.
function refArg(name, v) {
  if (!v || v === true || /^-/.test(v)) fail(`${name} must be a git ref, not an option (got "${v === true ? '' : v || ''}")`);
  return v;
}

function requireFeatureCheckout(root, branch) {
  const cur = git(root, ['branch', '--show-current']).out;
  if (cur !== branch) fail(`check out ${branch} first (the current branch is ${cur || 'a detached HEAD'})`);
  const dirty = git(root, ['status', '--porcelain', '--untracked-files=no']).out;
  if (dirty) fail(`the working tree has uncommitted changes; commit or stash them first:\n${dirty}`);
}

const conflicts = (root) => git(root, ['diff', '--name-only', '--diff-filter=U']).out.split(/\r?\n/).filter(Boolean);

// Abort whatever is in progress and put the branch back at pre (the tree was clean before).
// Fails loudly when the checkout is not back at pre with a clean tree afterwards.
function restore(root, pre, abort, why) {
  if (abort) git(root, abort);
  const dirty = () => git(root, ['status', '--porcelain', '--untracked-files=no']).out;
  let reset = null;
  if (head(root) !== pre || dirty()) reset = git(root, ['reset', '-q', '--hard', pre]);
  const now = head(root);
  if (now !== pre || dirty()) {
    fail(`${why}\nand the branch could NOT be put back at ${pre.slice(0, 12)}: HEAD is ${now.slice(0, 12) || 'unreadable'}`
      + `${dirty() ? ', with uncommitted changes' : ''}${reset && !reset.ok ? ` (git reset: ${reset.err})` : ''}. Fix the checkout by hand before going on.`);
  }
}

// task merged <id> --branch <b>: is the task branch already in the feature branch? For resume.
// merge: the branch tip is an ancestor of HEAD. squash/rebase: the first-parent history since the
// feature started has commits with the task's message, and the task's owns match the branch.
// -> { merged, why, at, before } (at: the merge commit or newest task commit; before: its base).
function mergedState(root, slug, f, task, branch) {
  refArg('--branch', branch);
  if (!git(root, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`]).ok) return { merged: false, why: `branch ${branch} does not exist` };
  const cfg = readConfig(root);
  const strategy = cfg.mergeStrategy || 'merge';
  const log = git(root, ['log', '--first-parent', '--format=%H %P%x09%s', f.startSha ? `${f.startSha}..HEAD` : 'HEAD']).out
    .split(/\r?\n/).filter(Boolean).map((l) => {
      const [ids, subject] = l.split('\t');
      const [sha, p1, p2] = ids.split(' ');
      return { sha, p1, p2, subject };
    }); // newest first
  if (strategy === 'merge') {
    if (!git(root, ['merge-base', '--is-ancestor', branch, 'HEAD']).ok) return { merged: false, why: `${branch} is not in HEAD` };
    const m = log.filter((c) => c.p2 && git(root, ['merge-base', '--is-ancestor', branch, c.p2]).ok).pop();
    return { merged: true, at: m ? m.sha : null, before: m ? m.p1 : null };
  }
  const want = gitLib.commitMessage(cfg, slug, task);
  const newest = log.findIndex((c) => c.subject === want);
  if (newest < 0) return { merged: false, why: `no commit "${want}" on ${f.branch}` };
  if (log.slice(0, newest).some((c) => c.subject === `Revert "${want}"`)) {
    return { merged: false, why: `the newest "${want}" was reverted` };
  }
  if (!(task.owns || []).length) return { merged: false, why: 'cannot tell: task owns nothing' };
  const owns = task.owns.map((g) => `:(glob)${g}`);
  if (!git(root, ['diff', '--quiet', 'HEAD', branch, '--', ...owns]).ok) {
    return { merged: false, why: `the files the task owns differ between HEAD and ${branch}` };
  }
  // BEFORE is the base of the latest run only: squash is one commit; rebase walks back over the
  // adjacent task commits (earlier, reverted attempts stay out).
  let oldest = newest;
  while (strategy === 'rebase' && log[oldest + 1] && log[oldest + 1].subject === want && log[oldest].p1 === log[oldest + 1].sha) oldest++;
  return { merged: true, at: log[newest].sha, before: log[oldest].p1 };
}

function merged(root, slug, f, task, branch, ctx) {
  const s = mergedState(root, slug, f, task, branch);
  if (!s.merged) {
    ctx.stdout.write(`task ${task.id}: not merged (${s.why})\n`);
    return 1;
  }
  ctx.stdout.write(`task ${task.id}: merged${s.at ? ` at ${s.at}` : ''}${s.before ? ` (before: ${s.before})` : ''}\n`);
  return 0;
}

// shared globs merge with git's union driver; a project .gitattributes binary or -merge wins.
function unionConfig(root, shared) {
  if (!shared || !shared.length) return [];
  const file = path.join(git(root, ['rev-parse', '--absolute-git-dir']).out, 'playbook-union-attributes');
  fs.writeFileSync(file, shared.map((g) => `${g} merge=union\n`).join(''));
  return ['-c', `core.attributesFile=${file}`];
}

// task merge <id> --branch <b>: integrate a checked task branch per mergeStrategy.
function integrate(root, slug, f, task, branch, ctx) {
  refArg('--branch', branch);
  requireFeatureCheckout(root, f.branch);
  const cfg = readConfig(root);
  const strategy = cfg.mergeStrategy || 'merge';
  const pre = head(root);
  const c = unionConfig(root, task.shared);
  let r;
  let abort;
  if (strategy === 'squash') {
    abort = null;
    r = git(root, [...c, 'merge', '--squash', branch]);
    if (r.ok) r = git(root, ['commit', '--allow-empty', '-m', taskCommitMessage(root, cfg, slug, task)]);
  } else if (strategy === 'rebase') {
    abort = ['cherry-pick', '--abort'];
    r = git(root, [...c, 'cherry-pick', '--allow-empty', '--keep-redundant-commits', `HEAD..${branch}`]);
  } else {
    abort = ['merge', '--abort'];
    r = git(root, [...c, 'merge', '--no-ff', '-m', gitLib.mergeMessage(slug, task), branch]);
  }
  if (!r.ok) {
    const files = conflicts(root);
    const why = files.length ? `conflict in ${files.join(', ')}` : `${strategy} failed: ${r.err}`;
    restore(root, pre, abort, `task ${task.id}: ${why}`);
    ctx.stderr.write(`task ${task.id}: ${why}\n${f.branch} is back at ${pre.slice(0, 12)}; nothing was merged\n`);
    return 1;
  }
  ctx.stdout.write(`task ${task.id}: merged (${strategy}) ${head(root)}\n`);
  return 0;
}

// sync [--base <ref>]: bring the feature branch up to date with its base, then check the suite.
function sync(args, ctx) {
  const { flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const st = requireState(root);
  const slug = resolveSlug(st, flags);
  const f = st.features[slug];
  let base = flags.base;
  if (base === undefined) base = git(root, ['config', '--get', `branch.${f.branch}.playbookBase`]).out;
  if (!base) fail(`no base branch recorded for ${f.branch}; run git config branch.${f.branch}.playbookBase <base>, or pass --base <ref>`);
  refArg('--base', base);
  requireFeatureCheckout(root, f.branch);
  if (!git(root, ['rev-parse', '-q', '--verify', `${base}^{commit}`]).ok) fail(`base ${base} is not a commit`);
  if (git(root, ['merge-base', '--is-ancestor', base, 'HEAD']).ok) {
    ctx.stdout.write(`sync: ${f.branch} already contains ${base}\n`);
    return 0;
  }
  const cfg = readConfig(root);
  const rebase = cfg.mergeStrategy === 'rebase'; // squash syncs by merge: squashing the base in would hide its history
  const pre = head(root);
  const r = rebase ? git(root, ['rebase', '--rebase-merges', base]) : git(root, ['merge', '--no-edit', base]);
  if (!r.ok) {
    const files = conflicts(root);
    const why = files.length ? `conflict with ${base} in ${files.join(', ')}` : `${rebase ? 'rebase' : 'merge'} of ${base} failed: ${r.err}`;
    restore(root, pre, rebase ? ['rebase', '--abort'] : ['merge', '--abort'], `sync: ${why}`);
    ctx.stderr.write(`sync: ${why}\n${f.branch} is back at ${pre.slice(0, 12)}; nothing changed. Resolve it by hand (git ${rebase ? 'rebase' : 'merge'} ${base}) or ask a person.\n`);
    return 1;
  }
  const synced = head(root);
  if (f.baseline && cfg.test) {
    const problem = require('./suite').checkSuite(root, root, f.baseline, ctx);
    if (problem) {
      const why = `sync: suite check failed after syncing with ${base}: ${problem} (the synced commit was ${synced.slice(0, 12)})`;
      restore(root, pre, null, why);
      ctx.stderr.write(`${why}\n${f.branch} is back at ${pre.slice(0, 12)}\n`);
      return 1;
    }
    ctx.stdout.write('suite: ok\n');
  } else if (!cfg.test) {
    ctx.stdout.write('sync: no test command configured (config set test "<command>"); suite check skipped\n');
  } else {
    ctx.stdout.write('sync: no suite baseline yet (suite baseline records one); suite check skipped\n');
  }
  ctx.stdout.write(`sync: ${f.branch} is up to date with ${base} (${rebase ? 'rebase' : 'merge'}) at ${synced.slice(0, 12)}\n`);
  return 0;
}

// ---- release: CHANGELOG entry and tag ----

// --version, else the project's package.json version; a leading v is dropped.
function releaseVersion(root, v) {
  if (v === undefined) {
    const pkg = readJson(path.join(root, 'package.json'), null);
    v = pkg && pkg.version;
    if (!v) fail('no version: pass --version <x.y.z> (package.json has none)');
  }
  v = String(v).replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(v)) fail(`version must look like 1.2.3 (got "${v}")`);
  return v;
}

// The text under "## <name>" in a markdown document, up to the next "## " heading.
function mdSection(md, name) {
  const m = md.match(new RegExp(`^## ${name}[ \\t]*\\r?\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'));
  return m ? m[1].trim() : '';
}

function changelogEntry(root, slug, f, tag) {
  const notesFile = path.join(require('../paths').featureDir(root, slug), 'release-notes.md');
  const notes = fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8') : '';
  const base = git(root, ['config', '--get', `branch.${f.branch}.playbookBase`]).out;
  const from = base && git(root, ['rev-parse', '-q', '--verify', `${base}^{commit}`]).ok ? base : f.startSha;
  // The feature's first-parent history: merge commits (merge) or task commits (squash, rebase),
  // without the playbook's own document commits.
  const commits = from
    ? git(root, ['log', '--first-parent', '--reverse', '--format=%h%x09%s', `${from}..HEAD`]).out.split(/\r?\n/).filter(Boolean)
      .map((l) => l.split('\t')).filter(([, s]) => !s.startsWith(`docs(${slug}):`)).map(([h, s]) => `- ${s} (${h})`)
    : [];
  const parts = [`## ${tag} - ${new Date().toISOString().slice(0, 10)} - ${f.title || slug}`];
  const summary = mdSection(notes, 'Summary');
  const changes = mdSection(notes, 'Changes');
  if (summary) parts.push(summary);
  if (changes) parts.push(`### Changes\n\n${changes}`);
  if (commits.length) parts.push(`### Commits\n\n${commits.join('\n')}`);
  return parts.join('\n\n') + '\n';
}

// release [--version <v>]: after the release gate, prepend a CHANGELOG.md entry (config changelog)
// and create the annotated tag v<version> (config releaseTag). Never pushes. Hooks and signing
// apply as git configures them: a failure is reported with git's error and nothing is retried.
function release(args, ctx) {
  const { flags } = parseArgs(args);
  const root = requireRoot(ctx.cwd);
  const st = requireState(root);
  const slug = resolveSlug(st, flags);
  const f = st.features[slug];
  const cfg = readConfig(root);
  if (!cfg.releaseTag && !cfg.changelog) {
    ctx.stdout.write('release: nothing to do (config set releaseTag true, config set changelog true)\n');
    return 0;
  }
  if ((((f.gates || {}).release) || {}).status !== 'approved') fail('the release gate is not approved yet');
  requireFeatureCheckout(root, f.branch);
  const tag = `v${releaseVersion(root, flags.version)}`;
  if (!git(root, ['check-ref-format', `refs/tags/${tag}`]).ok) fail(`${tag} is not a valid tag name`);
  const tagAt = () => git(root, ['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`]);
  const t0 = tagAt();
  if (t0.ok && t0.out !== head(root)) fail(`tag ${tag} already exists at ${t0.out.slice(0, 12)}`);

  if (cfg.changelog) {
    const file = path.join(root, 'CHANGELOG.md');
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (new RegExp(`^## ${tag.replace(/[.+]/g, '\\$&')} `, 'm').test(old)) {
      ctx.stdout.write(`changelog: CHANGELOG.md already has ${tag}\n`);
    } else {
      const header = /^# .*\r?\n/.exec(old);
      const rest = header ? old.slice(header[0].length).replace(/^(\r?\n)+/, '') : old;
      let text = `${header ? header[0].trimEnd() : '# Changelog'}\n\n${changelogEntry(root, slug, f, tag)}${rest ? `\n${rest}` : ''}`;
      if (old.includes('\r\n')) text = text.replace(/\r?\n/g, '\r\n');
      const pre = head(root);
      fs.writeFileSync(file, text);
      let r = git(root, ['add', '--', 'CHANGELOG.md']);
      if (r.ok) r = git(root, ['commit', '-m', `docs(${slug}): changelog for ${tag}`]);
      if (!r.ok) {
        restore(root, pre, null, `release: committing CHANGELOG.md failed: ${r.err}`);
        if (!old) fs.rmSync(file, { force: true });
        ctx.stderr.write(`release: committing CHANGELOG.md failed:\n${r.err}\n${f.branch} is back at ${pre.slice(0, 12)}\n`);
        return 1;
      }
      ctx.stdout.write(`changelog: ${tag} added to CHANGELOG.md at ${head(root).slice(0, 12)}\n`);
    }
  }

  if (cfg.releaseTag) {
    const at = tagAt();
    if (at.ok && at.out === head(root)) {
      ctx.stdout.write(`tag: ${tag} already at ${at.out.slice(0, 12)}\n`);
    } else {
      if (at.ok) fail(`tag ${tag} already exists at ${at.out.slice(0, 12)}`);
      const r = git(root, ['tag', '-a', tag, '-m', `${f.title || slug} (${tag})`]);
      if (!r.ok) {
        ctx.stderr.write(`release: creating tag ${tag} failed:\n${r.err}\n`);
        return 1;
      }
      ctx.stdout.write(`tag: ${tag} at ${head(root).slice(0, 12)} (not pushed; git push ${cfg.remote || 'origin'} ${tag} shares it)\n`);
    }
  }
  return 0;
}

// ---- worktrees prune ----

// worktrees prune [--dry-run] [--force]: remove the worktrees of done and failed tasks, then git's
// stale worktree entries. A worktree with uncommitted or untracked changes, or with commits no
// other branch holds, is never removed. One with ignored files (.env, build output) is removed
// only with --force; the playbook's own .playbook/ folder does not count.
function worktrees(args, ctx) {
  const { pos, flags } = parseArgs(args);
  if (pos[0] !== 'prune' || pos.length > 1) fail('usage: worktrees prune [--dry-run] [--force]');
  const root = requireRoot(ctx.cwd);
  const st = requireState(root);
  const dry = !!flags['dry-run'];
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  // path -> { head, branch } for every linked worktree; the first block is the main checkout.
  const listed = new Map(git(root, ['worktree', 'list', '--porcelain']).out.split(/\r?\n\r?\n/).map((b) => {
    const field = (k) => ((b.match(new RegExp(`^${k} (.*)$`, 'm')) || [])[1] || '').trim();
    return [norm(field('worktree')), { head: field('HEAD'), branch: field('branch').replace(/^refs\/heads\//, '') }];
  }).slice(1));
  listed.delete(norm(root)); // never the checkout prune runs in
  let removed = 0;
  let skipped = 0;
  for (const [slug, f] of Object.entries(st.features || {})) {
    for (const [id, t] of Object.entries(f.tasks || {})) {
      if (!t || !t.worktree || !['done', 'failed'].includes(t.status)) continue;
      const w = listed.get(norm(t.worktree));
      if (!w || !fs.existsSync(t.worktree)) continue; // not a worktree of this repo, or gone: git worktree prune below
      listed.delete(norm(t.worktree));
      const name = `${slug} ${id} (${t.status}) ${t.worktree}`;
      const skip = (why) => { skipped++; ctx.stdout.write(`skip ${name}: ${why}\n`); };
      const s = git(t.worktree, ['status', '--porcelain', '--ignored']);
      if (!s.ok) { skip(s.err); continue; }
      const lines = s.out.split(/\r?\n/).filter(Boolean);
      const changes = lines.filter((l) => !l.startsWith('!! '));
      const ignored = lines.filter((l) => l.startsWith('!! ') && l !== '!! .playbook/');
      if (changes.length) { skip(`uncommitted changes:\n${changes.join('\n')}`); continue; }
      // Its HEAD must be in another branch (the feature branch counts), or be the tip a done task merged.
      const elsewhere = git(root, ['for-each-ref', '--contains', w.head, '--format=%(refname:short)', 'refs/heads/']).out
        .split(/\r?\n/).filter((b) => b && b !== w.branch);
      const mergedTip = t.status === 'done' && t.sha && git(root, ['merge-base', '--is-ancestor', w.head, t.sha]).ok;
      if (!w.head || (!elsewhere.length && !mergedTip)) {
        skip(`commits on ${w.branch || 'a detached HEAD'} (${w.head.slice(0, 12)}) that no other branch holds; merge or branch them first`);
        continue;
      }
      if (ignored.length && !flags.force) {
        skip(`ignored files (worktrees prune --force deletes them):\n${ignored.join('\n')}`);
        continue;
      }
      if (dry) {
        ctx.stdout.write(`would remove ${name}${ignored.length ? ' with its ignored files' : ''}\n`);
        continue;
      }
      // --force reaches git only for a worktree whose only extra content is ignored files.
      const r = git(root, ['worktree', 'remove', ...(flags.force ? ['--force'] : []), t.worktree]);
      if (r.ok) removed++;
      else skipped++;
      ctx.stdout.write(r.ok ? `removed ${name}\n` : `skip ${name}: ${r.err}\n`);
    }
  }
  const p = git(root, ['worktree', 'prune', '--verbose', ...(dry ? ['--dry-run'] : [])]);
  if (p.err) ctx.stdout.write(`${p.err}\n`);
  ctx.stdout.write(`worktrees: ${dry ? 'dry run, ' : ''}${removed} removed, ${skipped} skipped\n`);
  return 0;
}

module.exports = { sync, integrate, merged, readConfig, git, taskCommitMessage, release, worktrees };
