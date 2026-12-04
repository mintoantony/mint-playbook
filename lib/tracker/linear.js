'use strict';
// The `linear` tracker adapter, through the Linear GraphQL API (https://api.linear.app/graphql).
// Auth is LINEAR_API_KEY from the environment: a personal API key is sent as the Authorization
// header as it is; an OAuth access token (lin_oauth_) as a Bearer token. Nothing is stored.
// A feature is a parent issue labelled playbook-feature (not a Linear Project: projects have no
// labels or workflow states and take comments as project updates, so every event would need a
// second code path); each requirement and task is a sub-issue of it (parentId), labelled
// playbook-requirement or playbook-task. Keys are issue identifiers (ENG-123), so `pr title` and
// `pr body` carry them and Linear's GitHub integration links the PR; the UUIDs behind them are
// looked up once and cached. Every value travels as a GraphQL variable, never in the query text.
const { fetchExec } = require('./gitlab');

const NONE = { key: null, url: null };
// Pinned: the key never goes anywhere else, and there is no override.
const ENDPOINT = 'https://api.linear.app/graphql';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const Q = {
  team: 'query Team($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id key } } }',
  states: 'query States($team: ID!) { workflowStates(first: 250, filter: { team: { id: { eq: $team } } }) { nodes { id name } } }',
  labels: 'query Labels($name: String!) { issueLabels(first: 50, filter: { name: { eq: $name } }) { nodes { id name team { id } } } }',
  labelCreate: 'mutation LabelCreate($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id } } }',
  issue: 'query Issue($id: String!) { issue(id: $id) { id identifier url } }',
  find: 'query Find($filter: IssueFilter!) { issues(first: 50, includeArchived: true, filter: $filter) { nodes { id identifier url title } } }',
  create: 'mutation IssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }',
  update: 'mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
  comment: 'mutation CommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success } }',
};

// A Linear team key: uppercase letters and digits (ENG, OPS2).
function checkTeam(t) {
  const s = String(t || '');
  if (!s) throw new Error('tracker.team is not set; run config set tracker.team <team key, for example ENG>');
  if (!/^[A-Z0-9]{1,20}$/.test(s)) throw new Error(`tracker.team ${JSON.stringify(s)} is not a Linear team key (uppercase letters and digits)`);
  return s;
}

// An issue identifier (ENG-123) or UUID; anything else is refused before it is sent.
const checkKey = (key) => {
  const s = String(key);
  if (!/^[A-Z0-9]{1,20}-\d+$/.test(s) && !UUID.test(s)) throw new Error(`${JSON.stringify(s)} is not a Linear issue identifier`);
  return s;
};

// opts: tracker.* config (team, featureLabel, requirementLabel, taskLabel, doing, done).
// env: { stderr, exec, vars, timeoutMs } where exec (the request) and vars (the environment) are test seams.
function linear(opts = {}, env = {}) {
  const exec = env.exec || ((req) => fetchExec(req, env.timeoutMs));
  const vars = env.vars || process.env;
  const warn = (s) => (env.stderr || process.stderr).write(`playbook: linear: ${s}\n`);
  const LABEL = { epic: opts.featureLabel || 'playbook-feature', requirement: opts.requirementLabel || 'playbook-requirement', task: opts.taskLabel || 'playbook-task' };
  const STATE = { doing: opts.doing || 'In Progress', done: opts.done || 'Done' };
  const ALIAS = { active: 'doing', 'in progress': 'doing', closed: 'done', close: 'done' };

  // One GraphQL request. Returns `data`; HTTP errors and GraphQL `errors` (even in a 200) throw.
  const gql = (query, variables) => {
    const key = vars.LINEAR_API_KEY;
    if (!key) throw new Error('Linear needs an API key in LINEAR_API_KEY (Settings > Account > Security & access > Personal API keys)');
    const redact = (m) => m.split(key).join('***');
    const where = `Linear ${/^(?:query|mutation) (\w+)/.exec(query)[1]}`;
    const auth = key.startsWith('lin_oauth_') ? `Bearer ${key}` : key;
    let r;
    try {
      r = exec({ method: 'POST', url: ENDPOINT, headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ query, variables }) });
    } catch (e) { throw new Error(redact(`${where}: ${e.message}`)); }
    if (r.status >= 300 && r.status < 400) throw new Error(`${where}: HTTP ${r.status} redirect refused, so the key is not sent on`);
    let j = null;
    try { j = r.text ? JSON.parse(r.text) : null; } catch { /* not JSON */ }
    if (j && Array.isArray(j.errors) && j.errors.length) {
      throw new Error(redact(`${where}: ${j.errors.map((e) => String((e && e.message) || 'error')).join('; ').slice(0, 300)}`));
    }
    if (r.status < 200 || r.status >= 300) throw new Error(redact(`${where}: HTTP ${r.status}`));
    if (!j || !j.data) throw new Error(`${where}: HTTP ${r.status} but the answer has no data`);
    return j.data;
  };

  // Looked up once per adapter: the team, its workflow states, the kind labels, issue UUIDs.
  let teamId;
  const team = () => {
    if (teamId) return teamId;
    const key = checkTeam(opts.team);
    const t = (gql(Q.team, { key }).teams.nodes || []).find((n) => n.key === key);
    if (!t) throw new Error(`no Linear team with key ${key}`);
    teamId = t.id;
    return teamId;
  };
  let states;
  const stateId = (name) => {
    if (!states) states = gql(Q.states, { team: team() }).workflowStates.nodes || [];
    const s = states.find((n) => n.name.toLowerCase() === name.toLowerCase());
    return s ? s.id : null;
  };
  const labelIds = {};
  const label = (kind) => {
    if (labelIds[kind]) return labelIds[kind];
    const name = LABEL[kind];
    const tid = team();
    // A workspace label or one of this team's; created in the team when there is none.
    const hit = (gql(Q.labels, { name }).issueLabels.nodes || []).find((n) => n.name === name && (!n.team || n.team.id === tid));
    const id = hit ? hit.id : gql(Q.labelCreate, { input: { name, teamId: tid } }).issueLabelCreate.issueLabel.id;
    labelIds[kind] = id;
    return id;
  };
  const uuids = {};
  const uuid = (key) => {
    const k = checkKey(key);
    if (UUID.test(k)) return k;
    if (!uuids[k]) {
      const i = gql(Q.issue, { id: k }).issue;
      if (!i) throw new Error(`no Linear issue ${k}`);
      uuids[k] = i.id;
    }
    return uuids[k];
  };
  const res = (i) => { uuids[i.identifier] = i.id; return { key: i.identifier, url: i.url || null }; };

  const shorten = (title) => (title.length > 255 ? `${title.slice(0, 254)}…` : title);

  // An item with exactly this title, kind label and parent, or null. The filter narrows, the
  // exact compare decides. Features are not looked up: a title alone cannot tell this feature
  // from another or an old one (as in the gitlab and azure adapters).
  // shortcut: the first 50 hits only; page through them if a team ever has more same-titled items.
  const find = ({ title, parent, kind = 'task' } = {}) => {
    if (!parent) return NONE;
    const t = shorten(String(title || ''));
    const filter = { team: { id: { eq: team() } }, title: { eq: t }, labels: { some: { id: { eq: label(kind) } } }, parent: { id: { eq: uuid(parent) } } };
    const hit = (gql(Q.find, { filter }).issues.nodes || []).find((i) => i.title === t);
    return hit ? res(hit) : NONE;
  };

  const create = (kind, title, body, parent) => {
    const input = { teamId: team(), title: shorten(title), labelIds: [label(kind)] };
    if (body) input.description = body;
    if (parent) input.parentId = uuid(parent);
    const r = gql(Q.create, { input }).issueCreate;
    if (!r || !r.success || !r.issue) throw new Error('Linear create gave no issue');
    return res(r.issue);
  };

  const comment = (key, text) => { gql(Q.comment, { input: { issueId: uuid(key), body: text } }); return NONE; };
  // doing and done (and their aliases) map to the configured state names; any other name is
  // looked up as it is. A name the team's workflow lacks warns and leaves the issue.
  const transition = (key, state) => {
    const s = String(state).toLowerCase();
    const k = Object.hasOwn(ALIAS, s) ? ALIAS[s] : s;
    const name = Object.hasOwn(STATE, k) ? STATE[k] : String(state);
    const id = stateId(name);
    if (!id) { warn(`team ${opts.team} has no workflow state "${name}"; ${key} left as it is`); return NONE; }
    gql(Q.update, { id: uuid(key), input: { stateId: id } });
    return NONE;
  };

  return {
    name: 'linear',
    createEpic: ({ title, body }) => create('epic', title, body),
    // Found or created with its parent in one call, so there is no separate link step.
    createItem: ({ kind, title, body, parent }) => {
      const k = kind === 'requirement' ? 'requirement' : 'task';
      const found = parent ? find({ title, parent, kind: k }) : NONE;
      return found.key ? found : create(k, title, body, parent);
    },
    link: () => NONE, // done in createItem
    transition,
    comment,
    find,
    // Gate news on the feature issue; tasks approved moves the feature and its tasks to doing;
    // a merged task is done; the release finishes the feature. Any other event warns.
    onEvent: (name, d) => {
      const keys = d.keys || {};
      const epic = keys.epic && keys.epic.key;
      if (name === 'task-done') {
        const t = keys[`task:${d.task}`];
        if (!t) return NONE;
        comment(t.key, `Task ${d.task} is merged into the feature branch.`);
        return transition(t.key, 'done');
      }
      const text = {
        request: `The ${d.gate} gate is awaiting approval.`,
        approve: `The ${d.gate} gate is approved.`,
        reject: `The ${d.gate} gate is rejected${d.reason ? `: ${d.reason}` : '.'}`,
        reopen: `The ${d.gate} gate is reopened.`,
        release: 'Released.',
        pr: d.url ? `Pull request: ${d.url}` : '',
      }[name];
      if (text === undefined) { warn(`event ${name} has no meaning for Linear; ignored`); return NONE; }
      if (!epic || !text) return NONE;
      comment(epic, text);
      if (name === 'approve' && d.gate === 'tasks') {
        for (const [ref, v] of Object.entries(keys)) if (ref === 'epic' || ref.startsWith('task:')) transition(v.key, 'doing');
      }
      if (name === 'release') transition(epic, 'done');
      return NONE;
    },
  };
}

module.exports = { linear, checkTeam, ENDPOINT, Q };
