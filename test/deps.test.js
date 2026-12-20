import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { runCheck } from '../src/check.js';
import { evaluatePackage } from '../src/checks/dependencies.js';
import { runFix } from '../src/fix/index.js';
import { config, project, read } from './helpers.js';

const doc = (latest, versions) => ({
  'dist-tags': { latest },
  versions: Object.fromEntries(Object.entries(versions).map(([v, deprecated]) => [v, deprecated ? { deprecated } : {}])),
});
const REGISTRY = {
  oldlib: doc('2.1.0', { '1.0.0': 'broken, upgrade', '1.0.5': null, '1.2.0': null, '2.0.0': null, '2.1.0': null, '3.0.0-beta.1': null }),
  deadlib: doc('1.1.0', { '1.0.0': 'no longer maintained, use newlib', '1.1.0': 'no longer maintained, use newlib' }),
  jumplib: doc('4.0.0', { '2.0.0': 'unsupported', '4.0.0': null }),
  behind: doc('5.2.0', { '3.1.0': null, '4.0.0': null, '5.2.0': null }),
  fine: doc('1.4.0', { '1.3.0': null, '1.4.0': null }),
  '@scope/pkg': doc('1.0.1', { '1.0.0': 'bad publish', '1.0.1': null }),
};

let server;
let url;
before(async () => {
  server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1));
    if (!REGISTRY[name]) return res.writeHead(404).end('{}');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(REGISTRY[name]));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const evaluate = (name, spec, installed) =>
  evaluatePackage({ name, spec, section: 'dependencies', installed, doc: REGISTRY[name], config: config(), line: 1 });

test('deprecated version with a compatible release is a safe fix', () => {
  const f = evaluate('oldlib', '^1.0.0', '1.0.0');
  assert.equal(f.rule, 'deps/deprecated');
  assert.equal(f.severity, 'warn');
  assert.deepEqual(f.fix, { kind: 'dep', level: 'safe', name: 'oldlib', section: 'dependencies', from: '^1.0.0', to: '^1.2.0', version: '1.2.0' });
  assert.equal(evaluate('oldlib', '1.0.0', null).fix.to, '1.2.0', 'exact pins stay exact');
  assert.equal(evaluate('oldlib', '~1.0.0', '1.0.0').fix.to, '~1.2.0');
});

test('deprecated with only a newer major is a major fix; abandoned packages have none', () => {
  const jump = evaluate('jumplib', '^2.0.0', '2.0.0');
  assert.equal(jump.fix.level, 'major');
  assert.equal(jump.fix.to, '^4.0.0');
  const dead = evaluate('deadlib', '^1.0.0', '1.0.0');
  assert.equal(dead.fix, null);
  assert.equal(dead.severity, 'error');
});

test('healthy packages: majors behind is info, in-range is silent', () => {
  const f = evaluate('behind', '^3.1.0', '3.1.0');
  assert.equal(f.rule, 'deps/major-behind');
  assert.equal(f.severity, 'info');
  assert.match(f.message, /2 major versions behind \(latest 5\.2\.0\)/);
  assert.equal(evaluate('fine', '^1.3.0', '1.3.0'), null);
  assert.equal(evaluate('oldlib', '^1.0.0', '1.0.5').rule, 'deps/major-behind', 'prereleases are not "latest"');
});

test('check + fix against a registry', async () => {
  const cfg = config({ deps: { registry: url } });
  const root = project({
    'package.json': {
      name: 'x',
      dependencies: { oldlib: '^1.0.0', deadlib: '^1.0.0', fine: '^1.3.0', '@scope/pkg': '1.0.0', local: 'file:../local', missing: '^1.0.0' },
      devDependencies: { jumplib: '^2.0.0', behind: '^3.1.0' },
    },
    'package-lock.json': { lockfileVersion: 3, packages: { 'node_modules/oldlib': { version: '1.0.0' } } },
  });
  const res = await runCheck(root, cfg, { only: ['deps'] });
  assert.deepEqual(
    res.findings.map((f) => `${f.package} ${f.rule} ${f.fix?.level ?? '-'}`).sort(),
    ['@scope/pkg deps/deprecated safe', 'behind deps/major-behind major', 'deadlib deps/deprecated -', 'jumplib deps/deprecated major', 'oldlib deps/deprecated safe'],
  );
  assert.equal(res.findings.find((f) => f.package === 'oldlib').line, 4);

  const dry = await runFix(root, cfg, { only: ['deps'], dryRun: true });
  assert.equal(dry.wouldFix.length, 2);
  assert.equal(JSON.parse(read(root, 'package.json')).dependencies.oldlib, '^1.0.0', 'dry run changes nothing');

  const fixed = await runFix(root, cfg, { only: ['deps'], noInstall: true });
  const pkg = JSON.parse(read(root, 'package.json'));
  assert.equal(pkg.dependencies.oldlib, '^1.2.0');
  assert.equal(pkg.dependencies['@scope/pkg'], '1.0.1');
  assert.equal(pkg.devDependencies.jumplib, '^2.0.0', 'majors need --major');
  assert.equal(fixed.fixed.length, 2);

  await runFix(root, cfg, { only: ['deps'], noInstall: true, major: true });
  const after = JSON.parse(read(root, 'package.json'));
  assert.equal(after.devDependencies.jumplib, '^4.0.0');
  assert.equal(after.devDependencies.behind, '^5.2.0');
});

test('unreachable registry degrades to a note', async () => {
  const root = project({ 'package.json': { name: 'x', dependencies: { oldlib: '^1.0.0' } } });
  const res = await runCheck(root, config({ deps: { registry: 'http://127.0.0.1:1' } }), { only: ['deps'] });
  assert.equal(res.findings.length, 0);
  assert.match(res.notes[0], /Could not reach the npm registry/);
});

test('runtime: end-of-life Node.js versions', async () => {
  const root = project({ 'package.json': { name: 'x', engines: { node: '>=18' } }, '.nvmrc': 'v22.11.0\n', '.node-version': '20\n' });
  const at = (now) => runCheck(root, config(), { offline: true, only: ['runtime'], now: new Date(now) });
  const early = await at('2025-03-10');
  assert.deepEqual(early.findings.map((f) => `${f.file} ${f.severity}`), ['package.json warn']);
  const late = await at('2026-12-14');
  assert.deepEqual(late.findings.map((f) => `${f.file} ${f.severity}`).sort(), ['.node-version error', 'package.json error']);
});
