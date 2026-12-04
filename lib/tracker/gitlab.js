'use strict';
// The `gitlab` tracker adapter, through the GitLab REST API v4. The transport is `glab api` when
// glab is installed and logged in (glab auth login), otherwise a direct request with GITLAB_TOKEN
// and GITLAB_HOST (default gitlab.com) from the environment. Nothing is stored.
// A feature is an issue labelled playbook::feature; each requirement and task is an issue labelled
// playbook::requirement or playbook::task whose description says `Part of #<feature>`, linked to
// the feature through an issue link (or, if the link is refused, a task-list line in the feature).
const { spawnSync } = require('node:child_process');

const NONE = { key: null, url: null };
const LABEL = { epic: 'playbook::feature', requirement: 'playbook::requirement', task: 'playbook::task' };

// Reads {method,url,headers,body} on stdin and writes {status,text} or {error} on stdout.
// Redirects are never followed: fetch would carry the PRIVATE-TOKEN header to any target.
// A copy of jira.js's transport rather than a reuse, because that one follows redirects.
const FETCH = `let s='';process.stdin.on('data',(d)=>{s+=d;}).on('end',async()=>{const q=JSON.parse(s);
try{const r=await fetch(q.url,{method:q.method,headers:q.headers,body:q.body,redirect:'manual'});
process.stdout.write(JSON.stringify({status:r.status,text:await r.text()}));}
catch(e){process.stdout.write(JSON.stringify({error:String((e&&e.cause&&e.cause.message)||(e&&e.message)||e)}));}});`;

function fetchExec(req, timeoutMs = 60000) {
  const r = spawnSync(process.execPath, ['-e', FETCH], { input: JSON.stringify(req), encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  if (r.error && r.error.code === 'ETIMEDOUT') throw new Error(`no answer in ${timeoutMs / 1000} s`);
  if (r.error) throw r.error;
  let out;
  try { out = JSON.parse(r.stdout); } catch { throw new Error(`no response (exit ${r.status})`); }
  if (out.error) throw new Error(out.error);
  return out;
}

// Runs glab and returns stdout; throws with glab's first line. ENOENT keeps its code (no glab).
function glabExec(args, input) {
  const r = spawnSync('glab', args, { encoding: 'utf8', input, timeout: 60000, windowsHide: true });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`glab ${args.slice(0, 2).join(' ')}: ${(r.stderr || r.stdout || '').trim().split(/\r?\n/)[0] || `exit ${r.status}`}`);
  return r.stdout;
}

// A project path (group/sub/name) or a numeric id. No `..` and no leading `-`, so it can never
// walk the API path or be read as a glab option.
function checkProject(p) {
  const s = String(p || '');
  if (!s) throw new Error('tracker.project is not set; run config set tracker.project <group/project or id>');
  if (s.includes('..') || s.startsWith('-') || !/^[A-Za-z0-9_.][A-Za-z0-9_./-]*$/.test(s)) {
    throw new Error(`tracker.project ${JSON.stringify(s)} is not a GitLab project path or id`);
  }
  return s;
}

const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((s) => s.trim()).filter(Boolean);

// opts: tracker.* config (project, labels, doing). env: { stderr, exec, glab, vars } where exec
// (REST), glab (the glab CLI) and vars (the environment) are test seams.
function gitlab(opts = {}, env = {}) {
  const exec = env.exec || ((req) => fetchExec(req, env.timeoutMs));
  const glab = env.glab || glabExec;
  const vars = env.vars || process.env;
  const warn = (s) => (env.stderr || process.stderr).write(`playbook: gitlab: ${s}\n`);
  const doing = opts.doing || 'doing';

  // glab when it is on PATH and logged in, decided once per adapter.
  let viaGlab;
  const useGlab = () => {
    if (viaGlab === undefined) {
      try { glab(['auth', 'status']); viaGlab = true; } catch { viaGlab = false; }
    }
    return viaGlab;
  };

  const rest = () => {
    const token = vars.GITLAB_TOKEN;
    if (!token) throw new Error('GitLab needs glab logged in (glab auth login) or GITLAB_TOKEN in the environment');
    const host = String(vars.GITLAB_HOST || 'gitlab.com').replace(/\/+$/, '');
    let u;
    try { u = new URL(/^[a-z]+:\/\//i.test(host) ? host : `https://${host}`); } catch { throw new Error('GITLAB_HOST is not a host name or URL'); }
    // The token must never travel in cleartext; plain http only to this machine.
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) {
      throw new Error('GITLAB_HOST must use https (http only for localhost or 127.0.0.1)');
    }
    return { base: `${u.origin}${u.pathname.replace(/\/+$/, '')}/api/v4/`, token };
  };

  // One API call; p is relative to /api/v4/. Returns the parsed JSON body.
  const call = (method, p, body) => {
    const where = `GitLab ${method} ${p.split('?')[0]}`;
    if (useGlab()) {
      const args = ['api', '--method', method, p];
      if (body !== undefined) args.push('--header', 'Content-Type: application/json', '--input', '-');
      const out = glab(args, body === undefined ? undefined : JSON.stringify(body));
      return out && out.trim() ? JSON.parse(out) : {};
    }
    const c = rest();
    const redact = (m) => m.split(c.token).join('***');
    let r;
    try {
      r = exec({ method, url: c.base + p, headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'PRIVATE-TOKEN': c.token }, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) { throw new Error(redact(`${where}: ${e.message}`)); }
    if (r.status >= 300 && r.status < 400) throw new Error(`${where}: HTTP ${r.status} redirect refused, so the token is not sent on; set GITLAB_HOST to the final address`);
    if (r.status < 200 || r.status >= 300) {
      let why = '';
      try { const j = JSON.parse(r.text); why = typeof j.message === 'string' ? j.message : JSON.stringify(j.message || j.error || ''); } catch { /* not JSON */ }
      throw new Error(redact(`${where}: HTTP ${r.status}${why ? ` ${why.slice(0, 300)}` : ''}`));
    }
    return r.text ? JSON.parse(r.text) : {};
  };
  const proj = () => `projects/${encodeURIComponent(checkProject(opts.project))}`;
  const issue = (iid) => `${proj()}/issues/${encodeURIComponent(String(iid))}`;
  const res = (i) => ({ key: String(i.iid), url: i.web_url || null });

  // GitLab refuses titles over 255 characters; the full text is in the description.
  const shorten = (title) => (title.length > 255 ? `${title.slice(0, 254)}…` : title);
  // An item with exactly this title, kind label and parent, or null. Search narrows, the exact
  // compare decides. Feature issues are not looked up: a title alone cannot tell this feature from
  // another or an old one (as in the github adapter).
  // shortcut: one page of 100 hits; follow the Link header if a project ever has more same-titled items.
  const find = ({ title, parent, kind = 'task' } = {}) => {
    const t = shorten(title);
    const q = `labels=${encodeURIComponent(LABEL[kind] || LABEL.task)}&search=${encodeURIComponent(t)}&in=title&state=all&per_page=100`;
    const hit = (call('GET', `${proj()}/issues?${q}`) || []).find((i) => i.title === t && (!parent || new RegExp(`(^|\\n)Part of #${parent}\\s*$`).test(i.description || '')));
    return hit ? res(hit) : NONE;
  };

  const create = (kind, title, body) => {
    const labels = [LABEL[kind], ...list(opts.labels)].join(',');
    const i = call('POST', `${proj()}/issues`, { title: shorten(title), description: body || '', labels });
    if (!i || i.iid === undefined) throw new Error('GitLab create gave no issue iid');
    return res(i);
  };

  // An issue link from the child to the feature. If GitLab refuses it, the feature's description
  // gets a task-list line instead. Both are checked first, so a retry never adds a second one.
  let projectId;
  const linkTo = (child, parent) => {
    try {
      if (projectId === undefined) projectId = call('GET', proj()).id;
      call('POST', `${issue(child)}/links`, { target_project_id: projectId, target_issue_iid: Number(parent) });
      return;
    } catch (e) {
      const links = (() => { try { return call('GET', `${issue(child)}/links`) || []; } catch { return []; } })();
      if (links.some((l) => String(l.iid) === String(parent))) return;
      warn(`issue link #${child} to #${parent} failed (${e.message}); listed in #${parent}'s description instead`);
    }
    const desc = call('GET', issue(parent)).description || '';
    const line = `- [ ] #${child}`;
    if (desc.split(/\r?\n/).some((l) => new RegExp(`^- \\[[ xX]\\] #${child}\\s*$`).test(l))) return;
    call('PUT', issue(parent), { description: `${desc.replace(/\s+$/, '')}\n${line}`.trim() });
  };

  const comment = (key, text) => { call('POST', `${issue(key)}/notes`, { body: text }); return NONE; };
  const transition = (key, state) => {
    if (/^(closed?|done)$/i.test(state)) call('PUT', issue(key), { state_event: 'close' });
    else if (/^(open|reopen(ed)?)$/i.test(state)) call('PUT', issue(key), { state_event: 'reopen' });
    else if (String(state).toLowerCase() === String(doing).toLowerCase()) call('PUT', issue(key), { add_labels: doing });
    else throw new Error(`unknown issue state ${state} (closed, open or ${doing})`);
    return NONE;
  };

  return {
    name: 'gitlab',
    createEpic: ({ title, body }) => create('epic', title, body),
    // Found or created, then linked, in one call: if the link fails the key is not recorded, and
    // the next sync finds the issue and links it again.
    createItem: ({ kind, title, body, parent }) => {
      const k = kind === 'requirement' ? 'requirement' : 'task';
      const found = parent ? find({ title, parent, kind: k }) : NONE;
      const r = found.key ? found : create(k, title, `${body || ''}${parent ? `\n\nPart of #${parent}` : ''}`.trim());
      if (parent) linkTo(r.key, parent);
      return r;
    },
    link: () => NONE, // done in createItem
    transition,
    comment,
    find,
    // Gate news on the feature issue; tasks approved labels the feature and its tasks `doing`;
    // a merged task is closed; the release closes the feature. Any other event warns.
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
      if (text === undefined) { warn(`event ${name} has no meaning for GitLab; ignored`); return NONE; }
      if (!epic || !text) return NONE;
      comment(epic, text);
      if (name === 'approve' && d.gate === 'tasks') {
        for (const [ref, v] of Object.entries(keys)) if (ref === 'epic' || ref.startsWith('task:')) transition(v.key, doing);
      }
      if (name === 'release') transition(epic, 'closed');
      return NONE;
    },
  };
}

module.exports = { gitlab, checkProject, fetchExec };
