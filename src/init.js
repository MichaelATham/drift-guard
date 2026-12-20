import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILES } from './config.js';

const STARTER = {
  failOn: 'warn',
  ignore: { paths: [], rules: [], packages: [] },
  verify: null,
  apis: [],
  rules: [],
  agent: null,
  pr: { grouping: 'group', labels: ['drift'] },
};

/** Write a starter config and, with { ci: true }, the GitHub Actions workflows. Never overwrites. */
export function runInit(root, { ci = false } = {}) {
  const created = [];
  const skipped = [];
  const existing = CONFIG_FILES.find((f) => fs.existsSync(path.join(root, f)));
  if (existing) skipped.push(existing);
  else {
    fs.writeFileSync(path.join(root, 'drift.config.json'), `${JSON.stringify(STARTER, null, 2)}\n`);
    created.push('drift.config.json');
  }
  if (ci) {
    // drift.yml: weekly pull requests. drift-check.yml: gate on every pull request.
    for (const [template, rel] of [['workflow.yml', '.github/workflows/drift.yml'], ['check.yml', '.github/workflows/drift-check.yml']]) {
      const target = path.join(root, rel);
      if (fs.existsSync(target)) skipped.push(rel);
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(new URL(`../templates/${template}`, import.meta.url), target);
        created.push(rel);
      }
    }
  }
  return { created, skipped };
}
