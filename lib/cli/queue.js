'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const q = require('../queue');
const tracker = require('../tracker');
const state = require('../state');
const { featureDir } = require('../paths');
const { readJson } = require('../store');
const { init, feature } = require('./feature');
const { park } = require('./run');
const { fail, parseArgs, requireRoot } = require('./common');

// Files one item in this repository's queue (L3-13). For a person, a CI job or the runner: the
// relay refuses `queue` from a stage, and the approval guard denies `queue add` to an agent's
// shell. Returns the source's { key, url, existed? }.
function file(root, ctx, raw) {
  const item = { ...raw, title: String(raw.title || '').trim() };
  if (!item.title || /[\r\n]/.test(item.title)) fail('the item needs a one-line --title');
  if (!q.KINDS.includes(item.kind)) fail(`--kind must be one of ${q.KINDS.join(', ')}`);
  if (item.tier !== undefined && !/^L[0-3]$/.test(item.tier)) fail('--tier must be L0, L1, L2 or L3');
  return q.source(root, tracker.adapter(root, ctx)).add(item);
}

const filed = (r, title) => `${r.existed ? 'already queued' : 'queued'} ${r.key}: ${title}${r.url ? ` (${r.url})` : ''}`;

// queue add --title <t> --kind <kind> [--tier Lx] [--human] [--body-file f]
function add(args, ctx) {
  const { pos, flags } = parseArgs(args);
  if (pos.length) fail('usage: queue add --title <t> --kind <feature|bugfix|maintenance> [--tier L0-L3] [--human] [--body-file <f>]');
  const root = requireRoot(ctx.cwd);
  const body = flags['body-file'] ? fs.readFileSync(path.resolve(ctx.cwd, flags['body-file']), 'utf8') : '';
  const r = file(root, ctx, { title: flags.title, body, kind: flags.kind, tier: flags.tier, human: !!flags.human });
  ctx.stdout.write(`${filed(r, flags.title)}\n`);
  return 0;
}

// queue start <KEY> [--bug]: a person starts a feature from one JIRA issue (/mint-playbook:playbook
// PROJ-123). It claims the issue like a runner would, creates feature issue-<key> with the issue's
// summary as its title and the key in its branch, writes the description and acceptance criteria
// to request.md as the idea, and records the issue as the feature's source. A failure releases the claim.
function start(args, ctx) {
  const { pos, flags } = parseArgs(args);
  const key = pos[0];
  if (pos.length !== 1 || !/^[A-Z][A-Z0-9_]+-\d+$/.test(key)) fail('usage: queue start <KEY> [--bug] (a JIRA issue key such as PROJ-123)');
  const root = requireRoot(ctx.cwd);
  const a = tracker.adapter(root, ctx);
  const src = q.source(root, a);
  if (!src.get) fail('queue start needs tracker jira (config set tracker jira)');
  const item = src.get(key);
  const slug = q.slugFor(item, true);
  const runner = `${os.hostname()}-${process.pid}-${Date.now()}`.replace(/[^\w.-]/g, '-');
  // A claim that throws has withdrawn itself; a claim that was won is released if anything after it fails.
  let claimed = false;
  let started = false;
  try {
    claimed = src.claim(key, runner);
    if (!claimed) fail(`${key} is claimed by another runner or waits for a person; nothing started`);
    const argv = [slug, '--title', item.title, '--key', key, ...(flags.bug || item.kind === 'bugfix' ? ['--bug'] : [])];
    if (state.load(root)) feature(['new', ...argv], ctx); else init(flags.wcag === undefined ? argv : [...argv, '--wcag', flags.wcag], ctx);
    started = true;
    fs.mkdirSync(featureDir(root, slug), { recursive: true });
    fs.writeFileSync(path.join(featureDir(root, slug), 'request.md'), `# ${item.title}\n\nJIRA issue ${key} (${item.url}).\n\n${item.body}\n`);
    state.update(root, (s) => { s.features[slug].source = { queue: key, url: item.url || null }; });
    if (a.name !== 'none') tracker.linkEpic(root, slug, key, item.url || null);
  } catch (e) {
    // A feature half-started (request.md or the state failed) parks, so no runner works on it.
    if (started) try { park(root, slug, { action: 'queue start', gate: null }, `The feature could not be started from ${key}: ${e.message}`); } catch { /* the error below still shows */ }
    if (claimed) try { src.release(key, runner); } catch { /* a person must release it */ }
    throw e;
  }
  ctx.stdout.write(`started feature ${slug} from ${key}; the idea is in docs/playbook/${slug}/request.md\n`);
  return 0;
}

// queue [list]: the ready items a runner would take next, and local items parked for a person.
function queueCmd(args, ctx) {
  if (args[0] === 'add') return add(args.slice(1), ctx);
  if (args[0] === 'start') return start(args.slice(1), ctx);
  if (args[0] && args[0] !== 'list') fail('usage: queue [list] | queue add --title <t> --kind <kind> [--tier L0-L3] [--human] [--body-file <f>] | queue start <KEY> [--bug]');
  const root = requireRoot(ctx.cwd);
  const a = tracker.adapter(root, ctx);
  const items = q.source(root, a).ready();
  const lines = items.length ? items.map((i) => `ready ${i.key}: ${i.title}`) : ['no ready items'];
  if (a.name === 'none') {
    let parsed = [];
    try { parsed = q.parse(fs.readFileSync(q.queueFile(root), 'utf8')); } catch { /* no queue file */ }
    for (const i of parsed) {
      const c = readJson(q.claimFile(root, i.key), null);
      if (c && c.needsHuman) lines.push(`needs a person ${i.key}: ${c.needsHuman.split('\n')[0]} (delete ${path.relative(root, q.claimFile(root, i.key))} to put it back)`);
      else if (c) lines.push(`claimed ${i.key} by ${c.runner}`);
    }
  }
  ctx.stdout.write(lines.join('\n') + '\n');
  return 0;
}

module.exports = { queue: queueCmd, file, filed };
