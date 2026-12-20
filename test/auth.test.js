import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { maskKey, detectProvider, suggestModels } from '../src/auth.js';
import { childEnv, cliAsync as cli, project } from './helpers.js';

// A stand-in for the provider: GET /v1/models checks the key, POST /v1/messages records which key and model were used.
let server;
let base;
const seen = [];
before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const key = req.headers['x-api-key'] ?? req.headers.authorization?.replace('Bearer ', '');
      if (req.url.startsWith('/v1/models') || req.url.startsWith('/models')) {
        if (key?.includes('bad')) return res.writeHead(401).end('{}');
        if (req.url.startsWith('/models')) return res.end(JSON.stringify({ data: ['text-embedding-3', 'gpt-9-mini', 'whisper-2', 'gpt-10', 'gpt-10-2026-01-01'].map((id) => ({ id })) }));
        return res.end(JSON.stringify({ data: [{ id: 'claude-haiku-5-5' }, { id: 'claude-sonnet-5-5' }] }));
      }
      seen.push({ url: req.url, key, model: JSON.parse(body || '{}').model });
      res.end(JSON.stringify({ content: [{ type: 'text', text: '[]' }], choices: [{ message: { content: '[]' } }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'drift-auth-'));
const env = (dir, extra = {}) => ({ DRIFT_CONFIG_DIR: dir, DRIFT_AI_BASE_URL: base, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', DRIFT_AI_PROVIDER: '', DRIFT_AI_MODEL: '', ...extra });
const withInput = (input) => ({ input });

function run(args, opts) {
  // cliAsync has no stdin option; pipe through a small wrapper.
  return opts.input === undefined ? cli(args, opts) : cliWithInput(args, opts);
}
async function cliWithInput(args, { input, env: e }) {
  const { spawn } = await import('node:child_process');
  const { BIN } = await import('./helpers.js');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: childEnv(e) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

test('helpers: provider detection and masking', () => {
  assert.equal(detectProvider('sk-ant-api03-abc'), 'anthropic');
  assert.equal(detectProvider('sk-proj-abc'), 'openai');
  assert.equal(detectProvider('xyz'), null);
  assert.equal(maskKey('sk-ant-api03-abcdefWXYZ'), 'sk-ant-…WXYZ');
  assert.equal(maskKey('sk-proj-1234567890'), 'sk-proj-…7890');
});

test('drift auth: saves a working key privately; rejects a bad one; status and logout', async () => {
  const dir = home();
  const file = path.join(dir, 'credentials.json');

  const bad = await run(['auth'], { ...withInput('sk-ant-bad-key-0000\n'), env: env(dir) });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Anthropic rejected this key \(401\)\. Nothing was saved\./);
  assert.equal(fs.existsSync(file), false);

  const good = await run(['auth', '--model', 'claude-sonnet-5-5'], { ...withInput('sk-ant-good-key-1234\n'), env: env(dir) });
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stderr, /✔ Anthropic key sk-ant-…1234/);
  assert.match(good.stderr, /✔ Key works · 2 models available/);
  assert.match(good.stderr, /✔ Saved to /);
  assert.ok(!good.stderr.includes('good-key-1234'), 'the key is never printed in full');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { anthropic: { key: 'sk-ant-good-key-1234', model: 'claude-sonnet-5-5', baseUrl: null }, default: 'anthropic' });

  const unknown = await run(['auth'], { ...withInput('abc123\n'), env: env(dir) });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Couldn't tell which provider/);

  const status = await cli(['auth', 'status'], { env: env(dir) });
  assert.match(status.stdout, /✔ Anthropic\s+sk-ant-…1234\s+saved in .*model claude-sonnet-5-5\s+← used by --ai/);
  assert.match(status.stdout, /– OpenAI-compatible\s+not set/);
  const overridden = await cli(['auth', 'status'], { env: env(dir, { ANTHROPIC_API_KEY: 'sk-ant-from-env-9999' }) });
  assert.match(overridden.stdout, /sk-ant-…9999\s+from \$ANTHROPIC_API_KEY in this shell/);

  const out = await cli(['auth', 'logout'], { env: env(dir) });
  assert.match(out.stdout, /Removed the saved anthropic key/);
  assert.equal(fs.existsSync(file), false);
  assert.match((await cli(['auth', 'logout'], { env: env(dir) })).stdout, /No saved key to remove/);
});

test('drift --ai uses the saved key and model; the environment and --model win', async () => {
  const dir = home();
  await run(['auth', '--model', 'claude-sonnet-5-5'], { ...withInput('sk-ant-saved-key-5678\n'), env: env(dir) });
  const root = project({ 'a.js': 'export const x = 1;\n' });

  const saved = await cli(['check', root, '--ai', '--only', 'code', '--json'], { env: env(dir, { DRIFT_NPM_REGISTRY: base }) });
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(JSON.parse(saved.stdout).notes.join('\n'), /AI scan \(anthropic: claude-sonnet-5-5, key from drift auth\)/);

  const flagged = await cli(['check', root, '--ai', '--only', 'code', '--json', '--model', 'claude-haiku-5-5'], {
    env: env(dir, { DRIFT_NPM_REGISTRY: base, ANTHROPIC_API_KEY: 'sk-ant-env-key-0001' }),
  });
  assert.match(JSON.parse(flagged.stdout).notes.join('\n'), /AI scan \(anthropic: claude-haiku-5-5, key from ANTHROPIC_API_KEY\)/);
});

test('drift --ai with no key outside a terminal explains how to add one', async () => {
  const root = project({ 'a.js': 'export const x = 1;\n' });
  const res = await cli(['check', root, '--ai', '--only', 'code'], { env: env(home()) });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /Run `drift auth` once to save an API key, or set ANTHROPIC_API_KEY or OPENAI_API_KEY/);
});

test('OpenAI-compatible keys: drift picks a chat model from the account, and a missing model never crashes a run', async () => {
  assert.deepEqual(suggestModels(['text-embedding-3', 'gpt-9-mini', 'whisper-2', 'gpt-10', 'gpt-10-2026-01-01', 'o5']), ['o5', 'gpt-10', 'gpt-9-mini']);

  const dir = home();
  const saved = await run(['auth', '--base-url', base], { ...withInput('sk-proj-good-key-7777\n'), env: env(dir) });
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stderr, /✔ OpenAI-compatible key sk-proj-…7777/);
  assert.match(saved.stderr, /✔ Model gpt-10/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8')).openai.model, 'gpt-10');

  // A key saved with no model (as an older drift could): AI is off with a note, the run still works.
  const bare = home();
  fs.writeFileSync(path.join(bare, 'credentials.json'), JSON.stringify({ default: 'openai', openai: { key: 'sk-proj-x', model: null, baseUrl: null } }));
  const root = project({ 'a.js': "const util = require('util');\nmodule.exports = util.isArray([]);\n" });
  const check = await cli(['check', root, '--offline'], { env: env(bare, { DRIFT_AI_BASE_URL: '' }) });
  assert.equal(check.status, 1, check.stderr);
  assert.match(check.stdout, /■ Fixable now \(1\)/);
  const online = await cli(['check', root, '--only', 'code'], { env: env(bare, { DRIFT_AI_BASE_URL: '' }) });
  assert.notEqual(online.status, 2, online.stderr);
  assert.match(online.stdout, /AI is off: choose a model for the openai provider with --model <name>/);
  const insisted = await cli(['check', root, '--only', 'code', '--ai'], { env: env(bare, { DRIFT_AI_BASE_URL: '' }) });
  assert.equal(insisted.status, 2);
  assert.match(insisted.stderr, /choose a model for the openai provider/);
});
