'use strict';

const DENY_REASON = 'Gates are approved only by the human typing /mint-playbook:approve';
// A `node` invocation (same shell command: no ; & | or newline in between) of a path
// ending in `playbook` or `playbook.js`, whose first argument is the subcommand.
const APPROVAL_RE = /node(\.exe)?\s[^;&|\n\r]*?playbook(\.js)?\s+(approve|reject|reopen|record-verdict|resume)\b/i;

// The headless limits: the cost caps, and `protected` (it sets what the sandbox must deny).
const LIMIT_RE = /node(\.exe)?\s[^;&|\n\r]*?playbook(\.js)?\s+config\s+set\s+(maxRunUsd|maxStageUsd|protected)\b/i;
const LIMIT_REASON = 'Cost caps and protected paths are set only by a person, outside Claude';

// Filing work for the autonomous runner (L3-13): queue add, and deps with --queue; and claiming
// a tracker issue with queue start (#5), which only a person runs.
const QUEUE_RE = /node(\.exe)?\s[^;&|\n\r]*?playbook(\.js)?\s+(queue\s+(add|start)\b|deps\b[^;&|\n\r]*--queue\b)/i;
const QUEUE_REASON = 'Work is queued only by a person or CI, and a tracker issue is claimed only by a person: show the user the command to run with ! instead';

// Returns a denial reason when the shell command would approve/reject/reopen a
// gate through the CLI, otherwise null. Quotes and backslashes are stripped first so
// that `ap""prove` and `"playbook.js" approve` cannot slip through. Mentions of the
// words in a commit message or a grep pattern are not invocations and pass.
function decideApprovalCommand(command) {
  if (typeof command !== 'string') return null;
  const flat = command.replace(/["'\\]/g, '');
  if (/node(\.exe)?\s[^;&|\n\r]*?playbook(\.js)?\s+handoff\s+run\b/i.test(flat)) return 'Only a person can launch a cross-client handoff';
  if (LIMIT_RE.test(flat)) return LIMIT_REASON;
  if (QUEUE_RE.test(flat)) return QUEUE_REASON;
  return APPROVAL_RE.test(flat) ? DENY_REASON : null;
}


const glob = require('./glob');
const state = require('./state');

const nocase = () => glob.caseInsensitiveFs();
const posix = require('node:path').posix;
// Forward slashes, collapsed dot segments; on win32 also strip NTFS aliases
// (trailing dots/spaces per segment, ":stream" suffixes) so they cannot dodge matching.
const fwd = (p) => {
  if (typeof p !== 'string') return p;
  let s = p.replace(/\\/g, '/');
  if (process.platform === 'win32') {
    s = s.split('/').map((seg) => (seg === '.' || seg === '..' ? seg : seg.replace(/:.*$/, '').replace(/[. ]+$/, ''))).join('/');
  }
  return s === '' ? '' : posix.normalize(s);
};
const lc = (p) => (nocase() ? p.toLowerCase() : p);
const under = (p, dir) => lc(p) === lc(dir) || lc(p).startsWith(lc(dir) + '/');
const globs = (list) => (Array.isArray(list) ? list : []);
const strs = (...xs) => xs.map(fwd).filter((x) => typeof x === 'string');

function gateText(st, slug) {
  const step = state.currentStep(st, slug);
  const g = step.gate;
  if (!g) return 'done';
  return `${g} ${st.features[slug].gates[g].status.replace(/-/g, ' ')}`;
}

function underPlaybook(relMain, relWt) {
  return strs(relMain, relWt).some((p) => under(p, '.playbook'));
}

const APPROVED_CHANGES = 'release/approved-changes.json';
const POLICY_FILE = 'playbook-policy.yaml';
const QUEUE_FILE = 'docs/playbook/queue.md';

// Always-deny set: playbook state, the release manager's approved changes, protected
// globs, hash-locked approved docs.
function decideAlwaysDeny({ relMain, relWt, state: st, slug, config }) {
  const both = strs(relMain, relWt);
  if (both.length === 0) return null; // outside the repo
  const rp = typeof fwd(relWt) === 'string' ? fwd(relWt) : fwd(relMain);
  if (underPlaybook(relMain, relWt)) return `${rp} is playbook state; it is changed only through playbook.js`;
  if (both.some((p) => glob.match('docs/playbook/*/evidence.jsonl', lc(p)))) {
    return `${rp} is the exported evidence ledger; only playbook.js writes it`;
  }
  if (both.some((p) => lc(p) === QUEUE_FILE)) return `${QUEUE_FILE} is the runners' work queue; a person edits it, outside Claude`;
  const prot = globs(config && config.protected);
  if (both.some((p) => lc(p) === lc(APPROVED_CHANGES))) {
    return `${APPROVED_CHANGES} is edited only by the release manager, outside Claude`;
  }
  // Any letter case, on every platform: macOS file systems are case-insensitive by default.
  if (both.some((p) => p.toLowerCase() === POLICY_FILE)) {
    return `${POLICY_FILE} grants autonomy; a person edits it, outside Claude`;
  }
  if (prot.length && both.some((p) => glob.matchAny(prot, p, { nocase: nocase() }))) {
    return `${rp} is a protected path`;
  }
  // An unknown or null activeFeature means no gate rules apply.
  const f = st && st.features && st.features[slug];
  if (f) {
    for (const gate of state.gatesOf(f)) {
      if (f.gates[gate].status !== 'approved') continue;
      const doc = `docs/playbook/${slug}/${state.gateDoc(gate)}`;
      if (both.some((p) => lc(p) === lc(doc))) {
        return `${state.gateDoc(gate)} is approved and locked; ask the user to run /mint-playbook:reopen ${gate}`;
      }
    }
  }
  return null;
}

// H2 (includes the always-deny set). Pure. relMain/relWt are repo-relative (or null when outside).
function decideWrite(args) {
  const { relMain, relWt, inMainSession, state: st, slug, activeTask } = args;
  const a = fwd(relMain);
  const b = fwd(relWt);
  if (typeof a !== 'string' && typeof b !== 'string') return null; // outside the repo
  const denied = decideAlwaysDeny(args);
  if (denied) return denied;
  // A builder may only touch its own worktree, never the main checkout.
  if (!inMainSession && typeof b !== 'string') return `${a} is outside this task's worktree`;
  // An unknown or null activeFeature means no gate rules apply.
  // No active feature, or a finished one (post-done policy): no gate or ownership rules.
  const f = st && st.features && st.features[slug];
  if (!f || !state.inFlight(f)) return null;
  const rp = typeof b === 'string' ? b : a;
  const isDoc = under(rp, 'docs/playbook');
  if (f.gates.tasks.status !== 'approved') {
    return isDoc ? null : `Code changes wait for the tasks gate (current: ${gateText(st, slug)})`;
  }
  if (inMainSession) return isDoc ? null : 'The orchestrator does not implement; dispatch a builder';
  if (!activeTask) return 'Run playbook.js task start <id> in this worktree before editing';
  const owns = globs(activeTask.owns);
  const ok = glob.matchAny(owns.concat(globs(activeTask.shared)), rp, { nocase: nocase() });
  return ok ? null : `${rp} is outside task ${activeTask.id}; it owns only ${owns.join(', ') || '(nothing)'}`;
}

// H3. Pure. Bugfix: locked tests stay as they are. tdd strict: until a red run is recorded, only
// the named tests may be written among the task's own files.
function decideTestEdit({ relWt, activeTask }) {
  if (!activeTask || typeof relWt !== 'string') return null;
  const p = fwd(relWt);
  const same = (t) => lc(fwd(t)) === lc(p);
  if (activeTask.kind === 'bugfix' && globs(activeTask.lockedTests).some(same)) {
    return `fix the code, not the test (${p} is locked for this bug fix)`;
  }
  const tests = globs(activeTask.tests);
  if (activeTask.tdd !== 'strict' || !tests.length || tests.some(same)) return null;
  if ((activeTask.proofs || []).some((r) => r.red)) return null;
  const mine = glob.matchAny(globs(activeTask.owns).concat(globs(activeTask.shared)), p, { nocase: nocase() });
  return mine ? `write the tests first (tdd strict): ${p} waits until playbook.js proof --red records a red run of ${tests.join(', ')}` : null;
}

const SECRET_RES = [
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /gh[pousr]_[A-Za-z0-9]{36}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /sk-[A-Za-z0-9]{32,}/,
  /sk-ant-[A-Za-z0-9_-]{20,}/,
  // Atlassian API tokens (ATATT, Cloud user tokens; ATCTT, admin keys) and Bitbucket app passwords.
  /\bAT[AC]TT[A-Za-z0-9_=-]{20,}/,
  /\bATBB[A-Za-z0-9]{24,}/,
  // A Data Center PAT has no prefix; catch it where it is assigned.
  /JIRA_(API_TOKEN|PAT)['"]?\s*[=:]\s*['"]?[A-Za-z0-9+/_=-]{20,}/i,
  // GitLab tokens by their documented prefixes (docs.gitlab.com/security/tokens), and the legacy
  // runner registration token prefix GR1348941.
  /\b(glpat|gloas|gldt|glrtr?|glcbt|gljsrt|glptt|glft|glimt|glagent|glwt|glsoat|glffct)-[A-Za-z0-9_.-]{20,}/,
  /\bGR1348941[A-Za-z0-9_-]{20,}/,
  // Azure DevOps PATs: 84 characters with the AZDO signature at positions 76-80 (learn.microsoft.com,
  // "Use personal access tokens", PAT format). The older 52-character ones have no signature, so
  // they are caught where they are assigned.
  /\b(?=[A-Za-z0-9]{84}\b)[A-Za-z0-9]{75,76}AZDO/,
  /AZURE_DEVOPS_(EXT_)?PAT['"]?\s*[=:]\s*['"]?[A-Za-z0-9+/_=-]{20,}/i,
  // Linear personal API keys (lin_api_) and OAuth tokens (lin_oauth_), and LINEAR_API_KEY assignments.
  /\blin_(api|oauth)_[A-Za-z0-9]{32,}/,
  /LINEAR_API_KEY['"]?\s*[=:]\s*['"]?[A-Za-z0-9_]{20,}/i,
];
const ENV_OK = ['.env.example', '.env.sample', '.env.template'];

// H4. Pure.
function decideSecrets({ toolName, relMain, content }) {
  if (toolName === 'Read') {
    const p = fwd(relMain);
    if (typeof p !== 'string') return null;
    const base = lc(p.split('/').pop());
    if (base.startsWith('.env') && !ENV_OK.includes(base)) return `reading ${base} is blocked; it may hold secrets`;
    if (glob.match('**/secrets/**', lc(p))) return `reading ${p} is blocked; secrets/ may hold credentials`;
    return null;
  }
  if (typeof content !== 'string') return null;
  return SECRET_RES.some((re) => re.test(content)) ? 'content looks like a secret (key or token); use an environment variable instead' : null;
}

const ENV_RE = /deploy[-_]?(dev|test|staging|prod)/i;
const trim = (v) => (v == null ? '' : String(v).trim());

function decideRelease({ toolName, toolInput, state: st, slug, approvedChanges, checkTicket, checkThreats }) {
  const ti = toolInput || {};
  const version = trim(ti.version);
  const m = ENV_RE.exec(String(toolName || ''));
  if (!m) return { decision: 'ask', reason: `Release target not recognised (${toolName}): confirm` };
  const env = m[1].toLowerCase();
  if (env === 'dev') return { decision: 'allow', reason: 'Dev release allowed' };
  if (env === 'test' || env === 'staging') {
    if (!version || !checkThreats?.(env, version)) {
      return { decision: 'deny', reason: 'Run threat-check ' + env + ' --version <version> for this candidate first' };
    }
    return { decision: 'ask', reason: (env === 'test' ? 'Test' : 'Staging') + ' release of ' + version + ': confirm' };
  }
  const gates = (st && st.features && st.features[slug] && st.features[slug].gates) || {};
  const rv = (gates.review && gates.review.status) || 'missing';
  const rl = (gates.release && gates.release.status) || 'missing';
  if (rv !== 'approved' || rl !== 'approved') {
    return { decision: 'deny', reason: `Production release needs the review and release gates approved first (current: review ${rv}, release ${rl}).` };
  }
  // Production needs a person's approval of release, not a policy's.
  const fa = (st.features[slug].approvals || []).filter((a) => a && a.gate === 'release');
  const last = fa[fa.length - 1];
  if (!last || last.by !== 'human') {
    return { decision: 'deny', reason: `Production release needs the release gate approved by a person (it was approved by ${(last && last.by) || 'nobody'}).` };
  }
  const ticket = trim(ti.ticket);
  const list = Array.isArray(approvedChanges) ? approvedChanges : [];
  const ok = ticket !== '' && list.some((c) => c && trim(c.ticket) === ticket && trim(c.version) === version);
  if (!ok) return { decision: 'deny', reason: `Production needs an approved change ticket for ${version} in release/approved-changes.json (release manager).` };
  const why = checkTicket ? checkTicket(ticket) : null;
  if (why) return { decision: 'deny', reason: why };
  return { decision: 'allow', reason: `Production release of ${version} matches approved change ${ticket}` };
}

module.exports = { decideRelease, decideApprovalCommand, DENY_REASON, decideAlwaysDeny, underPlaybook, decideWrite, decideTestEdit, decideSecrets };
