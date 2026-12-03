'use strict';
// Git conventions from config.json: branch names and commit messages. Pure: no fs, no git.

const COMMIT_TEMPLATES = { conventional: '{type}({slug}): {id} {title}', plain: '{id} {title}' };
const MERGE_STRATEGIES = ['merge', 'squash', 'rebase'];

const fill = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));

// The feature branch: branchTemplate when set ({prefix}, {slug}, {key}), else branchPrefix + slug.
// An empty {key} takes one separator after it with it: feature/{key}-{slug} -> feature/<slug>.
function branchName(cfg, slug, key = '') {
  const c = cfg || {};
  const prefix = typeof c.branchPrefix === 'string' ? c.branchPrefix : 'playbook/';
  if (!c.branchTemplate) return prefix + slug;
  const tpl = key ? c.branchTemplate : c.branchTemplate.replace(/\{key\}[-_]?/g, '');
  return fill(tpl, { prefix, slug, key });
}

// The commit message a builder uses for every commit of a task ({type}, {slug}, {id}, {title}).
function commitMessage(cfg, slug, task) {
  const c = cfg || {};
  const tpl = c.commitTemplate || COMMIT_TEMPLATES[c.commitStyle || 'conventional'];
  return fill(tpl, { type: task.kind === 'bugfix' ? 'fix' : 'feat', slug, id: task.id, title: task.title || task.id });
}

// The --no-ff merge commit of a task (mergeStrategy merge); resume and verify read it.
const mergeMessage = (slug, task) => `merge(${slug}): ${task.id} ${task.title || task.id}`;

module.exports = { COMMIT_TEMPLATES, MERGE_STRATEGIES, branchName, commitMessage, mergeMessage };
