'use strict';
// The `jira` tracker adapter, through the JIRA REST API v2 (Cloud and Data Center both serve it,
// and it takes plain-text bodies). Credentials come only from the environment:
//   JIRA_BASE_URL, and JIRA_EMAIL + JIRA_API_TOKEN (Cloud, basic auth) or JIRA_PAT (Data Center, bearer).
// A feature is an Epic, each requirement a Story under it, each task a Sub-task under the Story of
// the first requirement it covers. Every item is labelled `playbook`. Adapters are synchronous, so
// each request runs in a child node process (fetch) with a 60 s timeout.
const { spawnSync } = require('node:child_process');
const { READY, CLAIMED, HUMAN, presetOf } = require('../queue');

const NONE = { key: null, url: null };

// Reads {method,url,headers,body} on stdin and writes {status,text} or {error} on stdout.
const FETCH = `let s='';process.stdin.on('data',(d)=>{s+=d;}).on('end',async()=>{const q=JSON.parse(s);
try{const r=await fetch(q.url,{method:q.method,headers:q.headers,body:q.body});
process.stdout.write(JSON.stringify({status:r.status,text:await r.text()}));}
catch(e){process.stdout.write(JSON.stringify({error:String((e&&e.cause&&e.cause.message)||(e&&e.message)||e)}));}});`;

// The real transport. Returns { status, text } or throws with the network error.
function fetchExec(req, timeoutMs = 60000) {
  const r = spawnSync(process.execPath, ['-e', FETCH], { input: JSON.stringify(req), encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  if (r.error && r.error.code === 'ETIMEDOUT') throw new Error(`no answer in ${timeoutMs / 1000} s`);
  if (r.error) throw r.error;
  let out;
  try { out = JSON.parse(r.stdout); } catch { throw new Error(`no response (exit ${r.status})`); }
  if (out.error) throw new Error(out.error);
  return out;
}

// A JQL string literal: double-quoted, with backslash and quote escaped.
const jqlString = (s) => `"${String(s).replace(/[\\"]/g, '\\$&')}"`;
// Text for `summary ~`: Lucene's special characters become spaces; find compares exactly afterwards.
const searchText = (s) => String(s).replace(/[+\-&|!(){}[\]^~*?\\:"/]/g, ' ').replace(/\s+/g, ' ').trim();
const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((s) => s.trim()).filter(Boolean);

// opts: tracker.* config. env: { root, stderr, exec, vars, timeoutMs } where exec and vars are test
// seams and timeoutMs bounds each request (the release gate needs an answer inside its hook timeout).
function jira(opts = {}, env = {}) {
  const exec = env.exec || ((req) => fetchExec(req, env.timeoutMs));
  const vars = env.vars || process.env;
  const warn = (s) => (env.stderr || process.stderr).write(`playbook: jira: ${s}\n`);
  const types = { epic: opts.epicType || 'Epic', requirement: opts.requirementType || 'Story', task: opts.taskType || 'Sub-task' };
  const status = { inProgress: opts.inProgress || 'In Progress', done: opts.done || 'Done' };

  const creds = () => {
    const base = (vars.JIRA_BASE_URL || '').replace(/\/+$/, '');
    const pat = vars.JIRA_PAT;
    const basic = vars.JIRA_EMAIL && vars.JIRA_API_TOKEN;
    if (!base || !(pat || basic)) {
      throw new Error('JIRA needs JIRA_BASE_URL and either JIRA_EMAIL plus JIRA_API_TOKEN (Cloud) or JIRA_PAT (Data Center) in the environment');
    }
    let u;
    try { u = new URL(base); } catch { throw new Error('JIRA_BASE_URL is not a URL'); }
    // The token must never travel in cleartext; plain http only to this machine.
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) {
      throw new Error('JIRA_BASE_URL must use https (http only for localhost or 127.0.0.1)');
    }
    if (!opts.project) throw new Error('tracker.project is not set; run config set tracker.project <KEY>');
    const secret = pat || vars.JIRA_API_TOKEN;
    const auth = pat ? `Bearer ${pat}` : `Basic ${Buffer.from(`${vars.JIRA_EMAIL}:${vars.JIRA_API_TOKEN}`).toString('base64')}`;
    return { base, auth, redact: (m) => m.split(secret).join('***') };
  };

  const call = (method, p, body) => {
    const c = creds();
    const where = `JIRA ${method} ${p.split('?')[0]}`;
    let r;
    try {
      r = exec({ method, url: c.base + p, headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: c.auth }, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) { throw new Error(c.redact(`${where}: ${e.message}`)); }
    if (r.status < 200 || r.status >= 300) {
      let why = '';
      try { const j = JSON.parse(r.text); why = [...(j.errorMessages || []), ...Object.values(j.errors || {})].join('; '); } catch { /* not JSON */ }
      throw new Error(c.redact(`${where}: HTTP ${r.status}${why ? ` ${why.slice(0, 300)}` : ''}`));
    }
    return { json: r.text ? JSON.parse(r.text) : {}, base: c.base };
  };
  const issue = (key) => `/rest/api/2/issue/${encodeURIComponent(key)}`;

  // Exact summary match among playbook-labelled issues of the project, optionally under a parent.
  // Under a parent there is no `summary ~`: its tokenising could miss an issue and cause a duplicate.
  const find = ({ title, parent, epicChild } = {}) => {
    const clauses = [`project = ${jqlString(opts.project)}`, 'labels = "playbook"'];
    const text = searchText(title);
    if (parent) clauses.push(`${epicChild && opts.epicLink ? `cf[${String(opts.epicLink).replace(/\D/g, '')}]` : 'parent'} = ${jqlString(parent)}`);
    else if (text) clauses.push(`summary ~ ${jqlString(text)}`);
    const q = `jql=${encodeURIComponent(clauses.join(' AND '))}&fields=summary&maxResults=50`;
    // Cloud retired /search for /search/jql (pages by token); Data Center has only /search (startAt).
    const dc = !!vars.JIRA_PAT;
    let page = '';
    let seen = 0;
    // shortcut: at most 20 pages (1000 issues) per search; raise it if a feature ever has more.
    for (let n = 0; n < 20; n += 1) {
      const { json, base } = call('GET', `/rest/api/2/${dc ? 'search' : 'search/jql'}?${q}${page}`);
      const issues = json.issues || [];
      const hit = issues.find((i) => i.fields && i.fields.summary === title);
      if (hit) return { key: hit.key, url: `${base}/browse/${hit.key}` };
      seen += issues.length;
      if (dc) {
        if (issues.length < 50 || seen >= (json.total || 0)) break;
        page = `&startAt=${seen}`;
      } else {
        if (json.isLast || !json.nextPageToken) break;
        page = `&nextPageToken=${encodeURIComponent(json.nextPageToken)}`;
      }
    }
    return NONE;
  };

  // Finds first, so an issue created before a lost answer is never created twice.
  const create = (kind, title, body, parent) => {
    // JIRA refuses summaries over 255 characters; the full text is in the description.
    const summary = title.length > 255 ? `${title.slice(0, 254)}…` : title;
    const epicChild = kind === 'requirement';
    const found = find({ title: summary, parent, epicChild });
    if (found.key) return found;
    const fields = {
      project: { key: opts.project },
      summary,
      // JIRA refuses descriptions over 32767 characters.
      description: (body || '').slice(0, 32767),
      issuetype: { name: types[kind] },
      labels: ['playbook', ...list(opts.labels)],
    };
    const comps = list(opts.components);
    if (comps.length) fields.components = comps.map((name) => ({ name }));
    // Data Center Epics may need their Epic Name field.
    if (kind === 'epic' && opts.epicName) fields[opts.epicName] = summary;
    // A requirement is its own acceptance criterion; a project may keep that in a field of its own.
    if (kind === 'requirement' && opts.acceptanceField && body) fields[opts.acceptanceField] = body.slice(0, 32767);
    if (parent) {
      if (epicChild && opts.epicLink) fields[opts.epicLink] = parent;
      else fields.parent = { key: parent };
    }
    const { json, base } = call('POST', '/rest/api/2/issue', { fields });
    if (!json.key) throw new Error('JIRA create gave no issue key');
    return { key: json.key, url: `${base}/browse/${json.key}` };
  };

  const comment = (key, text) => { call('POST', `${issue(key)}/comment`, { body: text }); return NONE; };
  // The status name of an issue (the release gate's change-ticket check). Throws when JIRA cannot answer.
  const issueStatus = (key) => {
    const { json } = call('GET', `${issue(key)}?fields=status`);
    const s = json.fields && json.fields.status && json.fields.status.name;
    if (!s) throw new Error(`JIRA gave no status for ${key}`);
    return String(s);
  };
  // Moves an issue by status (or transition) name. An unknown name warns and moves nothing.
  const transition = (key, name) => {
    const { json } = call('GET', `${issue(key)}/transitions`);
    const want = String(name).toLowerCase();
    const t = (json.transitions || []).find((x) => String(x.name).toLowerCase() === want || (x.to && String(x.to.name).toLowerCase() === want));
    if (!t) {
      warn(`${key} has no transition to "${name}" (available: ${(json.transitions || []).map((x) => x.name).join(', ') || 'none'}); left as it is`);
      return NONE;
    }
    call('POST', `${issue(key)}/transitions`, { transition: { id: t.id } });
    return NONE;
  };

  // The work queue (L3-9): issues the JQL finds (default: open, labelled agent-ready, in the project).
  // JIRA comments show HTML comments as text, so the claim and release markers are visible bracket
  // tags. A claim is a comment, not an issue property: comments keep their order, so after a re-read
  // the first claim since the last release wins; a property is last-write-wins and two runners that
  // re-read at different moments could both see their own.
  const CLAIM = /\[playbook-claim:([^\]\s]+)\]/;
  const RELEASE = /\[playbook-release(?::([^\]\s]+))?\]/;
  // Text from agents or findings cannot carry a marker, or a mention that notifies someone.
  const plain = (s) => String(s || '').replace(/\[(?=playbook-|~)/gi, '( ');
  const shortSummary = (t) => (t.length > 255 ? `${t.slice(0, 254)}…` : t);
  const searchPath = () => `/rest/api/2/${vars.JIRA_PAT ? 'search' : 'search/jql'}`;
  const labelsOf = (i) => (i.fields && i.fields.labels) || [];
  const busy = (i) => labelsOf(i).some((l) => l === CLAIMED || l === HUMAN);
  const relabel = (key, add, remove) => call('PUT', issue(key), { update: { labels: [...add.map((l) => ({ add: l })), ...remove.map((l) => ({ remove: l }))] } });
  const fieldList = () => ['summary', 'description', 'labels', 'creator', opts.acceptanceField].filter(Boolean).join(',');
  // The preset (kind, tier, human) is the issue property playbook-item, and it is read only on an
  // issue created by a filer in tracker.trustedFilers (account ids on Cloud, user names on Data
  // Center): anyone who may create an issue may set a property on it. Unset, kind and tier are
  // ignored and triage runs; human is honoured from anyone, since it only holds the item for a
  // person. The description is never read for a preset.
  const trustedFilers = list(opts.trustedFilers);
  const preset = (i) => {
    const prop = i.properties && i.properties['playbook-item'];
    const c = (i.fields && i.fields.creator) || {};
    if (prop === undefined) return {};
    if (![c.accountId, c.name, c.key].some((id) => id && trustedFilers.includes(id))) return prop && prop.human === true ? { human: true } : {};
    if (!prop || typeof prop !== 'object' || Array.isArray(prop)) return { bad: 'the playbook-item property is not an object' };
    return presetOf(Object.entries(prop).map(([k, v]) => [k, String(v)]));
  };
  const toItem = (i, base) => {
    const f = i.fields || {};
    const ac = opts.acceptanceField && typeof f[opts.acceptanceField] === 'string' ? f[opts.acceptanceField].trim() : '';
    const body = [String(f.description || '').trim(), ac && `Acceptance criteria:\n${ac}`].filter(Boolean).join('\n\n');
    return { key: i.key, title: String(f.summary || ''), body, url: `${base}/browse/${i.key}`, ...preset(i) };
  };
  // Every comment of an issue, oldest first. shortcut: at most 20 pages of 100.
  const comments = (key) => {
    const all = [];
    for (let n = 0; n < 20; n += 1) {
      const { json } = call('GET', `${issue(key)}/comment?startAt=${all.length}&maxResults=100`);
      const page = json.comments || [];
      all.push(...page);
      if (!page.length || all.length >= (json.total || 0)) break;
    }
    return all;
  };
  // Markers count only from the runner's own account (GET /myself) or an account in
  // tracker.trustedFilers, so anyone else who can comment cannot block an item with a claim or free
  // one with a release. Runners on other accounts are listed there, or two of them would both win.
  let myself = null;
  const ids = (u) => (u ? [u.accountId, u.name, u.key].filter(Boolean) : []);
  const me = () => {
    if (!myself) {
      myself = ids(call('GET', '/rest/api/2/myself').json);
      if (!myself.length) { myself = null; throw new Error('JIRA gave no account for /myself'); }
    }
    return myself;
  };
  const trustedAuthor = (c) => ids(c.author).some((id) => me().includes(id) || trustedFilers.includes(id));
  // The runner holding the issue: the first claim still standing, in comment order. A plain
  // [playbook-release] (a question, or a person) withdraws every claim before it, and
  // [playbook-release:<runner>] withdraws that runner's claim only, so a runner that lost or
  // failed cannot free the winner's, and a loser (which withdraws at once) never inherits it.
  const holder = (list) => {
    let active = [];
    for (const c of list) {
      if (!trustedAuthor(c)) continue;
      const b = c.body || '';
      const r = RELEASE.exec(b);
      if (r) active = r[1] ? active.filter((x) => x !== r[1]) : [];
      const m = CLAIM.exec(b);
      if (m && !active.includes(m[1])) active.push(m[1]);
    }
    return active[0] || null;
  };
  // Withdraws a runner's claim (a winner that gives up, a loser, or a claim that failed), then
  // reads the comments again: the in-progress label is dropped only when no claim is left
  // standing, since otherwise it is the holder's. Whoever withdraws last sees no holder and drops
  // it, so the label never outlives every claim. If the read fails the label is dropped too; a
  // label dropped under a live holder is put back by the next runner's claim, which then loses.
  // Each step is tried, and the first error is thrown.
  const release = (key, runner) => {
    let err = null;
    try { comment(key, `The claim is withdrawn. [playbook-release${runner ? `:${runner}` : ''}]`); } catch (e) { err = e; }
    let other = null;
    try { other = holder(comments(key)); } catch { /* unknown: drop the label */ }
    if (!other) try { relabel(key, [], [CLAIMED]); } catch (e) { err = err || e; }
    if (err) throw err;
  };
  const fieldsOf = (key) => call('GET', `${issue(key)}?fields=labels,status`).json;
  const doneNow = (i) => { const s = i.fields && i.fields.status; return !!(s && s.statusCategory && s.statusCategory.key === 'done'); };
  const finishedNow = (i) => doneNow(i) && !labelsOf(i).includes(CLAIMED);
  const queue = {
    // shortcut: the first 100 issues the JQL finds; page like find does if a queue ever holds more.
    ready: () => {
      const jql = opts.queueJql || `project = ${jqlString(opts.project)} AND labels = ${jqlString(READY)} AND statusCategory != Done ORDER BY created ASC`;
      const { json, base } = call('GET', `${searchPath()}?jql=${encodeURIComponent(jql)}&fields=${encodeURIComponent(fieldList())}&properties=playbook-item&maxResults=100`);
      return (json.issues || []).filter((i) => !busy(i)).map((i) => toItem(i, base));
    },
    // One issue as a queue item, whatever its labels (start from a key).
    get: (key) => {
      const { json, base } = call('GET', `${issue(key)}?fields=${encodeURIComponent(fieldList())}&properties=playbook-item`);
      if (!json.key) throw new Error(`JIRA gave no issue for ${key}`);
      return toItem(json, base);
    },
    claim: (key, runner) => {
      const { json: now } = call('GET', `${issue(key)}?fields=labels,status`);
      const cat = now.fields && now.fields.status && now.fields.status.statusCategory;
      if (busy(now) || (cat && cat.key === 'done')) return false;
      me(); // before the marker: a runner that cannot tell its own claim must not post one
      comment(key, `Claimed by a mint-playbook runner. [playbook-claim:${runner}]`);
      // If withdrawing fails too, a person posts [playbook-release] to free the item.
      const withdraw = () => { try { release(key, runner); } catch { /* a person must release it */ } };
      let won = false;
      try {
        relabel(key, [CLAIMED], []);
        won = holder(comments(key)) === runner;
        // A loser withdraws its marker at once, so it never becomes the holder when the winner
        // releases later; the winner's label stays, since the winner still holds the issue.
        if (!won) { withdraw(); return false; }
        transition(key, status.inProgress);
        return true;
      } catch (e) {
        withdraw();
        throw e;
      }
    },
    release,
    // The feature from this issue is done: every claim is released and the issue moves to Done.
    // Run again once that holds, it changes nothing.
    finish: (key) => {
      const now = fieldsOf(key);
      if (finishedNow(now)) return;
      // Released already (only the transition failed): no second release comment.
      if (labelsOf(now).includes(CLAIMED) || holder(comments(key))) release(key);
      if (!doneNow(now)) transition(key, status.done);
    },
    // Read only: no in-progress label, and the issue is Done (what finish leaves).
    finished: (key) => finishedNow(fieldsOf(key)),
    // Read only: the in-progress label or a claim still standing.
    held: (key) => labelsOf(fieldsOf(key)).includes(CLAIMED) || !!holder(comments(key)),
    ask: (key, question) => {
      comment(key, `A person is needed before this can be worked on:\n\n${plain(question)}\n\nAnswer here, then remove the needs-human label to put it back in the queue. [playbook-release]`);
      relabel(key, [HUMAN], [CLAIMED]);
    },
    // A Bug (tracker.queueType) labelled agent-ready, with the preset as its playbook-item property,
    // unless an open agent-ready issue of the project has this summary.
    add: ({ title, body, ...p }) => {
      const summary = shortSummary(plain(title).trim());
      const text = searchText(summary);
      const jql = [`project = ${jqlString(opts.project)}`, `labels = ${jqlString(READY)}`, 'statusCategory != Done', text && `summary ~ ${jqlString(text)}`].filter(Boolean).join(' AND ');
      const { json, base } = call('GET', `${searchPath()}?jql=${encodeURIComponent(jql)}&fields=summary&maxResults=50`);
      const hit = (json.issues || []).find((i) => i.fields && i.fields.summary === summary);
      if (hit) return { key: hit.key, url: `${base}/browse/${hit.key}`, existed: true };
      const fields = {
        project: { key: opts.project },
        summary,
        description: plain(body).trim().slice(0, 32767),
        issuetype: { name: opts.queueType || 'Bug' },
        labels: [READY, ...list(opts.labels)],
      };
      const comps = list(opts.components);
      if (comps.length) fields.components = comps.map((name) => ({ name }));
      const value = { kind: p.kind, ...(p.tier ? { tier: p.tier } : {}), ...(p.human ? { human: true } : {}) };
      // The property is set in the create call, so an item never exists without its preset.
      const { json: made } = call('POST', '/rest/api/2/issue', { fields, properties: [{ key: 'playbook-item', value }] });
      if (!made.key) throw new Error('JIRA create gave no issue key');
      return { key: made.key, url: `${base}/browse/${made.key}` };
    },
  };

  return {
    name: 'jira',
    queue,
    nestsTasks: true,
    createEpic: ({ title, body }) => create('epic', title, body),
    // A task goes under the Story of a requirement it covers; without one it becomes a
    // requirement-type item under the Epic, since JIRA refuses a Sub-task under an Epic.
    createItem: ({ kind, title, body, parent, story }) => {
      if (kind === 'task' && !story) return create('requirement', title, body, parent);
      return create(kind === 'task' ? 'task' : 'requirement', title, body, kind === 'task' ? story : parent);
    },
    // The parent is set when the issue is created.
    link: () => NONE,
    transition,
    comment,
    find,
    issueStatus,
    // Gate news goes on the Epic; tasks approved starts the work; a finished task and the release are Done.
    onEvent: (name, d) => {
      const keys = d.keys || {};
      if (name === 'task-done') {
        const t = keys[`task:${d.task}`];
        if (!t) return NONE;
        comment(t.key, `Task ${d.task} is merged into the feature branch.`);
        return transition(t.key, status.done);
      }
      const epic = keys.epic && keys.epic.key;
      if (!epic) return NONE;
      const text = {
        request: `The ${d.gate} gate is awaiting approval.`,
        approve: `The ${d.gate} gate is approved.`,
        reject: `The ${d.gate} gate is rejected${d.reason ? `: ${d.reason}` : '.'}`,
        reopen: `The ${d.gate} gate is reopened.`,
        release: 'Released.',
        pr: d.url ? `Pull request: ${d.url}` : '',
      }[name];
      if (text) comment(epic, text);
      const items = Object.entries(keys);
      if (name === 'approve' && d.gate === 'tasks') {
        for (const [ref, v] of items) if (ref === 'epic' || ref.startsWith('task:')) transition(v.key, status.inProgress);
      }
      if (name === 'release') for (const [ref, v] of items) if (!ref.startsWith('task:')) transition(v.key, status.done);
      return NONE;
    },
  };
}

module.exports = { jira, jqlString, searchText };
