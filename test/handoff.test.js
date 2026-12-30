'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {handoff, outcome, launch} = require('../lib/cli/handoff');
const {decideApprovalCommand} = require('../lib/guards');
const state = require('../lib/state');

test('switch only for a terminal limit, never for ordinary messages, cancellation or a spending cap', () => {
  const limited = {type:'assistant', error:'rate_limit'};
  const failure = {type:'result', subtype:'error_during_execution', is_error:true};
  assert.equal(outcome('claude', [limited, failure], 1), 'limit');
  assert.equal(outcome('claude', [limited, {...failure, subtype:'error_max_budget_usd'}], 1), 'failed');
  assert.equal(outcome('claude', [{type:'result', subtype:'success', result:'usage limit'}], 0), 'done');
  assert.equal(outcome('codex', [{type:'turn.failed', error:{message:"You've hit your usage limit."}}], 1), 'limit');
  assert.equal(outcome('codex', [{type:'turn.failed', error:{code:'context_window_exceeded'}}], 1), 'limit');
  assert.equal(outcome('codex', [{type:'turn.failed', error:{message:'Authentication failed'}}], 1), 'failed');
  assert.equal(outcome('codex', [{type:'turn.completed'}], 0), 'done');
  assert.equal(outcome('claude', [limited, failure], null), 'failed');
  assert.ok(decideApprovalCommand('node bin/playbook.js handoff run claude'));
  assert.equal(decideApprovalCommand('node bin/playbook.js handoff read'), null);
});

async function fixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mint-switch-')));
  t.after(() => fs.rmSync(base, {recursive:true, force:true}));
  const root = path.join(base, 'project');
  const cwd = path.join(base, 'task');
  const git = (...args) => execFileSync('git', args, {stdio:'ignore'});
  git('init', '-q', root);
  git('-C',root,'-c','user.name=Test','-c','user.email=test@example.org','commit','--allow-empty','-m','test');
  git('-C',root,'worktree','add','-b','feature-work',cwd);
  const f = state.newFeature('portal', 'Portal');
  for (const k of ['intent','spec','plan','tasks']) f.gates[k].status = 'approved';
  f.tasks.T1 = {status:'in-progress', worktree:fs.realpathSync.native(cwd), branch:'feature-work'};
  const store = st => {
    fs.mkdirSync(path.join(root,'.playbook'), {recursive:true});
    fs.writeFileSync(state.stateFile(root), JSON.stringify({activeFeature:'portal',features:{portal:st}}));
  };
  store(f);
  fs.mkdirSync(path.join(cwd,'.playbook'));
  fs.writeFileSync(path.join(cwd,'.playbook','active-task.json'), JSON.stringify({id:'T1', startedAt:'now'}));
  return {ctx:{cwd,stdout:{write() {}}}, f, store, root};
}

for (const [first, second] of [['claude','codex'], ['codex','claude']]) {
  test(first + ' hands off to ' + second + ' in the same worktree without overlapping', async t => {
    const {ctx} = await fixture(t);
    const called = [];
    ctx.launchClient = async (client,prompt,dir) => {
      called.push(client);
      assert.equal(fs.realpathSync.native(dir), fs.realpathSync.native(ctx.cwd));
      if (client === first) {
        await assert.rejects(handoff(['run',second],ctx), /EEXIST/);
        await handoff(['send',second,'Proof passed. Review diff.'],ctx);
        return 'limit';
      }
      assert.match(prompt,/Proof passed/);
      return 'done';
    };
    await handoff(['run',first],ctx);
    assert.deepEqual(called, [first,second]);
  });
}

test('second limit, human gate, STOP and ordinary failures all stop the launcher', async t => {
  const {ctx, f, store, root} = await fixture(t);
  let count = 0;
  ctx.launchClient = async () => { count++; return 'limit'; };
  await assert.rejects(handoff(['run','claude'],ctx), /Both clients/);
  assert.equal(count,2);
  ctx.launchClient = async () => { count++; return 'failed'; };
  await assert.rejects(handoff(['run','codex'],ctx), /without a confirmed/);
  assert.equal(count,3);
  ctx.launchClient = async () => { count++; f.gates.tasks.status = 'pending'; store(f); return 'limit'; };
  await assert.rejects(handoff(['run','claude'],ctx), /not approved/);
  assert.equal(count,4);
  f.gates.tasks.status = 'approved';
  store(f);
  fs.writeFileSync(path.join(root,'.playbook','STOP'), 'stop');
  await assert.rejects(handoff(['run','codex'],ctx), /stopped/);
  assert.equal(count,4);
});

test('CLI streams pass checkpoints by stdin and only a terminal limit transfers control', async t => {
  const {ctx} = await fixture(t);
  const visited = [];
  const start = (name, args, options) => {
    visited.push(name);
    assert.equal(options.env.MINT_HANDOFF_CHILD, name);
    assert.ok(args.includes(name === 'claude' ? 'stream-json' : '--json'));
    return require('node:child_process').spawn(process.execPath, ['-e', `
      const input = require('node:fs').readFileSync(0, 'utf8');
      if (!input.includes('portal/T1')) process.exit(3);
      if (process.env.MINT_HANDOFF_CHILD === 'claude') {
        console.log(JSON.stringify({type:'assistant', error:'rate_limit'}));
        console.log(JSON.stringify({type:'result', is_error:true, subtype:'error_during_execution'}));
        process.exitCode = 1;
      } else {
        if (!input.includes('claude reached a limit')) process.exit(4);
        console.log(JSON.stringify({type:'turn.completed'}));
      }
    `], options);
  };
  ctx.launchClient = (...args) => launch(...args, start);
  await handoff(['run','claude'],ctx);
  assert.deepEqual(visited,['claude','codex']);
});
