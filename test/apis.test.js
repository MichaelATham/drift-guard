import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCheck } from '../src/check.js';
import { findUsages, surface } from '../src/checks/apis.js';
import { runFix } from '../src/fix/index.js';
import { cli, config, project, read, rules } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';

const spec = (version, paths) => ({ openapi: '3.0.3', info: { title: 'Billing', version }, servers: [{ url: 'https://api.billing.test/v2/' }], paths });
const V1 = spec('1.0.0', {
  '/invoices': { get: {}, post: { requestBody: { required: true } } },
  '/invoices/{id}': { get: {}, delete: {} },
  '/invoices/{id}/pdf': { get: {} },
  '/charges': { post: { parameters: [{ name: 'amount', in: 'query', required: true }] } },
  '/unused': { get: {} },
});
const V2 = spec('2.0.0', {
  '/invoices': { get: {}, post: { requestBody: { required: true } } },
  '/invoices/{id}': { get: { deprecated: true, 'x-sunset': '2020-01-01' }, delete: {} },
  '/charges': {
    post: { parameters: [{ name: 'amount', in: 'query', required: true }, { $ref: '#/components/parameters/Key' }] },
  },
});
V2.components = { parameters: { Key: { name: 'Idempotency-Key', in: 'header', required: true } } };

const CODE = [
  "const BASE = 'https://api.billing.test/v2';",
  'export const list = () => fetch(`${BASE}/invoices`);',
  'export const one = (id) => fetch(`${BASE}/invoices/${id}`);',
  "export const remove = (id) => fetch(`${BASE}/invoices/${id}`, { method: 'DELETE' });",
  'export const pdf = (id) => client.get(`/invoices/${id}/pdf?download=1`);',
  "export const charge = (body) => client.post('https://api.billing.test/v2/charges', body);",
  "export const elsewhere = () => fetch('https://other.test/invoices/1/pdf');",
  '',
].join('\n');

test('surface: reduces OpenAPI 3 and Swagger 2 documents', () => {
  const s = surface(V2);
  assert.deepEqual(s.servers, ['https://api.billing.test/v2']);
  assert.deepEqual(s.operations['POST /charges'].required, ['header:Idempotency-Key', 'query:amount']);
  assert.deepEqual(s.operations['POST /invoices'].required, ['body']);
  assert.equal(s.operations['GET /invoices/{id}'].deprecated, true);
  const swagger = surface({ swagger: '2.0', host: 'api.old.test', basePath: '/v1', schemes: ['https'], paths: { '/a': { get: {} } } });
  assert.deepEqual(swagger.servers, ['https://api.old.test/v1']);
});

test('findUsages: prefers literal routes and needs evidence for relative paths', () => {
  const routes = ['/pets/{id}', '/pets/mine'];
  const strings = [
    { file: 'a.js', line: 1, text: 'https://x.test/pets/mine', method: 'GET' },
    { file: 'a.js', line: 2, text: '{}/pets/{}', method: null },
    { file: 'b.js', line: 1, text: '/pets/7', method: 'GET' },
    { file: 'src/client/c.js', line: 1, text: '/pets/7', method: 'GET' },
  ];
  const usages = findUsages(strings, { baseUrls: ['https://x.test'], clients: ['src/client/**'], routes });
  assert.deepEqual(usages.map((u) => `${u.file}:${u.line} ${u.route}`), ['a.js:1 /pets/mine', 'a.js:2 /pets/{id}', 'src/client/c.js:1 /pets/{id}']);
});

test('API drift: removed, deprecated and newly-required against a baseline', async () => {
  const root = project({ 'spec.json': V1, 'src/billing.js': CODE, 'drift.config.json': { apis: [{ name: 'Billing', spec: 'spec.json' }] } });
  const cfg = config({ apis: [{ name: 'Billing', spec: 'spec.json' }] });

  const first = await runCheck(root, cfg, { offline: true });
  assert.equal(first.findings.length, 0);
  assert.match(first.notes.join(' '), /no baseline yet/);

  assert.equal(cli(['snapshot', root]).status, 0);
  assert.ok(JSON.parse(read(root, '.drift/apis/billing.json')).operations['GET /unused']);
  const clean = await runCheck(root, cfg, { offline: true });
  assert.equal(clean.findings.length, 0);
  assert.doesNotMatch(clean.notes.join(' '), /baseline/);

  fs.writeFileSync(path.join(root, 'spec.json'), JSON.stringify(V2));
  const res = await runCheck(root, cfg, { offline: true });
  assert.deepEqual(
    res.findings.map((f) => `${f.line} ${f.rule} ${f.severity}`),
    ['3 api/operation-deprecated error', '5 api/operation-removed error', '6 api/required-param-added warn'],
  );
  assert.match(res.findings[2].message, /POST \/charges now requires header:Idempotency-Key \(spec 1\.0\.0 → 2\.0\.0\)/);
  assert.equal(res.pendingSnapshots.length, 0, 'a baseline with open findings is not auto-accepted');
});

test('API changes that touch nothing we call are accepted into the baseline by fix', async () => {
  const cfg = config({ apis: [{ name: 'Billing', spec: 'spec.json' }] });
  const root = project({ 'spec.json': V1, 'src/billing.js': 'export const list = () => fetch("https://api.billing.test/v2/invoices");\n' });
  await runFix(root, cfg, { offline: true });
  assert.equal(JSON.parse(read(root, '.drift/apis/billing.json')).version, '1.0.0');
  fs.writeFileSync(path.join(root, 'spec.json'), JSON.stringify(V2));
  const res = await runFix(root, cfg, { offline: true });
  assert.deepEqual(res.snapshots.map((s) => s.isNew), [false]);
  assert.equal(JSON.parse(read(root, '.drift/apis/billing.json')).version, '2.0.0');
  assert.deepEqual(rules(res.remaining), []);
});
