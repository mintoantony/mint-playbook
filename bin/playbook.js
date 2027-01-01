#!/usr/bin/env node
'use strict';
const feature = require('../lib/cli/feature');
const gates = require('../lib/cli/gates');
const taskCmds = require('../lib/cli/tasks');
const suiteCmds = require('../lib/cli/suite');
const configCmds = require('../lib/cli/config');
const { risk } = require('../lib/cli/risk');
const { evidence } = require('../lib/cli/evidence');
const { preflight } = require('../lib/cli/preflight');
const { metrics } = require('../lib/cli/metrics');
const { run, resume } = require('../lib/cli/run');
const { tracker } = require('../lib/cli/tracker');
const { queue } = require('../lib/cli/queue');
const { deps } = require('../lib/cli/deps');
const { sync, release, worktrees } = require('../lib/cli/git');
const relay = require('../lib/relay');
const { policy } = require('../lib/cli/policy');
const { pr } = require('../lib/cli/pr');
const { publish } = require('../lib/cli/publish');

const COMMANDS = { handoff: require('../lib/cli/handoff').handoff, 'threat-check': require('../lib/cli/threat-check').threatCheck, ...feature, ...gates, ...taskCmds, suite: suiteCmds.suite, ...configCmds, risk, policy, evidence, preflight, metrics, run, resume, tracker, queue, deps, sync, release, worktrees, pr, publish };
const USAGE = [
  'usage: playbook <command> [args]',
  '  init <slug> --title <t> --wcag off|on [--bug] [--key <issue>]   status [--json]         next [--json]',
  '  feature new <slug> --title <t> [--bug] [--key <issue>]   feature use <slug> | --none',
  '  request|approve|reopen <gate>  reject <gate> <reason...>',
  '  approve-by-policy <gate>   record-verdict <gate> --file <report> [--sha <c>] [--reviewer <n>]   (runner only)',
  '  tasks validate | coverage [--json]   waves [--next] [--limit n] [--json]   progress   proof [--red]',
  '  task start|set|add|lock-tests|check|scope|message|merge|merged ...',
  '  handoff run claude|codex | handoff send claude|codex <note> | handoff read',
  '  threat-check test|staging --version <version> [--verify]',
  '  suite baseline|check   sync [--base <ref>]   release [--version <x.y.z>]   worktrees prune [--dry-run] [--force]',
  '  config set <key> <value>   config get [<key>]',
  '  stop [reason]   (kill switch for headless runners)',
  '  risk [show [--json] | compute | check | propose [<L0-L3>] [--kind <kind>]]',
  '  evidence verify [--anchor <seq hash>] | head | show | summary | export',
  '  policy check   preflight [--settings <file>] [--json]',
  '  metrics [--since <date>] [--json] | metrics baseline [--since <date>]',
  '  run [--once|--loop] [--max-cost <usd>] [--settings <file>] [--no-publish]   resume [--done] <answer...>   queue [list]',
  '  publish   (GitHub Actions: the writes a run --no-publish left, re-checked)',
  '  queue add --title <t> --kind <kind> [--tier L0-L3] [--human] [--body-file <f>]   deps [--queue]',
  '  tracker sync [--dry-run] | tracker adopt <issue> [--dry-run] | tracker pending | tracker pr <url>',
  '  pr body | pr title | pr checks [--wait <min>] [--add] [--json] | pr comments [--add] [--json]',
  '  (all but init/feature accept --feature <slug>)',
].join('\n') + '\n';

function main(argv, ctx = {}) {
  const io = {
    cwd: ctx.cwd || process.cwd(),
    stdout: ctx.stdout || process.stdout,
    stderr: ctx.stderr || process.stderr,
    preflight: ctx.preflight, // test seam: settings files, platform, home
    github: ctx.github, // test seam: merged pull requests for metrics
    claude: ctx.claude, // test seam: the claude command for run
    stageTimeoutMs: ctx.stageTimeoutMs, // test seam: the stage timeout for run
    tracker: ctx.tracker, // test seam: a tracker adapter
    sandbox: ctx.sandbox, // the runner's: suite and proof run their command inside srt
    srt: ctx.srt, // test seam: the srt command for run
    npm: ctx.npm, // test seam: npm for deps
    gh: ctx.gh, // test seam: { exec, sleep, now, pollMs } for pr
    fetch: ctx.fetch, // test seam: approve-by-policy's fetch of the remote default branch
  };
  const cmd = argv[2];
  if (!cmd || !Object.prototype.hasOwnProperty.call(COMMANDS, cmd)) {
    io.stderr.write(`playbook: unknown command ${cmd || ''}\n${USAGE}`);
    return 1;
  }
  try {
    const rc = COMMANDS[cmd](argv.slice(3), io);
    if (rc && typeof rc.then === 'function') return rc.then((c) => (typeof c === 'number' ? c : 0), (e) => fault(e, io));
    return typeof rc === 'number' ? rc : 0;
  } catch (e) {
    return fault(e, io);
  }
}

function fault(e, io) {
  if (e && e.name === 'StoreError' && /state\.json$/.test(e.file || '')) {
    io.stderr.write(`playbook: state unreadable at ${e.file}\n`);
  } else {
    io.stderr.write(`playbook: ${e && e.message ? e.message : e}\n`);
  }
  return 1;
}

async function launch(argv) {
  const args = argv.slice(3);
  const queued = argv[2] === 'queue' && args[0] === 'start';
  if (argv[2] === 'init' || queued) {
    const { parseArgs, requireRoot } = require('../lib/cli/common');
    const { flags } = parseArgs(args);
    const root = requireRoot(process.cwd());
    if (!require('../lib/state').load(root)) {
      let choice = flags.wcag;
      if (choice === undefined) {
        const question = 'Enable optional WCAG tests for this project? [on/off, default off]';
        if (!process.stdin.isTTY) throw new Error(question + ' Confirm with --wcag off or --wcag on.');
        const rl = require('node:readline/promises').createInterface({input: process.stdin, output: process.stdout});
        try {
          choice = (await rl.question(question + ' ')).trim().toLowerCase() || 'off';
        } finally { rl.close(); }
        argv = [...argv, '--wcag', choice];
      }
      configCmds.parseValue('wcagTests', choice);
    }
  }
  return main(argv);
}

// In a headless stage the sandbox denies .playbook/, so the runner executes the command.
if (require.main === module) {
  const dir = process.env[relay.ENV];
  const rc = dir ? relay.send(dir, process.argv.slice(2), process.cwd(), process) : launch(process.argv).catch(e => fault(e, process));
  Promise.resolve(rc).then((c) => { process.exitCode = c; });
}

module.exports = { main };
