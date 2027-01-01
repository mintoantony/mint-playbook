'use strict';
// The `github` tracker adapter, through the gh CLI. Credentials are gh's own login (gh auth);
// nothing is stored. A feature is a parent issue (label playbook), each requirement and task an
// issue (labels playbook + req or task) that names its parent and is added as a sub-issue.
const { spawnSync } = require('node:child_process');
const { marker, markerText, hasMarker, noMarker } = require('../queue');

const LABELS = { playbook: '5319e7', req: '0e8a16', task: '1d76db' };

// The output of gh api <issue comments> --paginate --slurp (an array of pages, each an array of
// REST comments) as [{ body, login, bot, assoc }]. Parsed here, not with --jq, so a test runs the
// real code: gh's jq is built in and cannot run without gh. --slurp needs gh 2.48 or later.
function parseComments(out) {
  const pages = JSON.parse(out || '[]');
  if (!Array.isArray(pages)) throw new Error('gh gave no list of comment pages');
  return pages.flat().map((c) => ({ body: c.body, login: c.user && c.user.login, bot: !!c.user && c.user.type === 'Bot', assoc: c.author_association }));
}
const NONE = { key: null, url: null };

// Runs gh and returns stdout, or throws with gh's own message. Without tracker.repo, gh is
// pinned to the remote's repository, read at the first call.
function ghExec(root, pin) {
  let env;
  return (args, input) => {
    if (pin && env === undefined) { const gpr = require('../github-pr'); env = gpr.ghEnv(gpr.personRepo(root)) || null; }
    const r = spawnSync('gh', args, { cwd: root, env: env || undefined, encoding: 'utf8', input, timeout: 60000, windowsHide: true });
    if (r.error && r.error.code === 'ENOENT') throw new Error('gh is not installed; install the GitHub CLI and run gh auth login');
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')}: ${(r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || `exit ${r.status}`}`);
    return r.stdout;
  };
}

// opts: tracker.* config (repo). env: { root, exec } where exec is a test seam for gh.
function github(opts = {}, env = {}) {
  const gh = env.exec || ghExec(env.root || process.cwd(), !opts.repo);
  const repo = opts.repo ? ['--repo', opts.repo] : [];
  const api = (p) => `repos/${opts.repo || '{owner}/{repo}'}/${p}`;
  // tracker.assign false: claims add no assignee. A GitHub Actions token is a bot that cannot be one.
  const me = (flag) => (String(opts.assign) === 'false' ? [] : [flag, '@me']);
  let labelled = false;
  const labels = () => {
    if (labelled) return;
    // Without --force, so a colour or description the owner set is kept.
    for (const [name, color] of Object.entries(LABELS)) {
      try { gh(['label', 'create', name, '--color', color, ...repo]); } catch (e) { if (!/already exists/i.test(e.message)) throw e; }
    }
    labelled = true;
  };
  // GitHub refuses titles over 256 characters; the full text is in the body.
  const shorten = (title) => (title.length > 256 ? `${title.slice(0, 255)}…` : title);
  // An existing playbook issue with exactly this title and this parent, or null. The phrase is
  // quoted (text, never qualifiers) and capped below GitHub's 256-character query limit; the exact
  // title compare is the real filter.
  // shortcut: search is eventually consistent, so a retry seconds after a create can still miss
  // the issue; list issues through the REST API if duplicates show up in practice.
  const existing = (title, parent) => {
    const q = `"${title.slice(0, 200).replace(/["\\]/g, ' ')}" in:title`;
    const list = JSON.parse(gh(['issue', 'list', ...repo, '--state', 'all', '--label', 'playbook', '--search', q, '--json', 'number,url,title,body', '--limit', '50']) || '[]');
    const hit = list.find((i) => i.title === title && (!parent || new RegExp(`(^|\\n)Part of #${parent}\\s*$`).test(i.body || '')));
    return hit ? { key: String(hit.number), url: hit.url } : null;
  };
  // The child becomes a sub-issue of the parent (the REST API wants the child's id, not its number).
  // A failed link is checked against the parent's sub-issues, so a retry after a lost answer passes.
  const subIssue = (child, parent) => {
    const id = gh(['api', api(`issues/${child}`), '--jq', '.id']).trim();
    try {
      gh(['api', '-X', 'POST', api(`issues/${parent}/sub_issues`), '-F', `sub_issue_id=${id}`]);
    } catch (e) {
      const ids = gh(['api', api(`issues/${parent}/sub_issues`), '--paginate', '--jq', '.[].id']).split(/\s+/);
      if (!ids.includes(id)) throw e;
    }
  };
  // Items are looked up first, so one created by a call whose answer was lost (a timeout) is not
  // created twice. Epics are not: a title alone cannot tell this feature from another or an old one.
  // gh issue create prints the new issue's URL; its number is the key.
  const create = (title, body, names, parent) => {
    const short = shorten(title);
    const found = parent ? existing(short, parent) : null;
    if (found) return found;
    labels();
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

  // A task's phase, as a label on its issue. The names differ from the queue's in-progress label,
  // which is a runner's claim. tracker.inProgress, tracker.inReview and tracker.blocked rename them.
  const PROGRESS = {
    doing: [opts.inProgress || 'in progress', 'fbca04'],
    review: [opts.inReview || 'in review', '1d76db'],
    blocked: [opts.blocked || 'blocked', 'd93f0b'],
  };
  const progress = (key, phase, { text, reopen } = {}) => {
    const on = PROGRESS[phase] && PROGRESS[phase][0];
    const off = Object.values(PROGRESS).map(([name]) => name).filter((name) => name !== on);
    const edit = () => gh(['issue', 'edit', String(key), ...repo, ...(on ? ['--add-label', on] : []), ...off.flatMap((l) => ['--remove-label', l])]);
    if (reopen) transition(key, 'open');
    try { edit(); } catch (e) {
      // gh refuses a label the repository does not have yet, also one to remove.
      if (!/not found/i.test(e.message)) throw e;
      for (const [name, color] of Object.values(PROGRESS)) {
        try { gh(['label', 'create', name, '--color', color, ...repo]); } catch (x) { if (!/already exists/i.test(x.message)) throw x; }
      }
      edit();
    }
    if (text) comment(key, text);
    return NONE;
  };
  // The sub-issues of a parent issue, for adopting issues that were made by hand.
  const children = (key) => {
    const url = JSON.parse(gh(['api', api(`issues/${key}`)])).html_url;
    const pages = JSON.parse(gh(['api', api(`issues/${key}/sub_issues`), '--paginate', '--slurp']) || '[]');
    return { url, items: pages.flat().map((i) => ({ key: String(i.number), url: i.html_url, title: i.title })) };
  };

  // The work queue (L3-9): open issues labelled agent-ready. A claim adds the assignee and the
  // in-progress label and posts a claim marker; it then re-reads the issue, and the first claim
  // marker since the last release wins, so of two runners racing for one issue only one works on it.
  const Q = { 'agent-ready': '0e8a16', 'in-progress': 'fbca04', 'needs-human': 'd93f0b' };
  let qLabelled = false;
  const qLabels = () => {
    if (qLabelled) return;
    for (const [name, color] of Object.entries(Q)) {
      try { gh(['label', 'create', name, '--color', color, ...repo]); } catch (e) { if (!/already exists/i.test(e.message)) throw e; }
    }
    qLabelled = true;
  };
  const names = (i) => (i.labels || []).map((l) => l.name);
  const view = (key, fields) => JSON.parse(gh(['issue', 'view', String(key), ...repo, '--json', fields]));
  const CLAIM = /<!-- playbook-claim:(\S+) -->/;
  // <!-- playbook-release --> (a question, a finish, or a person) withdraws every claim before it;
  // <!-- playbook-release:<runner> --> only that runner's, as on JIRA (#67), so a loser never frees the winner.
  const RELEASE = /<!-- playbook-release(?::(\S+))? -->/;
  // A body marker is honoured only from an author who may set it: the repository's owner, members
  // and collaborators, or the github-actions bot of the bands workflow. Only the author and people
  // with write access can edit a body, so anyone else's marker is ignored and triage runs.
  // gh issue list has no author association, so it is read through the REST API, per marked issue.
  const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
  const trusted = (n) => {
    const [assoc, login] = gh(['api', api(`issues/${n}`), '--jq', '.author_association + " " + .user.login']).trim().split(/\s+/);
    return TRUSTED.has(assoc) || login === 'github-actions[bot]';
  };
  // Claim and release markers count only from this runner's own gh login, or from an author the
  // preset rule trusts (owner, member, collaborator, the github-actions bot). Anyone else's marker
  // is ignored, so a stranger cannot block an item or free a claim. Other runners' logins must
  // count too: with own-login-only, two runners signed in as different people would both win.
  // The login is the one whose token posts the claim: in Actions that is publish's write token.
  // An identity is a login and whether it is a bot: a person whose login equals an app's slug
  // (my-app against my-app[bot]) is someone else.
  let ident = null;
  const host = opts.repo && opts.repo.split('/').length === 3 ? ['--hostname', opts.repo.split('/')[0]] : [];
  // GraphQL gives a bot's login without the [bot] suffix the REST API adds.
  const bare = (s) => String(s || '').toLowerCase().replace(/\[bot\]$/, '');
  const self = () => {
    if (ident) return ident;
    let l = '';
    try { l = gh(['api', 'user', ...host, '--jq', '.login + " " + .type']).trim(); } catch { /* an app or Actions token cannot read /user */ }
    if (!l) l = gh(['api', 'graphql', ...host, '-f', 'query={viewer{login __typename}}', '--jq', '.data.viewer.login + " " + .data.viewer.__typename']).trim();
    const [name, type] = l.split(/\s+/);
    if (!name) throw new Error('gh gave no login for this runner');
    ident = { login: bare(name), bot: type === 'Bot' || /\[bot\]$/i.test(name) };
    return ident;
  };
  // The comments of an issue through the REST API, which gives each author's type (gh issue view does not).
  const comments = (key) => parseComments(gh(['api', api(`issues/${key}/comments`), '--paginate', '--slurp']));
  const counts = (c) => {
    const who = bare(c.login);
    if (!who) return false;
    const me = self();
    return (who === me.login && !!c.bot === me.bot) || (!!c.bot && who === 'github-actions') || TRUSTED.has(c.assoc);
  };
  // The runner holding the issue: the first counted claim still standing, in comment order.
  const holder = (list) => {
    let active = [];
    for (const c of list) {
      if (!counts(c)) continue;
      const r = RELEASE.exec(c.body || '');
      if (r) active = r[1] ? active.filter((x) => x !== r[1]) : [];
      const m = CLAIM.exec(c.body || '');
      if (m && !active.includes(m[1])) active.push(m[1]);
    }
    return active[0] || null;
  };
  const queue = {
    ready: () => JSON.parse(gh(['issue', 'list', ...repo, '--state', 'open', '--label', 'agent-ready', '--json', 'number,title,body,url,labels', '--limit', '100']) || '[]')
      .filter((i) => !names(i).some((n) => n === 'in-progress' || n === 'needs-human'))
      .sort((a, b) => a.number - b.number)
      .map((i) => ({ key: String(i.number), title: i.title, body: i.body || '', url: i.url, ...(hasMarker(i.body) && trusted(i.number) ? marker(i.body) : {}) })),
    claim: (key, runner) => {
      const now = view(key, 'labels,state');
      if (now.state !== 'OPEN' || names(now).some((n) => n === 'in-progress' || n === 'needs-human')) return false;
      self(); // before the marker: a runner that cannot tell its own claim must not post one
      qLabels();
      comment(key, `Claimed by a mint-playbook runner.\n<!-- playbook-claim:${runner} -->`);
      // Withdraws this runner's marker, then reads again: the label and assignee go only when no
      // claim is left standing (or the read fails), since otherwise they are the holder's. As on
      // JIRA (#67). If that fails as well, a person must release it.
      const withdraw = () => {
        try {
          comment(key, `The claim is withdrawn.\n<!-- playbook-release:${runner} -->`);
          let other = null;
          try { other = holder(comments(key)); } catch { /* unknown: drop the label */ }
          if (!other) gh(['issue', 'edit', String(key), ...repo, '--remove-label', 'in-progress', ...me('--remove-assignee')]);
        } catch { /* a person must release it */ }
      };
      let won;
      try {
        gh(['issue', 'edit', String(key), ...repo, ...me('--add-assignee'), '--add-label', 'in-progress']);
        won = holder(comments(key)) === runner;
      } catch (e) {
        withdraw();
        throw e;
      }
      // A loser withdraws at once. So does a runner whose own marker did not count (a bot that gh
      // reports as a User): with no claim standing, it would otherwise leave the item stuck.
      if (!won) withdraw();
      return won;
    },
    held: (key) => names(view(key, 'labels')).includes('in-progress') || !!holder(comments(key)),
    ask: (key, question) => {
      qLabels();
      comment(key, `A person is needed before this can be worked on:\n\n${question}\n\nAnswer here, then remove the needs-human label to put it back in the queue.\n<!-- playbook-release -->`);
      gh(['issue', 'edit', String(key), ...repo, '--add-label', 'needs-human', '--remove-label', 'in-progress', ...me('--remove-assignee')]);
    },
    // The feature from this issue is done: the claim is released, and the issue closed unless the
    // PR's "Closes #n" closed it already. Run again, it changes nothing.
    finish: (key) => {
      const now = view(key, 'labels,state');
      if (names(now).includes('in-progress')) {
        comment(key, 'The feature from this issue is done; the claim is released.\n<!-- playbook-release -->');
        gh(['issue', 'edit', String(key), ...repo, '--remove-label', 'in-progress', ...me('--remove-assignee')]);
      }
      if (now.state === 'OPEN') transition(key, 'closed');
    },
    // Read only: the claim is released and the issue closed (what finish leaves).
    finished: (key) => {
      const now = view(key, 'labels,state');
      return now.state !== 'OPEN' && !names(now).includes('in-progress');
    },
    // An agent-ready issue with the preset as a marker, unless an open agent-ready issue has this title.
    add: ({ title, body, ...p }) => {
      const short = shorten(noMarker(title).trim());
      const q = `"${short.slice(0, 200).replace(/["\\]/g, ' ')}" in:title`;
      const hit = JSON.parse(gh(['issue', 'list', ...repo, '--state', 'open', '--label', 'agent-ready', '--search', q, '--json', 'number,title,url', '--limit', '50']) || '[]').find((i) => i.title === short);
      if (hit) return { key: String(hit.number), url: hit.url, existed: true };
      qLabels();
      const url = gh(['issue', 'create', ...repo, '--title', short, '--body-file', '-', '--label', 'agent-ready'], `${noMarker(body).trim()}\n\n${markerText(p)}`.trim()).trim().split(/\r?\n/).pop();
      const m = /\/issues\/(\d+)\s*$/.exec(url);
      if (!m) throw new Error(`gh issue create gave no issue URL: ${url}`);
      return { key: m[1], url };
    },
  };

  return {
    name: 'github',
    queue,
    createEpic: ({ title, body }) => create(title, body, ['playbook']),
    // Created and linked in one call: if the link fails the key is not recorded, and the next
    // sync finds the issue and links it again.
    createItem: ({ kind, title, body, parent }) => {
      const res = create(title, `${body || ''}${parent ? `\n\nPart of #${parent}` : ''}`.trim(), ['playbook', kind === 'requirement' ? 'req' : 'task'], parent);
      if (parent) subIssue(res.key, parent);
      return res;
    },
    link: () => NONE, // done in createItem
    transition,
    comment,
    progress,
    children,
    find: ({ title, parent }) => existing(shorten(title), parent) || NONE,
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

module.exports = { github, parseComments };
