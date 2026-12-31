'use strict';
const fs = require('node:fs');
const path = require('node:path');

function install(root, sha) {
  if (!root || !/^[0-9a-f]{40}$/i.test(sha || '')) throw new Error('Provide the bootstrap directory and full plugin commit SHA');
  const template = path.resolve(__dirname, '../../playbook/templates/workflows/playbook-runner.yml');
  const workflow = fs.readFileSync(template, 'utf8');
  const ref = /^  PLUGIN_REF: .+$/gm;
  if (workflow.match(ref)?.length !== 1) throw new Error('Expected one PLUGIN_REF');
  const dir = path.join(root, '.github/workflows');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, path.basename(template)), workflow.replace(ref, "  PLUGIN_REF: '" + sha + "'"), { flag: 'wx' });
}

if (require.main === module) install(...process.argv.slice(2));
module.exports = install;
