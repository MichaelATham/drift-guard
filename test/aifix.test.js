import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { aiFixable } from '../src/ai/fixer.js';
import { runFix } from '../src/fix/index.js';
import { cli, config, git, project, read } from './helpers.js';

/**
 * A stand-in model, as a command: it reads drift's fix prompt and answers with edits from a script.
 * `answer(problems)` maps the problems drift sent (parsed from the prompt) to the JSON the model returns.
 */
function standIn(root, answer) {
  const file = path.join(root, 'model.cjs');
  fs.writeFileSync(
    file,
    `const fs=require('fs');const p=fs.readFileSync(0,'utf8');fs.appendFileSync(${JSON.stringify(path.join(root, 'model.log'))},p.includes('<problem id=')?'fix\\n':'other\\n');
     if(!p.includes('<problem id=')){process.stdout.write('[]');process.exit(0);}
     const problems=[...p.matchAll(/<problem id="(\\d+)">\\n\\[\\d+\\] ([^:]+):(\\d+)  \\(([^)]+)\\)/g)].map(m=>({id:+m[1],file:m[2],line:+m[3],rule:m[4]}));
     process.stdout.write('Here are the edits:\\n'+JSON.stringify((${answer.toString()})(problems)));`,
  );
  return `node ${JSON.stringify(file)}`;
}

const SRC = "const url = require('url');\nconst fs = require('fs');\nexports.host = (link) => url.parse(link).host;\nexports.has = (p, cb) => fs.exists(p, cb);\n";

test('which problems the AI fixer takes on', () => {
  assert.equal(aiFixable({ rule: 'node/url-parse', severity: 'warn', file: 'a.js', line: 3 }), true);
  assert.equal(aiFixable({ rule: 'node/new-buffer', severity: 'warn', file: 'a.js', line: 3, fix: { kind: 'edit' } }), false, 'mechanical fixes stay mechanical');
  assert.equal(aiFixable({ rule: 'deps/deprecated', severity: 'error', file: 'package.json', line: 3 }), false);
  assert.equal(aiFixable({ rule: 'openai/model-shutdown', severity: 'error', file: 'a.js', line: 3, noAutoFix: true }), false, 'retired model ids stay with you');
  assert.equal(aiFixable({ rule: 'deps/major-behind', severity: 'info', file: 'a.js', line: 3 }), false);
});

test('drift fix: AI fixes are applied only if they match the file exactly, kept only if tests pass', async () => {
  const root = project({ 'package.json': { name: 'x', scripts: { test: 'node -e "require(\'./a.js\')"' } }, 'a.js': SRC });
  const command = standIn(root, (problems) =>
    problems.map((p) =>
      p.rule === 'node/url-parse'
        ? { problem: p.id, file: p.file, find: 'url.parse(link).host', replace: 'new URL(link).host' }
        : { problem: p.id, file: p.file, find: 'this text is not in the file', replace: 'x' },
    ),
  );
  const cfg = config({ ai: { ...config().ai, command }, ignore: { paths: ['model.cjs'] } });
  const res = await runFix(root, cfg, { offline: false, only: ['code'], ai: true });
  assert.equal(res.ai.attempted, 2);
  assert.equal(res.ai.resolved, 1);
  assert.deepEqual(res.ai.changes.map((ch) => [ch.file, ch.line, ch.before, ch.after]), [['a.js', 3, 'url.parse(link).host', 'new URL(link).host']]);
  assert.match(read(root, 'a.js'), /exports\.host = \(link\) => new URL\(link\)\.host;/);
  assert.match(read(root, 'a.js'), /fs\.exists\(p, cb\)/, 'the edit that did not match was refused');
  const left = res.remaining.find((f) => f.rule === 'node/fs-exists');
  assert.equal(left.aiTried, true);
  assert.match(left.detail, /^AI looked at this and skipped it: the model's edit didn't match the code\./);
});

test('drift fix: an AI fix that breaks the tests is undone; edits outside the batch are refused', async () => {
  const root = project({
    'package.json': { name: 'x', scripts: { test: 'node check.cjs' } },
    'check.cjs': "if (require('fs').readFileSync('a.js','utf8').includes('BROKEN')) { console.error('Error: AI broke it'); process.exit(1); }\n",
    'a.js': SRC,
    'other.js': 'module.exports = 1;\n',
  });
  const command = standIn(root, (problems) => [
    ...problems.map((p) => ({ problem: p.id, file: p.file, find: 'url.parse(link).host', replace: 'BROKEN' })),
    { problem: 0, file: 'other.js', find: 'module.exports = 1;', replace: 'module.exports = 2;' },
  ]);
  const cfg = config({ ai: { ...config().ai, command }, ignore: { paths: ['model.cjs', 'check.cjs'] } });
  const res = await runFix(root, cfg, { only: ['code'], ai: true });
  assert.equal(res.ai.failedBatches, 1);
  assert.match(res.ai.failures[0].output, /Error: AI broke it/);
  assert.equal(read(root, 'a.js'), SRC);
  assert.equal(read(root, 'other.js'), 'module.exports = 1;\n');
  assert.ok(res.remaining.filter((f) => f.rule === 'node/url-parse').every((f) => /your tests failed with it/.test(f.detail)));
});

test('cli: AI is on when a model is configured; check shows "Fixable with AI"; --no-ai turns it off', () => {
  const root = project({ 'package.json': { name: 'x', scripts: { test: 'node -e "require(\'./a.js\')"' } }, 'a.js': SRC });
  const command = standIn(root, (problems) => problems.filter((p) => p.rule === 'node/url-parse').map((p) => ({ problem: p.id, file: p.file, find: 'url.parse(link).host', replace: 'new URL(link).host' })));
  fs.writeFileSync(path.join(root, 'drift.config.json'), JSON.stringify({ ai: { command }, ignore: { paths: ['model.cjs'] } }));

  const check = cli(['check', root, '--only', 'code']);
  assert.match(check.stdout, /■ Fixable with AI \(2\)\s+drift fix has the model write these, then runs your tests/);
  assert.match(check.stdout, /drift fix\s+have AI write the 2 fixes marked "Fixable with AI"/);

  const off = cli(['check', root, '--only', 'code', '--no-ai']);
  assert.match(off.stdout, /■ Needs you \(2\)/);
  assert.doesNotMatch(off.stdout, /Fixable with AI/);

  const fix = cli(['fix', root, '--only', 'code']);
  assert.match(fix.stdout, /✔ AI fixed 1 of 2 problems · your tests passed \(npm test\)/);
  assert.match(fix.stdout, /- exports\.host = \(link\) => url\.parse\(link\)\.host;|- url\.parse\(link\)\.host/);
  assert.match(fix.stdout, /\+ new URL\(link\)\.host/);
  assert.match(fix.stdout, /■ Needs you \(1\)[\s\S]*AI didn't find a safe fix/);
});

test('cli: without a key, AI is off and the report says what it would add', () => {
  const root = project({ 'a.js': SRC });
  const res = cli(['check', root, '--only', 'code']);
  assert.match(res.stdout, /■ Needs you \(2\)/);
  assert.match(res.stdout, /AI is off: no API key\. Run drift auth to turn it on, and drift will also read release notes for breaking changes and write fixes for the 2 of the problems marked "Needs you"|AI is off: no API key/);
});

test('pr: AI fixes become their own tested pull request', () => {
  const root = project({ 'package.json': { name: 'x', scripts: { test: 'node -e "require(\'./a.js\')"' } }, 'a.js': SRC });
  const command = standIn(root, (problems) => problems.map((p) => (p.rule === 'node/url-parse' ? { problem: p.id, file: p.file, find: 'url.parse(link).host', replace: 'new URL(link).host' } : { problem: p.id, skip: 'callback signature differs' })));
  fs.writeFileSync(path.join(root, 'drift.config.json'), JSON.stringify({ ai: { command }, ignore: { paths: ['model.cjs'] }, pr: { labels: [] } }));
  fs.writeFileSync(path.join(root, '.gitignore'), 'model.log\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@e.com');
  git(root, 'config', 'user.name', 'T');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  const out = JSON.parse(cli(['pr', root, '--only', 'code', '--no-push', '--json']).stdout);
  assert.deepEqual(out.outcomes.map((o) => [o.branch, o.title, o.status]), [['drift/ai', 'drift: fix 1 deprecation with AI', 'committed']]);
  assert.match(git(root, 'show', 'drift/ai:a.js'), /new URL\(link\)\.host/);
  assert.equal(read(root, 'a.js'), SRC, 'base branch untouched');
  assert.deepEqual(out.unhandled.map((f) => [f.rule, f.aiTried]), [['node/fs-exists', true]], 'what AI skipped is still to do');
  assert.match(out.unhandled[0].detail, /^AI looked at this and skipped it: callback signature differs\./);
});

test('AI fix answers are cached: the same problems in the same code cost one model call', async () => {
  const root = project({ 'a.js': SRC });
  const command = standIn(root, (problems) => problems.map((p) => ({ problem: p.id, skip: 'not sure' })));
  const cfg = config({ ai: { ...config().ai, command }, ignore: { paths: ['model.cjs'] }, verify: false });
  await runFix(root, cfg, { only: ['code'], ai: true });
  await runFix(root, cfg, { only: ['code'], ai: true });
  assert.equal(read(root, 'model.log').split('\n').filter((l) => l === 'fix').length, 1);
});
