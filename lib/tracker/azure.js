'use strict';
// The `azure` tracker adapter: Azure Boards work items through the Azure DevOps REST API 7.1.
// Auth is a personal access token from AZURE_DEVOPS_PAT, or AZURE_DEVOPS_EXT_PAT (the az CLI's
// variable), sent as basic auth with an empty user. Nothing is stored.
// A feature is an Epic, each requirement a User Story and each task a Task (type names are
// options). Each item is a child of the Epic, a task of the User Story of the first requirement it
// covers, through a Hierarchy-Reverse relation set in the same create. Every item is tagged `playbook`.
const { fetchExec } = require('./gitlab');

const NONE = { key: null, url: null };
const TAG = 'playbook';
const JSON_PATCH = 'application/json-patch+json';

// The organization (or Server collection) URL, without a trailing slash. Azure DevOps Services
// only (dev.azure.com/<org> or <org>.visualstudio.com), unless tracker.server names the host of
// an Azure DevOps Server, so a mistyped org never sends the PAT to an unknown host.
function orgBase(org, server) {
  const s = String(org || '');
  if (!s) throw new Error('tracker.org is not set; run config set tracker.org https://dev.azure.com/<org>');
  const bad = () => new Error(`tracker.org ${JSON.stringify(s)} is not an Azure DevOps organization URL (https://dev.azure.com/<org> or https://<org>.visualstudio.com; for Azure DevOps Server also set tracker.server to its host)`);
  let u;
  try { u = new URL(s); } catch { throw bad(); }
  if (u.username || u.password || u.search || u.hash) throw bad();
  // The PAT must never travel in cleartext; plain http only to this machine (a Server under test).
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) {
    throw new Error('tracker.org must use https (http only for localhost or 127.0.0.1 named in tracker.server)');
  }
  const parts = u.pathname.split('/').filter(Boolean);
  const host = u.hostname.toLowerCase();
  if (host === 'dev.azure.com') {
    if (parts.length !== 1 || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(parts[0])) throw bad();
  } else if (/^[a-z0-9][a-z0-9-]*\.visualstudio\.com$/.test(host)) {
    if (parts.length > 1 || (parts.length === 1 && parts[0] !== 'DefaultCollection')) throw bad();
  } else if (!server || u.host.toLowerCase() !== String(server).toLowerCase()) {
    throw bad();
  }
  return `${u.origin}${parts.length ? `/${parts.join('/')}` : ''}`;
}

// An Azure DevOps project name: up to 64 letters, digits, spaces, _ . -; not starting with
// _ . or -, and not ending with a dot.
function checkProject(p) {
  const s = String(p || '');
  if (!s) throw new Error('tracker.project is not set; run config set tracker.project <project name>');
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,63}$/u.test(s) || s.endsWith('.')) {
    throw new Error(`tracker.project ${JSON.stringify(s)} is not an Azure DevOps project name`);
  }
  return s;
}

const id = (key) => {
  if (!/^\d+$/.test(String(key))) throw new Error(`${JSON.stringify(String(key))} is not an Azure DevOps work item id`);
  return String(key);
};
// Work item text fields hold HTML.
const html = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>');
const wiqlString = (s) => `'${String(s).replace(/'/g, "''")}'`;

// opts: tracker.* config (org, project, server, epicType, requirementType, taskType, newState,
// activeState, resolvedState, closedState). env: { stderr, exec, vars, timeoutMs } where exec
// (REST) and vars (the environment) are test seams.
function azure(opts = {}, env = {}) {
  const exec = env.exec || ((req) => fetchExec(req, env.timeoutMs));
  const vars = env.vars || process.env;
  const warn = (s) => (env.stderr || process.stderr).write(`playbook: azure: ${s}\n`);
  const TYPE = { epic: opts.epicType || 'Epic', requirement: opts.requirementType || 'User Story', task: opts.taskType || 'Task' };
  const STATE = { new: opts.newState || 'New', active: opts.activeState || 'Active', resolved: opts.resolvedState || 'Resolved', closed: opts.closedState || 'Closed' };
  const ALIAS = { open: 'new', reopen: 'new', reopened: 'new', doing: 'active', close: 'closed', done: 'closed' };

  const org = () => orgBase(opts.org, opts.server);
  const proj = () => `${org()}/${encodeURIComponent(checkProject(opts.project))}`;

  // One API call; p is relative to <org>/<project>/_apis/wit/. Returns the parsed JSON body.
  const call = (method, p, body, contentType = 'application/json') => {
    const url = `${proj()}/_apis/wit/${p}${p.includes('?') ? '&' : '?'}api-version=7.1`;
    const pat = vars.AZURE_DEVOPS_PAT || vars.AZURE_DEVOPS_EXT_PAT;
    if (!pat) throw new Error('Azure DevOps needs a personal access token (Work Items: Read & write) in AZURE_DEVOPS_PAT or AZURE_DEVOPS_EXT_PAT');
    const auth = Buffer.from(`:${pat}`).toString('base64');
    const redact = (m) => m.split(pat).join('***').split(auth).join('***');
    const where = `Azure DevOps ${method} ${p.split('?')[0]}`;
    let r;
    try {
      r = exec({ method, url, headers: { Accept: 'application/json', 'Content-Type': contentType, Authorization: `Basic ${auth}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) { throw new Error(redact(`${where}: ${e.message}`)); }
    if (r.status >= 300 && r.status < 400) throw new Error(`${where}: HTTP ${r.status} redirect refused, so the token is not sent on; set tracker.org to the final address`);
    // A PAT Azure DevOps does not accept can come back as 203 with a sign-in page, not 401.
    if (r.status === 203) throw new Error(`${where}: HTTP 203 (a sign-in page): the personal access token was not accepted`);
    if (r.status < 200 || r.status >= 300) {
      let why = '';
      try { const j = JSON.parse(r.text); why = typeof j.message === 'string' ? j.message : ''; } catch { /* not JSON */ }
      const e = new Error(redact(`${where}: HTTP ${r.status}${why ? ` ${why.slice(0, 300)}` : ''}`));
      e.status = r.status;
      throw e;
    }
    try { return r.text ? JSON.parse(r.text) : {}; } catch { throw new Error(`${where}: HTTP ${r.status} but the answer is not JSON`); }
  };
  const res = (n) => ({ key: String(n), url: `${proj()}/_workitems/edit/${n}` });

  // Azure DevOps refuses titles over 255 characters; the full text is in the description.
  const shorten = (title) => (title.length > 255 ? `${title.slice(0, 254)}…` : title);

  // An item with exactly this title, kind's type, the playbook tag and this parent, or null.
  // WIQL narrows (its = ignores case), the exact compare decides. Epics are not looked up: a
  // title alone cannot tell this feature from another or an old one (as in the gitlab adapter).
  // shortcut: the first 200 hits only; page through them if a project ever has more same-titled items.
  const find = ({ title, parent, kind = 'task' } = {}) => {
    if (!parent) return NONE;
    const t = shorten(String(title || ''));
    const query = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = ${wiqlString(TYPE[kind] || TYPE.task)} AND [System.Title] = ${wiqlString(t)} AND [System.Tags] CONTAINS ${wiqlString(TAG)} AND [System.Parent] = ${id(parent)}`;
    const ids = (call('POST', 'wiql', { query }).workItems || []).map((w) => w.id).slice(0, 200);
    if (!ids.length) return NONE;
    const hit = (call('GET', `workitems?ids=${ids.join(',')}&fields=System.Title`).value || []).find((w) => w.fields && w.fields['System.Title'] === t);
    return hit ? res(hit.id) : NONE;
  };

  const create = (kind, title, body, parent) => {
    const ops = [
      { op: 'add', path: '/fields/System.Title', value: shorten(title) },
      { op: 'add', path: '/fields/System.Tags', value: TAG },
    ];
    if (body) ops.push({ op: 'add', path: '/fields/System.Description', value: html(body) });
    if (parent) ops.push({ op: 'add', path: '/relations/-', value: { rel: 'System.LinkTypes.Hierarchy-Reverse', url: `${org()}/_apis/wit/workItems/${id(parent)}` } });
    const w = call('POST', `workitems/$${encodeURIComponent(TYPE[kind])}`, ops, JSON_PATCH);
    if (!w || w.id === undefined) throw new Error('Azure DevOps create gave no work item id');
    return res(w.id);
  };

  const comment = (key, text) => {
    call('PATCH', `workitems/${id(key)}`, [{ op: 'add', path: '/fields/System.History', value: html(text) }], JSON_PATCH);
    return NONE;
  };
  // new, active, resolved, closed (and open, doing, done) map to the configured state names;
  // any other name is sent as it is. A state the process refuses warns and leaves the item.
  const transition = (key, state) => {
    const s = String(state).toLowerCase();
    const k = Object.hasOwn(ALIAS, s) ? ALIAS[s] : s;
    const name = Object.hasOwn(STATE, k) ? STATE[k] : String(state);
    try {
      call('PATCH', `workitems/${id(key)}`, [{ op: 'add', path: '/fields/System.State', value: name }], JSON_PATCH);
    } catch (e) {
      if (e.status !== 400) throw e;
      warn(`work item ${key} cannot move to "${name}" (${e.message}); left as it is`);
    }
    return NONE;
  };

  return {
    name: 'azure',
    createEpic: ({ title, body }) => create('epic', title, body),
    // Found or created with its parent relation in one call, so there is no separate link step.
    createItem: ({ kind, title, body, parent, story }) => {
      const k = kind === 'requirement' ? 'requirement' : 'task';
      const up = (k === 'task' && story) || parent;
      const found = up ? find({ title, parent: up, kind: k }) : NONE;
      return found.key ? found : create(k, title, body, up);
    },
    link: () => NONE, // done in createItem
    transition,
    comment,
    find,
    // Gate news on the Epic; tasks approved moves the Epic and its Tasks to active; a merged task
    // is closed; the release closes the Epic. Any other event warns.
    onEvent: (name, d) => {
      const keys = d.keys || {};
      const epic = keys.epic && keys.epic.key;
      if (name === 'task-done') {
        const t = keys[`task:${d.task}`];
        if (!t) return NONE;
        comment(t.key, `Task ${d.task} is merged into the feature branch.`);
        return transition(t.key, 'closed');
      }
      const text = {
        request: `The ${d.gate} gate is awaiting approval.`,
        approve: `The ${d.gate} gate is approved.`,
        reject: `The ${d.gate} gate is rejected${d.reason ? `: ${d.reason}` : '.'}`,
        reopen: `The ${d.gate} gate is reopened.`,
        release: 'Released.',
        pr: d.url ? `Pull request: ${d.url}` : '',
      }[name];
      if (text === undefined) { warn(`event ${name} has no meaning for Azure DevOps; ignored`); return NONE; }
      if (!epic || !text) return NONE;
      comment(epic, text);
      if (name === 'approve' && d.gate === 'tasks') {
        for (const [ref, v] of Object.entries(keys)) if (ref === 'epic' || ref.startsWith('task:')) transition(v.key, 'active');
      }
      if (name === 'release') transition(epic, 'closed');
      return NONE;
    },
  };
}

module.exports = { azure, orgBase, checkProject };
