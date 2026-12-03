'use strict';
// The `github` tracker adapter, through the gh CLI. Credentials are gh's own login (gh auth);
// nothing is stored. A feature is a parent issue (label playbook), each requirement and task an
// issue (labels playbook + req or task) that names its parent and is added as a sub-issue.
const { spawnSync } = require('node:child_process');

const LABELS = { playbook: '5319e7', req: '0e8a16', task: '1d76db' };
const NONE = { key: null, url: null };

// Runs gh and returns stdout, or throws with gh's own message.
function ghExec(root) {
  return (args, input) => {
    const r = spawnSync('gh', args, { cwd: root, encoding: 'utf8', input, timeout: 60000, windowsHide: true });
    if (r.error && r.error.code === 'ENOENT') throw new Error('gh is not installed; install the GitHub CLI and run gh auth login');
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')}: ${(r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || `exit ${r.status}`}`);
    return r.stdout;
  };
}

// opts: tracker.* config (repo). env: { root, exec } where exec is a test seam for gh.
function github(opts = {}, env = {}) {
  const gh = env.exec || ghExec(env.root || process.cwd());
  const repo = opts.repo ? ['--repo', opts.repo] : [];
  const api = (p) => `repos/${opts.repo || '{owner}/{repo}'}/${p}`;
  let labelled = false;
  const labels = () => {
    if (labelled) return;
    // Without --force, so a colour or description the owner set is kept.
    for (const [name, color] of Object.entries(LABELS)) {
      try { gh(['label', 'create', name, '--color', color, ...repo]); } catch (e) { if (!/already exists/i.test(e.message)) throw e; }
    }
    labelled = true;
  };
  // gh issue create prints the new issue's URL; its number is the key.
  const create = (title, body, names) => {
    labels();
    // GitHub refuses titles over 256 characters; the full text is in the body.
    const short = title.length > 256 ? `${title.slice(0, 255)}…` : title;
    const url = gh(['issue', 'create', ...repo, '--title', short, '--body-file', '-', ...names.flatMap((l) => ['--label', l])], body || ' ').trim().split(/\r?\n/).pop();
    const m = /\/issues\/(\d+)\s*$/.exec(url);
    if (!m) throw new Error(`gh issue create gave no issue URL: ${url}`);
    return { key: m[1], url };
  };
  const comment = (key, text) => { gh(['issue', 'comment', String(key), ...repo, '--body-file', '-'], text); return NONE; };
  const transition = (key, state) => {
    const verb = /^(closed?|done)$/i.test(state) ? 'close' : /^(open|reopen(ed)?)$/i.test(state) ? 'reopen' : null;
    if (!verb) throw new Error(`unknown issue state ${state} (closed or open)`);
    gh(['issue', verb, String(key), ...repo]);
    return NONE;
  };

  return {
    name: 'github',
    createEpic: ({ title, body }) => create(title, body, ['playbook']),
    createItem: ({ kind, title, body, parent }) =>
      create(title, `${body || ''}${parent ? `\n\nPart of #${parent}` : ''}`.trim(), ['playbook', kind === 'requirement' ? 'req' : 'task']),
    // The child becomes a sub-issue of the parent (the REST API wants the child's id, not its number).
    link: (from, to) => {
      const id = gh(['api', api(`issues/${from}`), '--jq', '.id']).trim();
      gh(['api', '-X', 'POST', api(`issues/${to}/sub_issues`), '-F', `sub_issue_id=${id}`]);
      return NONE;
    },
    transition,
    comment,
    find: ({ title }) => {
      const list = JSON.parse(gh(['issue', 'list', ...repo, '--state', 'all', '--label', 'playbook', '--search', `${title} in:title`, '--json', 'number,url,title', '--limit', '20']) || '[]');
      const hit = list.find((i) => i.title === title);
      return hit ? { key: String(hit.number), url: hit.url } : NONE;
    },
    // What a playbook event means on GitHub: gate news on the feature issue, a finished task closes its issue.
    onEvent: (name, d) => {
      const epic = d.keys.epic && d.keys.epic.key;
      if (name === 'task-done') {
        const t = d.keys[`task:${d.task}`];
        if (!t) return NONE;
        comment(t.key, `Task ${d.task} is merged into the feature branch.`);
        return transition(t.key, 'closed');
      }
      if (!epic) return NONE;
      const text = {
        request: `The ${d.gate} gate is awaiting approval.`,
        approve: `The ${d.gate} gate is approved.`,
        reject: `The ${d.gate} gate is rejected${d.reason ? `: ${d.reason}` : '.'}`,
        reopen: `The ${d.gate} gate is reopened.`,
        release: 'Released.',
      }[name];
      return text ? comment(epic, text) : NONE;
    },
  };
}

module.exports = { github };
