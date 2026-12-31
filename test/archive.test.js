'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { gzipSync } = require('node:zlib');
const { readArchive } = require('../lib/cli/publish');

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('archive accepts real GNU long names and local pax paths', t => {
  const tar = ['tar', 'gtar', path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git/usr/bin/tar.exe')].find(bin => {
    try { return execFileSync(bin, ['--version']).toString().includes('GNU tar'); }
    catch { return false; }
  });
  if (!tar) return t.skip('GNU tar unavailable');
  const cwd = temp(t);
  fs.mkdirSync(path.join(cwd, '.playbook'));
  const name = '.playbook/' + 'a'.repeat(105) + '=é.md';
  fs.writeFileSync(path.join(cwd, name), 'first');
  fs.writeFileSync(path.join(cwd, '.playbook/b'), 'second');
  const file = path.join(cwd, 'state.gz');
  for (const format of ['gnu', 'pax']) {
    execFileSync(tar, ['--format=' + format, '-cf', 'state.tar', name, '.playbook/b'], { cwd });
    fs.writeFileSync(file, gzipSync(fs.readFileSync(path.join(cwd, 'state.tar'))));
    assert.deepEqual(readArchive(file).map(e => [e.name, e.data.toString()]), [[name, 'first'], ['.playbook/b', 'second']]);
  }
});

test('runner installer requires a commit and preserves existing workflows', t => {
  const install = require('../skills/claude-md/scripts/install-runner');
  const root = temp(t);
  const sha = '1'.repeat(40);
  for (const ref of [undefined, 'master', sha.slice(0, 7)]) assert.throws(() => install(root, ref), /SHA/);
  install(root, sha);
  const file = path.join(root, '.github/workflows/playbook-runner.yml');
  assert.throws(() => install(root, 'a'.repeat(40)), /EEXIST/);
  assert.ok(fs.readFileSync(file, 'utf8').includes("PLUGIN_REF: '" + sha + "'"));
});
