import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { parseJsonArray, resolveProvider } from '../src/ai/provider.js';
import { condense, githubRepo, sliceChangelog } from '../src/ai/sources.js';
import { cliAsync as cli, project, read } from './helpers.js';

const CHANGELOG = `# Changelog

## 3.0.0 (2026-05-01)

### BREAKING CHANGES

* \`connect()\` has been removed; use \`createClient()\` instead.
* Deep imports such as \`acme-sdk/legacy\` no longer work.
* Dropped support for Node.js 18.

### Bug Fixes

* retry on 502

## 2.1.0

### Deprecations

* \`client.send()\` is deprecated in favour of \`client.publish()\`.

## 1.5.0

* \`oldThing()\` was removed.
`;

let server;
let url;
const calls = [];
before(async () => {
  server = http.createServer((req, res) => {
    calls.push(req.url);
    if (req.url === '/acme-sdk/latest') return res.end(JSON.stringify({ version: '3.0.0', repository: { url: 'git+https://github.com/acme/sdk.git' } }));
    if (req.url === '/quiet-lib/latest') return res.end(JSON.stringify({ version: '1.0.0', repository: 'github:acme/quiet' }));
    if (req.url === '/acme/sdk/HEAD/CHANGELOG.md') return res.end(CHANGELOG);
    if (req.url === '/provider-changelog') return res.end('<html><body><h1>Changes</h1><p>On 2027-03-01 the <code>/v1/charges</code> endpoint is removed. Use /v2/payments.</p><script>x()</script></body></html>');
    res.writeHead(404).end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

// A stand-in model: a script that answers the two prompts drift sends and logs what it was asked.
function fakeModel(root, { extraction, verdicts }) {
  const file = path.join(root, 'model.cjs');
  fs.writeFileSync(
    file,
    `const fs=require('fs');const p=fs.readFileSync(0,'utf8');fs.appendFileSync(${JSON.stringify(path.join(root, 'model.log'))},(p.includes('Code sites:')?'judge':'extract')+'\\n');
     if(!p.includes('Code sites:')){process.stdout.write('Here you go:\\n'+JSON.stringify(p.includes('Provider: Payments')?${JSON.stringify(extraction.provider ?? [])}:${JSON.stringify(extraction.pkg)}));}
     else{const m={};for(const x of p.matchAll(/<code site="(\\d+)" file="([^"]+)">/g))m[x[2]]=Number(x[1]);process.stdout.write(JSON.stringify((${JSON.stringify(verdicts)}).filter(v=>m[v.file]!==undefined).map(v=>({...v,site:m[v.file]}))));}`,
  );
  return `node ${JSON.stringify(file)}`;
}

const EXTRACTION = [
  { title: 'connect() removed', kind: 'removed', version: '3.0.0', symbols: ['connect'], quote: '`connect()` has been removed; use `createClient()` instead.', migration: 'Use createClient()', rule: { kind: 'call', module: 'acme-sdk', export: 'connect', replaceCallee: 'createClient' } },
  { title: 'Deep imports removed', kind: 'removed', version: '3.0.0', symbols: ['acme-sdk/legacy'], quote: 'Deep imports such as `acme-sdk/legacy` no longer work.', migration: null, rule: { kind: 'import', module: 'acme-sdk/legacy' } },
  { title: 'Node.js 18 dropped', kind: 'changed', version: '3.0.0', symbols: [], quote: 'Dropped support for Node.js 18.', migration: null },
  { title: 'send() deprecated', kind: 'deprecated', version: '2.1.0', symbols: ['client.send'], quote: '`client.send()` is deprecated in favour of `client.publish()`.', migration: 'Use publish()' },
  { title: 'Invented change', kind: 'removed', version: '3.0.0', symbols: ['connect'], quote: 'The connect function now requires a blood sacrifice.', migration: null },
  { title: 'Bogus rule', kind: 'removed', version: '3.0.0', symbols: ['unrelated'], quote: 'retry on 502', rule: { kind: 'call', module: 'acme-sdk', export: 'nothingCallsThis' } },
];

function setup(extra = {}) {
  const root = project({
    'package.json': { name: 'x', dependencies: { 'acme-sdk': '^2.0.0', 'quiet-lib': '^1.0.0', 'unused-lib': '^1.0.0' } },
    'package-lock.json': { lockfileVersion: 3, packages: { 'node_modules/acme-sdk': { version: '2.0.0' }, 'node_modules/quiet-lib': { version: '1.0.0' } } },
    'src/a.js': "import { connect } from 'acme-sdk';\nimport 'quiet-lib';\n\nexport const client = connect({ url: 'x' });\nclient.send('hello');\n",
    'src/b.js': "const legacy = require('acme-sdk/legacy');\nconst unrelated = 1;\nmodule.exports = { legacy, unrelated };\n",
    'src/c.js': "// mentions connect but does not import the package\nexport const connect = () => {};\n",
    ...extra,
  });
  return root;
}
const VERDICTS = [
  { file: 'src/a.js', change: 0, line: 4, confidence: 'high', why: 'connect() is called here', fix: 'Call createClient() instead' },
  { file: 'src/b.js', change: 1, line: 1, confidence: 'medium', why: 'requires the removed deep path', fix: null },
  { file: 'src/a.js', change: 3, line: 5, confidence: 'low', why: 'maybe', fix: null },
  { file: 'src/b.js', change: 4, line: 2, confidence: 'high', why: 'mentions unrelated', fix: null },
];
const env = () => ({ DRIFT_NPM_REGISTRY: url, DRIFT_GITHUB_RAW: url, DRIFT_GITHUB_API: url, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' });
const withConfig = (root, ai, more = {}) => fs.writeFileSync(path.join(root, 'drift.config.json'), JSON.stringify({ ai, ...more }));

test('helpers: changelog slicing, condensing, repo and JSON parsing', () => {
  const slice = sliceChangelog(CHANGELOG, '2.0.0', '3.0.0');
  assert.match(slice, /## 3\.0\.0/);
  assert.match(slice, /## 2\.1\.0/);
  assert.doesNotMatch(slice, /oldThing/);
  assert.equal(sliceChangelog('no versions here', '1.0.0', '2.0.0'), null);
  const small = condense(CHANGELOG, 300);
  assert.match(small, /connect\(\)/);
  assert.doesNotMatch(small, /retry on 502/);
  assert.deepEqual(githubRepo({ url: 'git+https://github.com/a/b.git', directory: 'packages/x' }), { owner: 'a', repo: 'b', directory: 'packages/x' });
  assert.deepEqual(githubRepo('git@github.com:a/b.git'), { owner: 'a', repo: 'b', directory: undefined });
  assert.equal(githubRepo('https://gitlab.com/a/b'), null);
  assert.deepEqual(parseJsonArray('Sure!\n```json\n[{"a":1}]\n```'), [{ a: 1 }]);
  assert.deepEqual(parseJsonArray('no json'), []);
});

test('--ai: reads notes, keeps only quoted changes, judges sites, never fails the build', async () => {
  const root = setup();
  withConfig(root, { command: fakeModel(root, { extraction: { pkg: EXTRACTION }, verdicts: VERDICTS }) }, { ignore: { paths: ['model.cjs'] } });
  const res = await cli(['check', root, '--ai', '--only', 'code', '--json'], { env: env() });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  const ai = out.findings.filter((f) => f.ai);
  assert.deepEqual(
    ai.map((f) => [f.file, f.line ?? null, f.rule, f.severity]),
    [
      ['package.json', null, 'ai/upgrade-note', 'info'],
      ['src/a.js', 4, 'ai/breaking-change', 'warn'],
      ['src/b.js', 1, 'ai/breaking-change', 'info'],
      ['src/b.js', 2, 'ai/breaking-change', 'warn'],
    ],
  );
  const hit = ai[1];
  assert.equal(hit.message, 'acme-sdk ≥ 3.0.0: connect() removed. connect() is called here');
  assert.match(hit.detail, /^Suggested: Call createClient\(\) instead\nRelease notes: “`connect\(\)` has been removed; use `createClient\(\)` instead\.”$/);
  assert.equal(hit.url, 'https://github.com/acme/sdk/blob/HEAD/CHANGELOG.md');
  assert.ok(!JSON.stringify(ai).includes('blood sacrifice'), 'a change whose quote is not in the notes is dropped');
  assert.ok(!ai.some((f) => f.file === 'src/c.js'), 'files that do not import the package are not searched');
  assert.match(out.notes.join('\n'), /AI scan \(command: .*\): read release notes for 1 of 1 sources, found 5 .* 3 affecting this code/);
  assert.ok(!calls.includes('/unused-lib/latest'), 'packages the code never imports are not looked up');

  // Second run answers from the cache: the model is not called again.
  const before = read(root, 'model.log');
  await cli(['check', root, '--ai', '--only', 'code', '--json'], { env: env() });
  assert.equal(read(root, 'model.log'), before);
  assert.equal(read(root, '.drift/cache/.gitignore'), '*\n');

  const text = (await cli(['check', root, '--ai', '--only', 'code'], { env: env() })).stdout;
  assert.match(text, /■ Fixable with AI/);
  assert.match(text, /connect\(\) removed\. connect\(\) is called here {2}ai\/breaking-change \[ai\]/);
  assert.match(text, /4 marked \[ai\] came from a model/);
});

test('--learn: saves only rules that reproduce the finding, and they then work without a model', async () => {
  const root = setup();
  withConfig(root, { command: fakeModel(root, { extraction: { pkg: EXTRACTION }, verdicts: VERDICTS }) }, { ignore: { paths: ['model.cjs'] } });
  const out = JSON.parse((await cli(['check', root, '--learn', '--only', 'code', '--json'], { env: env() })).stdout);
  assert.deepEqual(out.learned.added.map((r) => [r.id, r.kind]), [
    ['learned/acme-sdk-connect-removed', 'call'],
    ['learned/acme-sdk-deep-imports-removed', 'import'],
  ]);
  const saved = JSON.parse(read(root, '.drift/rules/learned.json'));
  assert.equal(saved[0].fixLevel, 'major');
  assert.equal(saved[0].source, 'ai');

  // No --ai, no network: the learned rules now find the same code and do fail the build.
  const plain = await cli(['check', root, '--offline', '--json']);
  assert.equal(plain.status, 1);
  assert.deepEqual(JSON.parse(plain.stdout).findings.map((f) => [f.file, f.line, f.rule]), [
    ['src/a.js', 4, 'learned/acme-sdk-connect-removed'],
    ['src/b.js', 1, 'learned/acme-sdk-deep-imports-removed'],
  ]);
  await cli(['fix', root, '--offline', '--major']);
  assert.match(read(root, 'src/a.js'), /client = createClient\(\{ url: 'x' \}\)/);

  // With the rules in place, the model's findings on those lines are not repeated.
  const again = JSON.parse((await cli(['check', root, '--ai', '--only', 'code', '--json'], { env: env() })).stdout);
  assert.ok(!again.findings.some((f) => f.ai && f.file === 'src/b.js' && f.line === 1));
});

test('--ai: provider changelog pages listed in config', async () => {
  const root = project({ 'src/pay.js': "export const charge = (b) => fetch('https://api.payments.test/v1/charges', { method: 'POST', body: b });\n" });
  const command = fakeModel(root, {
    extraction: { pkg: [], provider: [{ title: '/v1/charges removed', kind: 'removed', version: '2027-03-01', symbols: ['/v1/charges'], quote: 'On 2027-03-01 the /v1/charges endpoint is removed.', migration: 'Use /v2/payments' }] },
    verdicts: [{ file: 'src/pay.js', change: 0, line: 1, confidence: 'high', why: 'posts to /v1/charges', fix: null }],
  });
  withConfig(root, { command, sources: [{ name: 'Payments', url: `${url}/provider-changelog`, hosts: ['api.payments.test'] }] }, { ignore: { paths: ['model.cjs'] } });
  const out = JSON.parse((await cli(['check', root, '--ai', '--json'], { env: env() })).stdout);
  const f = out.findings.find((x) => x.ai);
  assert.equal(f.message, 'Payments: /v1/charges removed. posts to /v1/charges');
  assert.match(f.detail, /Suggested: Use \/v2\/payments/);
});

test('--ai without a model explains how to configure one; --offline skips it', async () => {
  const root = setup();
  const res = await cli(['check', root, '--ai', '--only', 'code'], { env: env() });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--ai needs a model\. Run `drift auth` once to save an API key/);
  const off = await cli(['check', root, '--ai', '--offline', '--only', 'code'], { env: env() });
  assert.equal(off.status, 0);
  assert.match(off.stdout, /Offline: AI scan skipped/);
});

test('providers: request shape for the Anthropic and OpenAI-compatible back ends', async () => {
  const seen = [];
  const api = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      if (req.url === '/v1/messages') res.end(JSON.stringify({ content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '[1]' }] }));
      else if (req.url === '/chat/completions') res.end(JSON.stringify({ choices: [{ message: { content: '[2]' } }] }));
      else res.writeHead(401).end(JSON.stringify({ error: { message: 'bad key' } }));
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.address().port}`;
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ANTHROPIC_API_KEY: 'k-a', OPENAI_API_KEY: 'k-o', DRIFT_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'drift-home-')) });
    delete process.env.DRIFT_AI_PROVIDER;
    delete process.env.DRIFT_AI_MODEL;

    const anthropic = resolveProvider({ ai: { baseUrl: base } });
    assert.deepEqual([anthropic.name, anthropic.model], ['anthropic', 'claude-haiku-5-5']);
    assert.equal(await anthropic.complete('sys', 'hello'), '[1]');
    assert.equal(seen[0].headers['x-api-key'], 'k-a');
    assert.equal(seen[0].headers['anthropic-version'], '2023-06-01');
    assert.deepEqual(seen[0].body, { model: 'claude-haiku-5-5', max_tokens: 8000, system: 'sys', messages: [{ role: 'user', content: 'hello' }] });

    assert.throws(() => resolveProvider({ ai: { provider: 'openai' } }), /choose a model for the openai provider with --model/);
    const openai = resolveProvider({ ai: { provider: 'openai', model: 'some-model', baseUrl: base } });
    assert.equal(await openai.complete('sys', 'hello'), '[2]');
    assert.equal(seen[1].headers.authorization, 'Bearer k-o');
    assert.deepEqual(seen[1].body.messages.map((m) => m.role), ['system', 'user']);

    await assert.rejects(resolveProvider({ ai: { baseUrl: `${base}/nope` } }).complete('s', 'p'), /model request failed \(401\): bad key/);
  } finally {
    process.env = saved;
    api.close();
  }
});

test('--model, --provider and --base-url choose the model at run time; progress goes to stderr', async () => {
  const models = [];
  const api = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      models.push(`${req.url} ${JSON.parse(body).model}`);
      res.end(JSON.stringify({ choices: [{ message: { content: '[]' } }], content: [{ type: 'text', text: '[]' }] }));
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${api.address().port}`;
  try {
    const root = setup();
    withConfig(root, { model: 'from-config', baseUrl: base });
    const keys = { ...env(), ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k' };

    const a = await cli(['check', root, '--ai', '--only', 'code', '--json'], { env: keys });
    const b = await cli(['check', root, '--ai', '--only', 'code', '--json', '--model', 'from-flag'], { env: keys });
    const c = await cli(['check', root, '--ai', '--only', 'code', '--json', '--provider', 'openai', '--model', 'other-vendor', '--base-url', base], { env: keys });
    assert.deepEqual(models, ['/v1/messages from-config', '/v1/messages from-flag', '/chat/completions other-vendor']);

    for (const run of [a, b, c]) JSON.parse(run.stdout); // stdout stays pure JSON
    assert.match(a.stderr, /Reading the project/);
    assert.match(a.stderr, /Scanning 3 source files with \d+ rules/);
    assert.match(b.stderr, /AI scan: 1 package with from-flag/);
    assert.match(c.stderr, /model is reading acme-sdk|acme-sdk done/);

    const quiet = await cli(['check', root, '--offline', '--quiet']);
    assert.equal(quiet.stderr, '');
  } finally {
    api.close();
  }
});
