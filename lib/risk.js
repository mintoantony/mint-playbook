'use strict';
// Risk tiers L0 (lowest) to L3. The floor comes from the files a feature actually changes;
// anyone may raise the tier, nothing in the CLI can lower it.
const glob = require('./glob');

const TIERS = ['L0', 'L1', 'L2', 'L3'];
const KINDS = ['feature', 'bugfix', 'maintenance'];

// The controls over the work itself. A diff touching any of them is at least L2 and never
// auto-merges, whatever a policy says. Matched case-insensitively: over-matching only raises.
const CONTROL_PATHS = [
  // CI and pipelines
  '.github/workflows/**', '.github/actions/**', '.gitlab-ci.yml', '.gitlab/ci/**', '.circleci/**', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', 'Jenkinsfile',
  // hooks and agent settings
  'hooks/**', '.husky/**', '.githooks/**', '.pre-commit-config.yaml', 'lefthook.yml', '.claude/**', '**/CLAUDE.md',
  '**/AGENTS.md', '.mcp.json', '.github/dependabot.yml',
  // review and release rules
  'CODEOWNERS', '.github/CODEOWNERS', '.gitlab/CODEOWNERS', 'docs/CODEOWNERS', 'playbook-policy.yaml', 'release/approved-changes.json',
  // test and lint config
  '**/jest.config.*', '**/vitest.config.*', '**/vitest.workspace.*', '**/playwright.config.*', '**/cypress.config.*',
  '**/karma.conf.*', '**/.mocharc*', '**/.nycrc*', '**/pytest.ini', '**/tox.ini', '**/conftest.py', '**/.coveragerc',
  '**/.eslintrc*', '**/eslint.config.*', '**/.prettierrc*', '**/prettier.config.*', '**/.stylelintrc*',
  '**/ruff.toml', '**/.flake8', '**/.golangci.y*ml', '**/.rubocop.yml', '**/phpunit.xml*', '**/codecov.yml', '**/.codecov.yml',
];
const CONTROL_TIER = 'L2';

function rank(tier) {
  const i = TIERS.indexOf(tier);
  if (i < 0) throw new Error(`invalid risk tier ${tier} (expected one of ${TIERS.join(', ')})`);
  return i;
}
const max = (a, b) => (rank(a) >= rank(b) ? a : b);

// Floor tier for a list of changed repo-relative paths. Extra rules ({glob, tier}) can only raise it.
function floor(files, rules = []) {
  for (const r of rules) rank(r.tier);
  let tier = 'L0';
  let controls = false;
  const reasons = [];
  for (const file of files) {
    const p = String(file).replace(/\\/g, '/');
    if (glob.matchAny(CONTROL_PATHS, p, { nocase: true })) {
      controls = true;
      tier = max(tier, CONTROL_TIER);
      reasons.push(`${p} is a control path`);
    }
    for (const r of rules) {
      if (rank(r.tier) > 0 && glob.match(r.glob, p, { nocase: true })) {
        tier = max(tier, r.tier);
        reasons.push(`${p} matches ${r.glob} (${r.tier})`);
      }
    }
  }
  return { tier, controls, reasons };
}

function effective(r) {
  const s = r || {};
  return max(s.floor || 'L0', s.proposed || 'L0');
}

function propose(r, tier) {
  rank(tier);
  const cur = effective(r);
  if (rank(tier) < rank(cur)) throw new Error(`cannot lower the risk tier from ${cur} to ${tier}`);
  return flagRise({ ...r, proposed: tier }, `proposed ${tier}`);
}

// Sets needsHuman when the effective tier is above the last approved one.
function flagRise(next, why) {
  const eff = effective(next);
  if (next.approvedTier && rank(eff) > rank(next.approvedTier)) {
    next.needsHuman = `risk rose from ${next.approvedTier} to ${eff} after approval: ${why}`;
  }
  return next;
}

// Folds a fresh floor into the stored risk. A floor once seen is kept (a reverted control
// file still counts), and a tier above the last approved one is flagged for a person.
function recompute(r, fl) {
  const prev = r || {};
  const keepOld = prev.floor && rank(prev.floor) > rank(fl.tier);
  const next = {
    ...prev,
    floor: keepOld ? prev.floor : fl.tier,
    controls: !!(prev.controls || fl.controls),
    reasons: keepOld ? (prev.reasons || []) : fl.reasons,
    needsHuman: prev.needsHuman || null,
  };
  return flagRise(next, next.reasons.join('; '));
}

module.exports = { TIERS, KINDS, CONTROL_PATHS, floor, effective, rank, propose, recompute };
