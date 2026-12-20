import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS } from '../src/config.js';

// Never read or write the real ~/.config/drift during tests.
const ISOLATED = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-home-'));
// Never use a real API key either: AI is on whenever a key is found, and tests must not make real model calls.
const NO_KEYS = { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', DRIFT_AI_PROVIDER: '', DRIFT_AI_MODEL: '', DRIFT_AI_BASE_URL: '' };
// Plain text whatever the shell says: drop FORCE_COLOR (Node also warns when it's set next to NO_COLOR).
const childEnv = (extra = {}) => {
  const env = { ...process.env, NO_COLOR: '1', GITHUB_ACTIONS: '', DRIFT_CONFIG_DIR: ISOLATED, ...NO_KEYS, ...extra };
  if (!('FORCE_COLOR' in extra)) delete env.FORCE_COLOR;
  return env;
};

export const BIN = fileURLToPath(new URL('../bin/drift.js', import.meta.url));

/** Create a throwaway project from { 'relative/path': 'contents' }. */
export function project(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drift-test-')));
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof text === 'string' ? text : JSON.stringify(text, null, 2) + '\n');
  }
  return root;
}

export const config = (over = {}) => ({
  ...structuredClone(DEFAULTS),
  ...over,
  ignore: { ...DEFAULTS.ignore, ...over.ignore },
  checks: { ...DEFAULTS.checks, ...over.checks },
  deps: { ...DEFAULTS.deps, ...over.deps },
  pr: { ...DEFAULTS.pr, ...over.pr },
});

export const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
export const rules = (findings) => findings.map((f) => f.rule).sort();

export { childEnv };

export function cli(args, opts = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', ...opts, env: childEnv(opts.env) });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

export function git(root, ...args) {
  const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

/** Like cli(), but leaves this process's event loop running (needed when the test hosts a server the CLI calls). */
export function cliAsync(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { ...opts, env: childEnv(opts.env) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
