'use strict';
const pol = require('../policy');
const { TIERS } = require('../risk');
const { GATES } = require('../state');
const { fail, requireRoot } = require('./common');

// policy check: validates playbook-policy.yaml and prints what each tier allows.
function policy(args, ctx) {
  if ((args[0] || 'check') !== 'check') fail('usage: policy check');
  const root = requireRoot(ctx.cwd);
  const { policy: p, error, exists } = pol.load(root);
  if (error) fail(`${error}\ninvalid policy: every gate stays with a person until it is fixed`);
  const out = [];
  if (!exists) out.push(`no ${pol.FILE}: every gate is approved by a person and nothing auto-merges`);
  else {
    const servers = pol.deployServers(root, p.safeServers);
    const deploy = servers.length > 0;
    out.push(`${pol.FILE}: valid`);
    for (const tier of TIERS) {
      // `bug` (the bug lane's first gate) is listed only when the policy approves it.
      const auto = pol.GATES.filter((g) => pol.mayApprove(p, tier, g, { deploy }).ok);
      const human = GATES.filter((g) => !auto.includes(g));
      out.push(`  ${tier}: policy approves ${auto.join(', ') || 'nothing'}; a person approves ${human.join(', ') || 'nothing'}; auto-merge ${pol.mayAutoMerge(p, tier, false) ? 'yes' : 'no'}`);
    }
    for (const r of p.paths) out.push(`  path ${r.glob} is at least ${r.tier}`);
    for (const t of ['L2', 'L3']) {
      for (const k of ['autoMerge', 'fixTasks']) {
        if (p.tiers[t] && p.tiers[t][k]) out.push(`  warning: ${k} at ${t} is ignored; L2 and above always need a person`);
      }
    }
    if (deploy && TIERS.some((t) => (p.tiers[t] || { policy: [] }).policy.includes('release'))) {
      out.push(`  note: MCP server(s) that may deploy are configured (${servers.join(', ')}), so release is approved by a person at every tier; list servers that cannot deploy under safeServers`);
    }
    out.push('  control paths are always L2 or higher and never auto-merge');
  }
  ctx.stdout.write(out.join('\n') + '\n');
  return 0;
}

module.exports = { policy };
