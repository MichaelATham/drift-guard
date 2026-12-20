import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCheck } from '../src/check.js';
import { runFix } from '../src/fix/index.js';
import { config, project, read, rules } from './helpers.js';

const OFF = { offline: true, only: ['code'] };

test('node pack: detects and fixes deprecated built-ins', async () => {
  const root = project({
    'a.js': [
      "const util = require('util');",
      "const fs = require('node:fs');",
      "const { parse } = require('url');",
      "const a = new Buffer('x');",
      'const b = Buffer(8);',
      'const c = new Buffer(input);',
      'if (!util.isString(a) && util.isArray(b)) util._extend({}, c);',
      "fs.rmdir(dir, { recursive: true }, done);",
      'fs.rmdir(dir, done);',
      'parse(link);',
      'util.isDate(d);',
      '',
    ].join('\n'),
  });
  const before = await runCheck(root, config(), OFF);
  assert.deepEqual(rules(before.findings), [
    'node/fs-rmdir-recursive',
    'node/new-buffer',
    'node/new-buffer',
    'node/new-buffer',
    'node/url-parse',
    'node/util-extend',
    'node/util-is',
    'node/util-is',
    'node/util-is',
  ]);

  const res = await runFix(root, config(), OFF);
  const out = read(root, 'a.js');
  assert.match(out, /const a = Buffer\.from\('x'\);/);
  assert.match(out, /const b = Buffer\.alloc\(8\);/);
  assert.match(out, /const c = new Buffer\(input\);/, 'ambiguous argument is left alone');
  assert.match(out, /if \(!\(typeof a === 'string'\) && Array\.isArray\(b\)\) Object\.assign\(\{\}, c\);/);
  assert.match(out, /fs\.rm\(dir, \{ recursive: true \}, done\);/);
  assert.match(out, /fs\.rmdir\(dir, done\);/);
  assert.match(out, /util\.types\.isDate\(d\);/);
  assert.equal(res.fixed.length, 7);
  assert.deepEqual(rules(res.remaining), ['node/new-buffer', 'node/url-parse']);
});

test('nested fixes converge over several passes', async () => {
  const root = project({ 'a.mjs': "import util from 'node:util';\nexport const ok = util.isString(new Buffer('a'));\n" });
  const res = await runFix(root, config(), OFF);
  assert.equal(read(root, 'a.mjs').split('\n')[1], "export const ok = (typeof Buffer.from('a') === 'string');");
  assert.equal(res.remaining.length, 0);
});

test('provider pack and custom declarative rules', async () => {
  const root = project({
    'ai.ts': "export const model: string = 'text-davinci-003';\nexport const other = \"claude-2.1\";\nconst u = `https://api.acme.test/v1/things/${id}.json`;\nconst soon = 'claude-opus-4-5';\n",
    'legacy.ts': "import { old } from 'acme-sdk';\nimport acme from 'acme-sdk';\nold();\nacme.legacyCall(1);\nexport const region = 'us-east-old';\n",
  });
  const cfg = config({
    rules: [
      { id: 'acme/old', kind: 'call', module: 'acme-sdk', export: 'old', replaceCallee: 'fresh', message: 'acme old() is deprecated' },
      { id: 'acme/legacy-call', kind: 'call', module: 'acme-sdk', export: 'legacyCall', message: 'legacyCall is going away', sunset: '2020-01-01' },
      { id: 'acme/region', kind: 'string', values: ['us-east-old'], replaceWith: 'us-east-1', message: 'region {match} was renamed' },
      { id: 'acme/v1-url', kind: 'string', pattern: 'api\\.acme\\.test/v1/', message: 'acme v1 API is deprecated' },
      { id: 'acme/sdk', kind: 'import', module: 'acme-sdk', severity: 'info', message: 'acme-sdk is in maintenance mode' },
    ],
  });
  const before = await runCheck(root, cfg, { ...OFF, now: new Date('2026-12-14') });
  assert.deepEqual(rules(before.findings), [
    'acme/legacy-call',
    'acme/old',
    'acme/region',
    'acme/sdk',
    'acme/sdk',
    'acme/v1-url',
    'anthropic/model-retirement',
    'anthropic/model-retirement',
    'openai/model-shutdown',
  ]);
  const models = Object.fromEntries(before.findings.filter((f) => /model/.test(f.rule)).map((f) => [f.message, f.severity]));
  assert.deepEqual(models, {
    'OpenAI model "text-davinci-003" stopped working on 2024-01-04': 'error',
    'Anthropic model "claude-2.1" stopped working on 2025-07-21': 'error',
    'Anthropic model "claude-opus-4-5" stops working on 2027-01-22': 'warn',
  });
  assert.equal(before.findings.find((f) => f.rule === 'acme/legacy-call').severity, 'error', 'a passed sunset escalates to error');
  assert.equal(before.findings.find((f) => f.rule === 'acme/region').message, 'region us-east-old was renamed');

  await runFix(root, cfg, OFF);
  const out = read(root, 'legacy.ts');
  assert.match(out, /^fresh\(\);$/m);
  assert.match(out, /region = 'us-east-1'/);
  assert.match(read(root, 'ai.ts'), /text-davinci-003/, 'model ids are never rewritten automatically');
});

test('type-aware: flags @deprecated symbols from dependencies, not from the project', async () => {
  const root = project({
    'node_modules/legacy-lib/package.json': { name: 'legacy-lib', version: '1.0.0', types: 'index.d.ts' },
    'node_modules/legacy-lib/index.d.ts': [
      '/** @deprecated Use `modern()` instead. */',
      'export function ancient(x: number): number;',
      'export function modern(x: number): number;',
      'export function mixed(x: string): string;',
      '/** @deprecated Pass a string. */',
      'export function mixed(x: number): string;',
      'export interface Options {',
      '  /** @deprecated use `timeoutMs` */',
      '  timeout?: number;',
      '  timeoutMs?: number;',
      '}',
      'export function configure(o: Options): Options;',
      '',
    ].join('\n'),
    'src/app.ts': [
      "import { ancient, modern, mixed, configure } from 'legacy-lib';",
      '/** @deprecated ours, not drift */',
      'function mine() {}',
      'mine();',
      'ancient(1);',
      'modern(2);',
      "mixed('ok');",
      'mixed(3);',
      'const o = configure({});',
      'console.log(o.timeout, o.timeoutMs);',
      '',
    ].join('\n'),
    'src/cjs.js': "const lib = require('legacy-lib');\nlib.ancient(1);\nlib.modern(1);\n",
  });
  const res = await runCheck(root, config(), OFF);
  const typed = res.findings.filter((f) => f.rule === 'types/deprecated');
  assert.deepEqual(
    typed.map((f) => `${f.file}:${f.line}`),
    ['src/app.ts:5', 'src/app.ts:8', 'src/app.ts:10', 'src/cjs.js:2'],
  );
  assert.match(typed[0].message, /`ancient` from legacy-lib is marked @deprecated: Use `modern\(\)` instead\./);
  assert.equal(typed[0].package, 'legacy-lib');

  const without = await runCheck(root, config(), { ...OFF, types: false });
  assert.equal(without.findings.length, 0);
});

test('ignore comments, ignore.rules and ignore.paths', async () => {
  const files = {
    'a.js': "// drift-ignore-next-line node/new-buffer\nconst a = new Buffer('x');\nconst b = new Buffer('y');\n// drift-ignore-next-line\nconst c = new Buffer('z');\n",
    'gen/b.js': "const d = new Buffer('x');\n",
    'c.js': "// drift-ignore-file\nconst e = new Buffer('x');\n",
  };
  const res = await runCheck(project(files), config({ ignore: { paths: ['gen'] } }), OFF);
  assert.deepEqual(res.findings.map((f) => `${f.file}:${f.line}`), ['a.js:3']);
  const none = await runCheck(project(files), config({ ignore: { rules: ['node/new-buffer'] } }), OFF);
  assert.equal(none.findings.length, 0);
});
