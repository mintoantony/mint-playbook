'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { writeTargets } = require('../lib/shellwrites');
const state = require('../lib/state');

const t = (cmd, shell) => writeTargets(cmd, shell).map((x) => x.path);

// ---- parser ----

test('redirects are write targets; fd duplication and null devices are not', () => {
  assert.deepStrictEqual(t('echo hi > out.txt'), ['out.txt']);
  assert.deepStrictEqual(t('echo hi >> a.log 2> err.log'), ['a.log', 'err.log']);
  assert.deepStrictEqual(t('cmd &> all.log'), ['all.log']);
  assert.deepStrictEqual(t('cmd >| forced'), ['forced']);
  assert.deepStrictEqual(t('cmd 2>&1 >/dev/null; x 2>/dev/null'), []);
  assert.deepStrictEqual(t('echo hi>out'), ['out']);
  assert.deepStrictEqual(t('sort < in.txt'), []);
});

test('quoted text, comments and heredoc bodies are not commands', () => {
  assert.deepStrictEqual(t('git commit -m "echo x > src/a.js"'), []);
  assert.deepStrictEqual(t("grep -n 'a > b' file"), []);
  assert.deepStrictEqual(t('echo ok # > not-a-file'), []);
  assert.deepStrictEqual(t("git commit -F - <<'EOF'\nrm -rf src\necho x > y\nEOF\necho done > z"), ['z']);
});

test('file-writing commands', () => {
  assert.deepStrictEqual(t('tee -a log.txt other.txt'), ['log.txt', 'other.txt']);
  assert.deepStrictEqual(t('cat x | tee out'), ['out']);
  assert.deepStrictEqual(t('cp -r a b dest/'), ['dest/']);
  assert.deepStrictEqual(t('mv old new'), ['old', 'new']);
  assert.deepStrictEqual(t('rm -rf build tmp'), ['build', 'tmp']);
  assert.deepStrictEqual(t('touch a b'), ['a', 'b']);
  assert.deepStrictEqual(t("sed -i 's/a/b/' f1 f2"), ['f1', 'f2']);
  assert.deepStrictEqual(t("sed -i.bak -e 's/a/b/' -e 's/c/d/' f1"), ['f1']);
  assert.deepStrictEqual(t("sed 's/a/b/' f1"), []);
  assert.deepStrictEqual(t("perl -pi -e 's/a/b/' f1"), ['f1']);
  assert.deepStrictEqual(t('dd if=/dev/zero of=disk.img bs=1'), ['disk.img']);
  assert.deepStrictEqual(t('sudo FOO=1 /usr/bin/rm x'), ['x']);
  assert.deepStrictEqual(t('ls -la && cat a.txt | grep x'), []);
});

test('cd changes the base directory of later targets', () => {
  assert.deepStrictEqual(writeTargets('cd src && echo x > a.js; cd .. ; touch b'), [
    { path: 'a.js', cwd: 'src' }, { path: 'b', cwd: 'src/..' },
  ]);
});

test('PowerShell cmdlets and aliases', () => {
  const ps = (c) => t(c, 'powershell');
  assert.deepStrictEqual(ps('Set-Content -Path src\\a.js -Value "x"'), ['src\\a.js']);
  assert.deepStrictEqual(ps("Set-Content src\\a.js 'x'"), ['src\\a.js']);
  assert.deepStrictEqual(ps('"x" | Out-File -FilePath out.txt -Encoding utf8'), ['out.txt']);
  assert.deepStrictEqual(ps('Add-Content log.txt "line"'), ['log.txt']);
  assert.deepStrictEqual(ps('Remove-Item -Recurse -Force build'), ['build']);
  assert.deepStrictEqual(ps('Copy-Item a.txt -Destination b.txt'), ['b.txt']);
  assert.deepStrictEqual(ps('Move-Item a.txt b.txt'), ['a.txt', 'b.txt']);
  assert.deepStrictEqual(ps('New-Item -ItemType File -Path x.txt'), ['x.txt']);
  assert.deepStrictEqual(ps('ni y.txt; sc z.txt "v"; del w.txt'), ['y.txt', 'z.txt', 'w.txt']);
  assert.deepStrictEqual(ps('Get-Content a.txt > $null; echo x > NUL'), []);
  assert.deepStrictEqual(ps('echo "a > b"'), []);
});

test('review round 1: Windows paths, here-strings, common parameters', () => {
  // Bash keeps a backslash inside double quotes unless it escapes $ ` " \ or a newline.
  assert.deepStrictEqual(t('echo x > "D:\\repo\\.playbook\\state.json"'), ['D:\\repo\\.playbook\\state.json']);
  assert.deepStrictEqual(t('echo x > "a\\"b"'), ['a"b']);
  const ps = (c) => t(c, 'powershell');
  assert.deepStrictEqual(ps("git commit -m @'\nDon't copy; cp is gone\n'@"), []);
  assert.deepStrictEqual(ps('git commit -m @"\nsay "hi" > there\n"@\nAdd-Content log.txt x'), ['log.txt']);
  assert.deepStrictEqual(ps('Remove-Item -Recurse -Force -ErrorAction SilentlyContinue build'), ['build']);
  assert.deepStrictEqual(ps('New-Item -ItemType File -Force -ea SilentlyContinue src/x.txt'), ['src/x.txt']);
  assert.deepStrictEqual(ps('New-Item -ItemType Directory -Force src/x'), []);
  assert.deepStrictEqual(ps('Add-Content -Path:src/a.js -Value x'), ['src/a.js']);
  assert.deepStrictEqual(ps("[IO.File]::WriteAllText('.playbook/state.json','{}')"), ['.playbook/state.json']);
  assert.deepStrictEqual(ps("[System.IO.File]::AppendAllText(\"log.txt\", 'x')"), ['log.txt']);
});

test('review round 1: option values, arithmetic, perl -M, subshells, popd and more', () => {
  assert.deepStrictEqual(t('truncate -s 0 app.log'), ['app.log']);
  assert.deepStrictEqual(t("touch -d '2020-01-01' f"), ['f']);
  assert.deepStrictEqual(t('if (( n > 0 )); then echo ok; fi'), []);
  assert.deepStrictEqual(t("perl -MList::Util -ne 'print' src/x.js"), []);
  assert.deepStrictEqual(t("perl -i -pe 's/a/b/' f"), ['f']);
  assert.deepStrictEqual(t('(cd app && make > build.log)'), ['build.log']);
  assert.deepStrictEqual(writeTargets('(cd app && make > build.log)')[0].cwd, 'app');
  assert.deepStrictEqual(t('echo "$(date)" > stamp; x=$(pwd)'), ['stamp']);
  assert.deepStrictEqual(t('echo $(( n > 0 )) > count'), ['count']);
  assert.deepStrictEqual(t('rm -f $(git ls-files -o --exclude-standard) old.txt'), ['$(git ls-files -o --exclude-standard)', 'old.txt']);
  assert.deepStrictEqual(writeTargets('pushd sub; popd; echo x > b.txt'), [{ path: 'b.txt', cwd: '' }]);
  assert.deepStrictEqual(t('cp -t .playbook/ evil.json'), ['.playbook/']);
  assert.deepStrictEqual(t('find .playbook -name "*.json" -delete'), ['.playbook']);
  assert.deepStrictEqual(t('find -delete'), ['.']);
  assert.deepStrictEqual(t('echo y >& src/b.js'), ['src/b.js']);
  // << ends only on an exact delimiter line; <<- strips leading tabs.
  assert.deepStrictEqual(t('cat <<EOF > a\n  EOF\nrm -rf src\nEOF\n'), ['a']);
  assert.deepStrictEqual(t('cat <<-EOF\n\tEOF\ntouch b\n'), ['b']);
});

// ---- hook ----

const root = path.join(__dirname, '..');
function repo(mutate) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-sw-')));
  execFileSync('git', ['init', '-q'], { cwd: d });
  const f = state.newFeature('x', 'X');
  if (mutate) mutate(f);
  fs.mkdirSync(path.join(d, '.playbook'), { recursive: true });
  fs.writeFileSync(path.join(d, '.playbook', 'state.json'), JSON.stringify({ version: 1, activeFeature: 'x', features: { x: f } }));
  fs.writeFileSync(path.join(d, '.playbook', 'config.json'), JSON.stringify({ protected: ['migrations/**'] }));
  return d;
}
function withRepo(mutate, fn) {
  const d = repo(mutate);
  try { fn(d); } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
function hook(input) {
  const r = spawnSync(process.execPath, [path.join(root, 'hooks', 'shell-write.js')], { input: JSON.stringify(input), encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}
const bash = (cwd, command, extra) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: { command }, ...extra });
const tasksApproved = (f) => { for (const g of ['intent', 'spec', 'plan', 'tasks']) f.gates[g].status = 'approved'; };

test('denies shell writes to playbook state and protected paths, whatever the gate', () => withRepo(tasksApproved, (d) => {
  let o = hook(bash(d, 'echo {} > .playbook/state.json'));
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /shell write to \.playbook\/state\.json: .*playbook state/);
  o = hook(bash(d, 'cd .playbook && rm config.json'));
  assert.strictEqual(o.permissionDecision, 'deny');
  o = hook(bash(d, 'cp x.sql migrations/001.sql'));
  assert.match(o.permissionDecisionReason, /protected path/);
}));

test('before the tasks gate, only docs/playbook may be written from the shell', () => withRepo(null, (d) => {
  assert.strictEqual(hook(bash(d, 'echo x > docs/playbook/x/notes.md')), null);
  const o = hook(bash(d, 'echo x > src/a.js'));
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /Code changes wait for the tasks gate/);
}));

test('reads, outside paths, git internals and plain commands pass', () => withRepo(null, (d) => {
  for (const c of [
    'git status && cat README.md', `echo x > ${JSON.stringify(path.join(os.tmpdir(), 'pb-sw-out.txt'))}`,
    "printf '%s\\n' '.claude/worktrees/' >> .git/info/exclude", 'npm test 2>&1 | grep fail',
    'git commit -m "rm -rf src > x"',
  ]) assert.strictEqual(hook(bash(d, c)), null, c);
}));

test('a builder may write only its own files from the shell', () => withRepo(tasksApproved, (d) => {
  const wt = path.join(d, '.claude', 'worktrees', 'agent-1');
  fs.mkdirSync(wt, { recursive: true });
  execFileSync('git', ['-C', d, 'commit', '-q', '--allow-empty', '-m', 'i'], { env:{ ...process.env, GIT_AUTHOR_NAME: 't', GIT_COMMITTER_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_EMAIL: 't@t' } });
  fs.rmSync(wt, { recursive: true, force: true });
  execFileSync('git', ['-C', d, 'worktree', 'add', '-q', wt]);
  fs.mkdirSync(path.join(wt, '.playbook'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.playbook', 'active-task.json'), JSON.stringify({ id: 'T1', owns: ['src/a.js'], shared: [] }));
  const b = (c) => hook(bash(wt, c, { agent_id: 'a1' }));
  assert.strictEqual(b('echo x > src/a.js'), null);
  const o = b('echo x > src/other.js');
  assert.strictEqual(o.permissionDecision, 'deny');
  assert.match(o.permissionDecisionReason, /outside task T1/);
}));

test('PowerShell writes are checked the same way', () => withRepo(null, (d) => {
  const o = hook({ hook_event_name: 'PreToolUse', tool_name: 'PowerShell', cwd: d, tool_input: { command: 'Set-Content -Path .playbook\\state.json -Value "{}"' } });
  assert.strictEqual(o.permissionDecision, 'deny');
}));

test('a locked test cannot be changed through the shell', () => withRepo(tasksApproved, (d) => {
  const wt = path.join(path.dirname(d), path.basename(d) + '-wt');
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_COMMITTER_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_EMAIL: 't@t' };
  execFileSync('git', ['-C', d, 'commit', '-q', '--allow-empty', '-m', 'i'], { env });
  execFileSync('git', ['-C', d, 'worktree', 'add', '-q', wt]);
  try {
    fs.mkdirSync(path.join(wt, '.playbook'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.playbook', 'active-task.json'), JSON.stringify({
      id: 'T1', kind: 'bugfix', owns: ['src/a.js', 'test/a.test.js'], shared: [], lockedTests: ['test/a.test.js'],
    }));
    const o = hook(bash(wt, "sed -i 's/expect(1)/expect(2)/' test/a.test.js", { agent_id: 'a1' }));
    assert.strictEqual(o.permissionDecision, 'deny');
    assert.match(o.permissionDecisionReason, /fix the code, not the test/);
  } finally { fs.rmSync(wt, { recursive: true, force: true }); }
}));

test('unresolvable targets pass unless the command names .playbook', () => withRepo(null, (d) => {
  assert.strictEqual(hook(bash(d, 'echo x > "$TMPDIR/out.txt"')), null);
  assert.strictEqual(hook(bash(d, 'cd "$(mktemp -d)" && echo x > out.txt')), null);
  const o = hook(bash(d, 'F=.playbook/state.json; echo x > $F'));
  assert.strictEqual(o.permissionDecision, 'deny');
}));

test('Windows paths: Git Bash /d/... and quoted backslash paths reach the same rules', { skip: process.platform !== 'win32' }, () => withRepo(null, (d) => {
  const gitBash = '/' + d[0].toLowerCase() + d.slice(2).replace(/\\/g, '/');
  let o = hook(bash(d, `echo x > ${gitBash}/.playbook/state.json`));
  assert.strictEqual(o && o.permissionDecision, 'deny');
  o = hook(bash(d, `cd ${gitBash} && echo x > .playbook/state.json`));
  assert.strictEqual(o && o.permissionDecision, 'deny');
  o = hook(bash(d, `echo x > "${d}\\.playbook\\state.json"`));
  assert.strictEqual(o && o.permissionDecision, 'deny');
}));

test('no playbook state: the hook does nothing', () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pb-sw-')));
  try {
    execFileSync('git', ['init', '-q'], { cwd: d });
    assert.strictEqual(hook(bash(d, 'echo x > src/a.js')), null);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('a hook error still denies an obvious write to .playbook', () => {
  const r = spawnSync(process.execPath, [path.join(root, 'hooks', 'shell-write.js')], { input: '{not json echo x > .playbook/state.json', encoding: 'utf8' });
  assert.strictEqual(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
});
