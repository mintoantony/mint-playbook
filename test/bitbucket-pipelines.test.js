'use strict';
// The Bitbucket Pipelines template (#77, part of #6): shape, wiring and the security properties.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const risk = require('../lib/risk');

const ROOT = path.join(__dirname, '..');
const T = (p) => path.join(ROOT, 'skills', p);
const FILE = 'claude-md/templates/bitbucket/bitbucket-pipelines.yml';
const text = fs.readFileSync(T(FILE), 'utf8').replace(/\r\n/g, '\n');
const NAMES = ['tests', 'policy-check', 'claude-review', 'claude-review-post', 'evals'];

// Top-level blocks: { key: text }. The same minimal YAML check as the GitLab test: no tabs,
// top-level keys at column 0, nested lines indented by an even number of spaces.
function blocks(t) {
  assert.ok(!t.includes('\t'), 'no tabs');
  const out = {};
  let key = null;
  for (const line of t.split('\n')) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const top = line.match(/^([A-Za-z.][\w.-]*):(\s|$)/);
    if (top) { key = top[1]; out[key] = ''; continue; }
    assert.ok(key, `line outside a key: ${line}`);
    assert.equal((line.match(/^ */)[0].length) % 2, 0, `odd indent: ${line}`);
    out[key] += line + '\n';
  }
  return out;
}
const b = blocks(text);
// Step anchor -> its body (the lines up to the next `- step: &`).
const steps = Object.fromEntries(b.definitions.split(/^ {4}- step: &/m).slice(1)
  .map((s) => [s.match(/^[\w-]+/)[0], s]));

test('bitbucket template parses: definitions before pipelines, each step has a name, image, max-time and script', () => {
  assert.deepEqual(Object.keys(b), ['definitions', 'pipelines']);
  assert.match(b.definitions, /^ {2}steps:$/m);
  assert.deepEqual(Object.keys(steps), NAMES);
  for (const [anchor, body] of Object.entries(steps)) {
    assert.match(body, new RegExp(`^ {8}name: ${anchor}$`, 'm'), anchor);
    assert.match(body, /^ {8}image: \S+/m, `${anchor} image`);
    assert.match(body, /^ {8}max-time: \d+$/m, `${anchor} max-time`);
    assert.match(body, /^ {8}script:$/m, `${anchor} script`);
  }
});

test('the pipelines refer to every step, and pull requests use the catch-all pattern', () => {
  assert.match(b.pipelines, /^ {2}pull-requests:\n {4}'\*\*':$/m);
  const used = new Set([...b.pipelines.matchAll(/\*([\w-]+)/g)].map((m) => m[1]));
  for (const n of NAMES) assert.ok(used.has(n), `${n} is not used`);
  assert.match(b.pipelines, /^ {4}evals-nightly:/m);
});

test('no pull request text in a script, only ids', () => {
  const vars = [...text.matchAll(/BITBUCKET_PR_\w+/g)].map((m) => m[0]);
  assert.ok(vars.length);
  for (const v of vars) assert.ok(['BITBUCKET_PR_ID', 'BITBUCKET_PR_DESTINATION_COMMIT', 'BITBUCKET_PR_DESTINATION_BRANCH'].includes(v), v);
  assert.ok(!/BITBUCKET_BRANCH|BITBUCKET_COMMIT_MESSAGE/.test(text.replace(/^#.*$/gm, '')));
});

// The scopes a step's `auth: system: scopes:` list names (a missing block means Bitbucket's broad defaults).
const scopesOf = (body) => {
  const m = body.match(/^ {8}auth:\n {10}system:\n {12}scopes:\n((?: {14}- \S+.*\n)+)/m);
  return m && [...m[1].matchAll(/- (\S+)/g)].map((x) => x[1]);
};

test('claude-review: read-only tools, budget, turn and time caps', () => {
  const r = steps['claude-review'];
  assert.match(r, /--tools "Read,Grep,Glob"/);
  assert.ok(!/Bash|Edit|Write/.test(r.match(/--tools "([^"]*)"/)[1]));
  assert.match(r, /--max-budget-usd "\$\{CLAUDE_REVIEW_MAX_USD:-2\}"/);
  assert.match(r, /--max-turns \d+/);
  assert.match(r, /^ {8}max-time: 30$/m);
  assert.match(r, /^ {10}- review\.md$/m, 'review.md is an artifact');
});

test('every step lists its token scopes; only the post step can write, and only pull requests', () => {
  assert.ok(!/deployment:/.test(text), 'no deployment environment (later deployments halt)');
  assert.ok(!text.includes('BITBUCKET_REVIEW_TOKEN'));
  for (const [anchor, body] of Object.entries(steps)) {
    const scopes = scopesOf(body);
    assert.ok(scopes && scopes.length, `${anchor} has no auth scopes block`);
    for (const s of scopes) assert.match(s, /^(read|write):[a-z]+:bitbucket$/, `${anchor} ${s}`);
    if (anchor === 'claude-review-post') {
      assert.deepEqual(scopes, ['read:pullrequest:bitbucket', 'write:pullrequest:bitbucket']);
    } else {
      assert.ok(scopes.every((s) => s.startsWith('read:')), `${anchor} has a write scope`);
    }
  }
  const p = steps['claude-review-post'];
  assert.match(p, /^ {8}clone:\n {10}enabled: false/m);
  assert.match(p, /process\.env\.BITBUCKET_OAUTH_TOKEN/);
  assert.ok(!/claude /.test(p) && !/claude-code/.test(p), 'no Claude in the post step');
  assert.match(p, /JSON\.stringify\(\{ content: \{ raw: body \} \}\)/, 'the body is JSON-encoded by node');
  assert.match(p, /readFileSync\("review\.md"/);
  assert.ok(!/\$\(cat|"\$\(</.test(p), 'the body never passes through the shell');
});

test('the Claude step fails, without printing them, when review.md holds the API key or the step token', () => {
  const r = steps['claude-review'];
  assert.match(r, /for s in "\$\{ANTHROPIC_API_KEY:-\}" "\$\{BITBUCKET_OAUTH_TOKEN:-\}"; do/);
  // `-n` first: an empty secret would make `grep -qF ""` match every file.
  assert.match(r, /if \[ -n "\$s" \] && grep -qF "\$s" review\.md; then echo "[^"$]*" >&2; exit 1; fi/);
});

test('fork wording quotes Atlassian and names write access as the boundary', () => {
  const h = text.replace(/\n# /g, ' ');
  assert.ok(h.includes('"Pull requests from a forked repository don\'t trigger the pipeline"'));
  assert.ok(h.includes('The real boundary is write access'));
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(readme.includes('### Bitbucket Pipelines'));
  assert.ok(readme.includes("Pull requests from a forked repository don't trigger the pipeline"));
  assert.ok(!readme.includes('BITBUCKET_REVIEW_TOKEN') && !readme.includes('deployment: claude-review'));
  assert.ok(readme.includes('https://api.bitbucket.org/schemas/pipelines-configuration'), 'the schema is cited');
});

test('the installed bitbucket-pipelines.yml is a control path', () => {
  const f = risk.floor(['bitbucket-pipelines.yml']);
  assert.equal(f.controls, true);
  assert.equal(f.tier, 'L2');
});

test('claude-md merges into an existing bitbucket-pipelines.yml without breaking it', () => {
  const s = fs.readFileSync(T('claude-md/SKILL.md'), 'utf8');
  for (const x of [
    'names `bitbucket.org`', 'templates/bitbucket/bitbucket-pipelines.yml',
    'Keep the project\'s root `image:` and do not change it',
    'Never write a second `definitions:` key', 'move it, unchanged, above `pipelines:`',
    'With an existing `pull-requests:` section, append the new `- step:` references to the end of every pattern\'s list',
    'Never write a second `pull-requests:` or `pipelines:` key',
    'skip that template step and its references, and tell the user',
    '`auth: system: scopes:`',
  ]) assert.ok(s.includes(x), x);
  assert.ok(!s.includes('BITBUCKET_REVIEW_TOKEN') && !s.includes('Deployments'));
  assert.ok(fs.readFileSync(T('evals/SKILL.md'), 'utf8').includes('templates/bitbucket/bitbucket-pipelines.yml'));
});
