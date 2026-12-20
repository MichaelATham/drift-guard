import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runFix } from '../src/fix/index.js';
import { cli, config, git, project, read } from './helpers.js';

const OFF = { offline: true, only: ['code'] };

/** A project with `files` modules, each holding `per` deprecated calls of a few kinds. */
function bigProject(files, per, extra = {}) {
  const out = {};
  for (let i = 0; i < files; i++) {
    const lines = ["const util = require('util');", "const url = require('url');"];
    for (let j = 0; j < per; j++) lines.push(j % 3 === 0 ? `exports.b${j} = new Buffer('x${j}');` : j % 3 === 1 ? `exports.a${j} = util.isArray([${j}]);` : `exports.p${j} = () => url.parse('http://h/${j}');`);
    out[`src/${i % 2 ? 'web' : 'core'}/m${String(i).padStart(2, '0')}.js`] = `${lines.join('\n')}\n`;
  }
  return project({ ...out, ...extra });
}

function initRepo(root) {
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@e.com');
  git(root, 'config', 'user.name', 'T');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
}

test('baseline: CI fails only on new problems; fixed ones are counted', () => {
  const root = bigProject(4, 3);
  assert.equal(cli(['check', root, '--offline']).status, 1);

  const saved = cli(['baseline', root, '--offline']);
  assert.equal(saved.status, 0);
  assert.match(saved.stdout, /Saved 12 known problems to \.drift\/baseline\.json/);

  const clean = cli(['check', root, '--offline']);
  assert.equal(clean.status, 0, clean.stdout);
  assert.match(clean.stdout, /✔ No new drift/);
  assert.match(clean.stdout, /\+ 12 known problems from the baseline/);
  assert.match(clean.stdout, /drift fix\s+apply 8 safe fixes to known problems from the baseline/);

  // Editing above a known problem moves its line but doesn't make it new.
  const file = path.join(root, 'src/core/m00.js');
  fs.writeFileSync(file, `// a comment\n${fs.readFileSync(file, 'utf8')}exports.z = new Buffer('new');\n`);
  const fresh = cli(['check', root, '--offline']);
  assert.equal(fresh.status, 1);
  assert.match(fresh.stdout, /1 new problem in 1 file/);
  assert.match(fresh.stdout, /exports\.z = new Buffer\('new'\)/);
  assert.doesNotMatch(fresh.stdout, /new Buffer\('x0'\)/);

  // Fixing known problems is noticed, and --all shows everything again.
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace("exports.z = new Buffer('new');\n", '').replace("new Buffer('x0')", "Buffer.from('x0')"));
  const better = cli(['check', root, '--offline']);
  assert.equal(better.status, 0);
  assert.match(better.stdout, /✔ 1 baselined problem fixed since the baseline · run drift baseline to lock that in/);
  const all = cli(['check', root, '--offline', '--all', '--json']);
  assert.equal(JSON.parse(all.stdout).findings.length, 11);
});

test('summary view above 30 problems; --all, --rule and --path narrow it', () => {
  const root = bigProject(12, 4);
  const res = cli(['check', root, '--offline']);
  assert.match(res.stdout, /48 problems in 12 files/);
  assert.match(res.stdout, /■ Fixable now \(36\)/);
  assert.match(res.stdout, /▲ 24 {2}node\/new-buffer {2}12 files {2}e\.g\. src\/core\/m00\.js:3/);
  assert.match(res.stdout, /That's a summary of 48 findings\. To see more:/);
  assert.match(res.stdout, /drift --rule node\/new-buffer\s+one kind/);
  assert.doesNotMatch(res.stdout, /^\s+- /m, 'no before/after lines in the summary');

  const full = cli(['check', root, '--offline', '--all']);
  assert.match(full.stdout, /- exports\.b0 = new Buffer\('x0'\);/);

  const one = JSON.parse(cli(['check', root, '--offline', '--json', '--rule', 'node/url-parse']).stdout).findings;
  assert.equal(one.length, 12);
  assert.ok(one.every((f) => f.rule === 'node/url-parse'));
  const folder = JSON.parse(cli(['check', root, '--offline', '--json', '--path', 'src/web']).stdout).findings;
  assert.equal(folder.length, 24);
  assert.ok(folder.every((f) => f.file.startsWith('src/web/')));

  cli(['fix', root, '--offline', '--rule', 'node/new-buffer']);
  assert.match(read(root, 'src/core/m00.js'), /Buffer\.from\('x0'\)/);
  assert.match(read(root, 'src/core/m00.js'), /util\.isArray/, 'other rules are left alone');
});

test('fix keeps the groups that pass and undoes only the one that breaks the tests', async () => {
  const root = project({
    'package.json': { name: 'x', scripts: { test: 'node check.cjs' } },
    // The tests break only if the region rename lands.
    'check.cjs': "if (require('fs').readFileSync('b.js', 'utf8').includes('us-east-1')) { console.error('Error: region us-east-1 is not allowed'); process.exit(1); }\n",
    'a.js': "const util = require('util');\nmodule.exports = util.isArray([]) && new Buffer('x');\n",
    'b.js': "module.exports = 'us-east-old';\n",
  });
  const cfg = config({ rules: [{ id: 'acme/region', kind: 'string', values: ['us-east-old'], replaceWith: 'us-east-1' }], ignore: { paths: ['check.cjs'] } });
  const res = await runFix(root, cfg, OFF);
  assert.equal(res.reverted, false);
  assert.deepEqual(res.failedGroups.map((g) => [g.group, g.count]), [['acme', 1]]);
  assert.match(res.failedGroups[0].output, /region us-east-1 is not allowed/);
  assert.equal(res.fixed.length, 2);
  assert.match(read(root, 'a.js'), /Array\.isArray\(\[\]\) && Buffer\.from\('x'\)/);
  assert.equal(read(root, 'b.js'), "module.exports = 'us-east-old';\n");

  fs.writeFileSync(path.join(root, 'a.js'), "const util = require('util');\nmodule.exports = util.isArray([]) && new Buffer('x');\n");
  fs.writeFileSync(path.join(root, 'drift.config.json'), JSON.stringify({ rules: cfg.rules, ignore: cfg.ignore }));
  const text = cli(['fix', root, '--offline']).stdout;
  assert.match(text, /✔ Fixed 2 problems in 1 file · your tests passed/);
  assert.match(text, /✖ Undid the acme fixes \(1\) · your tests failed with them \(npm test\)/);
  assert.match(text, /Error: region us-east-1 is not allowed/);
  assert.match(text, /■ Needs you \(1\)[\s\S]*drift fix tried this and your tests failed/);
  assert.doesNotMatch(text, /■ Fixable now/);
});

test('pr: big groups are split into parts of at most maxFiles files; maxOpen holds the rest back', () => {
  const root = bigProject(5, 2, { 'drift.config.json': { pr: { maxFiles: 2, labels: [] } } });
  initRepo(root);
  const out = JSON.parse(cli(['pr', root, '--offline', '--no-push', '--json']).stdout);
  assert.deepEqual(out.outcomes.map((o) => [o.branch, o.title, o.status, o.files?.length]), [
    ['drift/node', 'drift: replace deprecated Node.js APIs (part 1 of 3)', 'committed', 2],
    ['drift/node-2', 'drift: replace deprecated Node.js APIs (part 2 of 3)', 'committed', 2],
    ['drift/node-3', 'drift: replace deprecated Node.js APIs (part 3 of 3)', 'committed', 1],
  ]);
  assert.equal(git(root, 'status', '--porcelain'), '');

  const capped = bigProject(5, 2, { 'drift.config.json': { pr: { maxFiles: 2, maxOpen: 1, labels: [] } } });
  initRepo(capped);
  const plan = JSON.parse(cli(['pr', capped, '--offline', '--dry-run', '--json'], { env: { PATH: `/nonexistent${path.delimiter}${process.env.PATH}` } }).stdout);
  assert.deepEqual(plan.outcomes.map((o) => o.status), ['planned', 'waiting', 'waiting']);
  const text = cli(['pr', capped, '--offline', '--dry-run']).stdout;
  assert.match(text, /… 2 more waiting/);
  assert.match(text, /drift\/node-2, drift\/node-3/);
});

test('agent: works in batches of files, each tested on its own', async () => {
  const root = project({
    'package.json': { name: 'x', scripts: { test: 'node check.cjs' } },
    'check.cjs': "if (require('fs').readFileSync('b.js', 'utf8').includes('BROKEN')) process.exit(1);\n",
    'a.js': "const url = require('url');\nmodule.exports = url.parse('http://a');\n",
    'b.js': "const url = require('url');\nmodule.exports = url.parse('http://b');\n",
    'fixer.cjs':
      "const fs=require('fs');const list=JSON.parse(fs.readFileSync(process.env.DRIFT_FINDINGS_FILE,'utf8'));" +
      "for(const f of new Set(list.map(x=>x.file))){const t=fs.readFileSync(f,'utf8').replace(\"url.parse('http://\",\"new URL('http://\");fs.writeFileSync(f,f==='b.js'?t+'// BROKEN\\n':t);}",
  });
  const cfg = config({ agent: { command: `node ${JSON.stringify(path.join(root, 'fixer.cjs'))}`, batchFiles: 1 }, ignore: { paths: ['fixer.cjs', 'check.cjs'] } });
  const res = await runFix(root, cfg, OFF);
  assert.deepEqual([res.agent.batches, res.agent.failedBatches, res.agent.resolved], [2, 1, 1]);
  assert.match(read(root, 'a.js'), /new URL\('http:\/\/a'\)/);
  assert.match(read(root, 'b.js'), /url\.parse\('http:\/\/b'\)/);
});
