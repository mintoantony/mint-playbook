'use strict';
// The GitLab CI templates (#72): shape, the include wiring, and the security properties.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const risk = require('../lib/risk');

const ROOT = path.join(__dirname, '..');
const T = (p) => path.join(ROOT, 'skills', p);
// Template -> the path it is installed at.
const FILES = {
  'claude-md/templates/gitlab/.gitlab-ci.yml': '.gitlab-ci.yml',
  'claude-md/templates/gitlab/tests.yml': '.gitlab/ci/tests.yml',
  'pr-review/templates/gitlab/policy-check.yml': '.gitlab/ci/policy-check.yml',
  'pr-review/templates/gitlab/claude-review.yml': '.gitlab/ci/claude-review.yml',
  'evals/templates/gitlab/evals.yml': '.gitlab/ci/evals.yml',
};
const read = (f) => fs.readFileSync(T(f), 'utf8').replace(/\r\n/g, '\n');

// Top-level blocks: { key: text }. Minimal YAML check: no tabs, top-level keys at column 0,
// nested lines indented by an even number of spaces.
function blocks(text) {
  assert.ok(!text.includes('\t'), 'no tabs');
  const out = {};
  let key = null;
  for (const line of text.split('\n')) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const top = line.match(/^([A-Za-z.][\w.-]*):(\s|$)/);
    if (top) { key = top[1]; out[key] = ''; continue; }
    assert.ok(key, `line outside a key: ${line}`);
    assert.equal((line.match(/^ */)[0].length) % 2, 0, `odd indent: ${line}`);
    out[key] += line + '\n';
  }
  return out;
}
const jobsOf = (f) => Object.entries(blocks(read(f))).filter(([k]) => !['workflow', 'stages', 'include', 'variables'].includes(k));

test('gitlab templates parse, and every job has a stage, rules and a script', () => {
  for (const f of Object.keys(FILES)) {
    const b = blocks(read(f));
    assert.ok(Object.keys(b).length, f);
  }
  for (const f of Object.keys(FILES).slice(1)) {
    for (const [name, body] of jobsOf(f)) {
      assert.match(body, /^ {2}stage: (test|review)$/m, `${f} ${name} stage`);
      assert.match(body, /^ {2}rules:$/m, `${f} ${name} rules`);
      assert.match(body, /^ {2}script:$/m, `${f} ${name} script`);
      assert.match(body, /^ {2}timeout: \d+m$/m, `${f} ${name} timeout`);
    }
  }
});

test('the root .gitlab-ci.yml includes every job file at its installed path', () => {
  const root = read('claude-md/templates/gitlab/.gitlab-ci.yml');
  const includes = [...root.matchAll(/- local: (\S+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(includes, Object.values(FILES).filter((p) => p !== '.gitlab-ci.yml').sort());
  assert.match(root, /^ {2}- test$/m);
  assert.match(root, /^ {2}- review$/m);
});

test('no template puts merge request text into a command', () => {
  for (const f of Object.keys(FILES)) {
    const text = read(f);
    for (const v of ['TITLE', 'DESCRIPTION', 'SOURCE_BRANCH_NAME', 'LABELS']) {
      assert.ok(!text.includes('CI_MERGE_REQUEST_' + v), `${f} uses CI_MERGE_REQUEST_${v}`);
    }
    assert.ok(!/\$CI_COMMIT_(MESSAGE|TITLE|DESCRIPTION)/.test(text), `${f} uses the commit message`);
  }
});

test('jobs holding a secret run only for merge requests from this project', () => {
  const same = '$CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID';
  for (const f of ['pr-review/templates/gitlab/claude-review.yml', 'evals/templates/gitlab/evals.yml']) {
    for (const [name, body] of jobsOf(f)) {
      for (const rule of body.match(/- if: .*/g)) {
        if (rule.includes('merge_request_event')) assert.ok(rule.includes(same), `${f} ${name}: ${rule}`);
      }
    }
  }
});

test('claude-review: Claude has read-only tools and a cost cap; only the post job holds the write token', () => {
  const jobs = Object.fromEntries(jobsOf('pr-review/templates/gitlab/claude-review.yml'));
  const review = jobs['claude-review'];
  const post = jobs['claude-review-post'];
  assert.ok(review && post);
  assert.match(review, /--tools "Read,Grep,Glob"/);
  assert.match(review, /--max-budget-usd "\$\{CLAUDE_REVIEW_MAX_USD:-2\}"/);
  assert.match(review, /--max-turns \d+/);
  assert.ok(!/Bash|Edit|Write/.test(review.match(/--tools "([^"]*)"/)[1]));
  assert.match(review, /if \[ -n "\$\{GITLAB_REVIEW_TOKEN:-\}" \]; then/, 'the review job refuses the write token');
  assert.ok(!/claude/.test(post.replace(/claude-review/g, '')), 'no Claude in the post job');
  assert.match(post, /GIT_STRATEGY: none/);
  assert.match(post, /name: claude-review/);
  assert.match(post, /--data-urlencode "body@review\.md"/);
  assert.match(post, /needs: \[claude-review\]/);
});

test('the installed GitLab CI paths are control paths', () => {
  for (const p of Object.values(FILES)) {
    const f = risk.floor([p]);
    assert.equal(f.controls, true, p);
    assert.equal(f.tier, 'L2', p);
  }
  assert.equal(risk.floor(['.gitlab/CODEOWNERS']).controls, true);
});

test('claude-md merges into an existing .gitlab-ci.yml without breaking it', () => {
  const s = fs.readFileSync(T('claude-md/SKILL.md'), 'utf8');
  for (const x of [
    'stages: [.pre, build, test, deploy, review, .post]', // no stages key: keep GitLab's defaults
    'add only the names it lacks',
    'When `include:` is a string or a single map, turn it into a list', 'Never write a second `include:` key',
    'Keep the project\'s own root `workflow:`',
    'A job named `tests`, `policy-check`, `claude-review`, `claude-review-post` or `evals` already',
  ]) assert.ok(s.includes(x), x);
});

test('fork wording: never run a parent pipeline for an untrusted fork MR', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(readme.includes('Never run a parent-project pipeline for an untrusted fork\'s merge request.'));
  assert.ok(readme.includes('is defence in depth, not a boundary'));
  for (const f of ['claude-md/templates/gitlab/tests.yml', 'pr-review/templates/gitlab/policy-check.yml',
    'pr-review/templates/gitlab/claude-review.yml']) {
    const t = read(f).replace(/\n# /g, ' ');
    assert.ok(/never run a parent-project pipeline for an untrusted fork MR/i.test(t), f);
    assert.ok(!/safe for\s+merge requests from forks/.test(t), f);
  }
});

test('claude-review fails, without printing it, when review.md holds the API key', () => {
  const t = read('pr-review/templates/gitlab/claude-review.yml');
  assert.match(t, /if grep -qF "\$ANTHROPIC_API_KEY" review\.md; then echo "[^"$]*" >&2; exit 1; fi/);
});

test('claude-md and evals skills offer the GitLab templates', () => {
  const s = fs.readFileSync(T('claude-md/SKILL.md'), 'utf8');
  for (const x of ['../pr-review/templates/gitlab/claude-review.yml', '../evals/templates/gitlab/evals.yml',
    'templates/gitlab/tests.yml', 'templates/gitlab/.gitlab-ci.yml', 'bootstrap/.gitlab/ci/', 'GITLAB_REVIEW_TOKEN']) {
    assert.ok(s.includes(x), x);
  }
  assert.ok(fs.readFileSync(T('evals/SKILL.md'), 'utf8').includes('.gitlab/ci/evals.yml'));
});
