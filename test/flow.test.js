import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { runFix } from '../src/fix/index.js';
import { cli, config, git, project, read } from './helpers.js';

const SOURCE = "const util = require('util');\nconst url = require('url');\nmodule.exports = (x) => (util.isArray(x) ? url.parse(x[0]) : new Buffer('x'));\n";
const OFF = { offline: true, only: ['code'] };

test('fix rolls everything back when the project tests fail afterwards', async () => {
  const root = project({ 'package.json': { name: 'x', scripts: { test: 'node -e "process.exit(1)"' } }, 'a.js': SOURCE });
  const res = await runFix(root, config(), OFF);
  assert.equal(res.reverted, true);
  assert.equal(res.verify.ok, false);
  assert.equal(read(root, 'a.js'), SOURCE);
  assert.equal(res.remaining.length, 3);
});

test('fix keeps changes when the project tests pass, and reports what is left', async () => {
  const root = project({ 'package.json': { name: 'x', scripts: { test: 'node -e "require(\'./a.js\')"' } }, 'a.js': SOURCE });
  const res = await runFix(root, config(), OFF);
  assert.equal(res.reverted, false);
  assert.deepEqual(res.verify, { ran: true, ok: true, command: 'npm test', output: res.verify.output });
  assert.match(read(root, 'a.js'), /Array\.isArray\(x\) \? url\.parse\(x\[0\]\) : Buffer\.from\('x'\)/);
  assert.deepEqual(res.remaining.map((f) => f.rule), ['node/url-parse']);
});

test('agent command receives the leftovers; its work is verified and can be rolled back', async () => {
  const fixer = (root) => {
    const file = path.join(root, 'fixer.cjs');
    fs.writeFileSync(
      file,
      "const fs=require('fs');const task=fs.readFileSync(0,'utf8');const list=JSON.parse(fs.readFileSync(process.env.DRIFT_FINDINGS_FILE,'utf8'));" +
        "if(!task.includes('node/url-parse')||list.length!==1)process.exit(3);" +
        "fs.writeFileSync('a.js',fs.readFileSync('a.js','utf8').replace('url.parse(x[0])','new URL(x[0])'));",
    );
    return `node ${JSON.stringify(file)}`;
  };
  const ignore = { paths: ['fixer.cjs'] };

  const good = project({ 'package.json': { name: 'x', scripts: { test: 'node -e "require(\'./a.js\')"' } }, 'a.js': SOURCE });
  const res = await runFix(good, config({ ignore }), { ...OFF, agent: fixer(good) });
  assert.equal(res.agent.ok, true);
  assert.deepEqual([res.agent.attempted, res.agent.resolved, res.agent.reverted], [1, 1, false]);
  assert.match(read(good, 'a.js'), /new URL\(x\[0\]\)/);
  assert.equal(res.remaining.length, 0);

  // Tests pass after the mechanical fix but fail once the agent has edited the file.
  const bad = project({
    'package.json': { name: 'x', scripts: { test: 'node -e "if(require(\'fs\').readFileSync(\'a.js\',\'utf8\').includes(\'new URL\'))process.exit(1)"' } },
    'a.js': SOURCE,
  });
  const res2 = await runFix(bad, config({ ignore }), { ...OFF, agent: fixer(bad) });
  assert.equal(res2.agent.reverted, true);
  assert.match(read(bad, 'a.js'), /Array\.isArray\(x\) \? url\.parse\(x\[0\]\)/, 'mechanical fixes stay, agent edit is undone');
  assert.deepEqual(res2.remaining.map((f) => f.rule), ['node/url-parse']);
});

test('cli: exit codes, --json, --fail-on, init', () => {
  const root = project({ 'a.js': SOURCE });
  const check = cli(['check', root, '--offline']);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /3 problems in 1 file {4}▲ 3 warnings/);
  assert.match(check.stdout, /■ Fixable now \(2\)/);
  assert.match(check.stdout, /■ Needs you \(1\)/);
  assert.match(check.stdout, /drift fix\s+apply the 2 fixes marked "Fixable now"/);
  assert.match(check.stdout, /- module\.exports = \(x\) => \(util\.isArray\(x\)/);
  assert.match(check.stdout, /\+ module\.exports = \(x\) => \(Array\.isArray\(x\)/);
  assert.equal(cli([root, '--offline', '--fail-on', 'error']).status, 0, 'check is the default command');

  const json = JSON.parse(cli(['check', root, '--offline', '--json']).stdout);
  assert.equal(json.findings.length, 3);
  assert.ok(json.findings.every((f) => f.id && f.rule && f.file === 'a.js'));

  assert.equal(cli(['fix', root, '--offline', '--dry-run']).status, 1);
  assert.equal(read(root, 'a.js'), SOURCE);
  assert.equal(cli(['fix', root, '--offline', '--fail-on', 'error']).status, 0);
  assert.equal(cli(['check', root, '--bogus']).status, 2);

  const init = cli(['init', root, '--ci']);
  assert.match(init.stdout, /created drift\.config\.json\ncreated \.github\/workflows\/drift\.yml\ncreated \.github\/workflows\/drift-check\.yml/);
  assert.match(read(root, '.github/workflows/drift-check.yml'), /npx --yes @michaelatham\/driftguard check --no-ai/);
  assert.match(read(root, '.github/workflows/drift.yml'), /npx --yes @michaelatham\/driftguard pr/);
  assert.match(cli(['init', root]).stdout, /exists  drift\.config\.json/);

  // Inside GitHub Actions the same command also annotates the diff and writes the job summary.
  const gh = project({ 'a.js': SOURCE });
  const summary = `${gh}/summary.md`;
  const actions = cli(['check', gh, '--offline'], { env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary } });
  assert.match(actions.stdout, /^::warning file=a\.js,line=3,col=\d+,title=node\/util-is::util\.isArray\(\) is deprecated/m);
  assert.match(read(gh, 'summary.md'), /\| warning \| `a\.js:3` \|/);

  const clean = project({ 'ok.js': 'export const a = 1;\n' });
  const ok = cli(['check', clean, '--offline']);
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /No drift found/);
});

test('pr: one branch per group, pushed, pull request opened, base branch left untouched', () => {
  const root = project({
    'package.json': { name: 'x', scripts: { test: 'node -e "require(\'./a.js\')"' } },
    'a.js': SOURCE,
    'b.js': "export const region = 'us-east-old';\n",
    'drift.config.json': {
      rules: [{ id: 'acme/region', kind: 'string', values: ['us-east-old'], replaceWith: 'us-east-1', message: 'region {match} was renamed' }],
      pr: { labels: [] },
    },
  });
  const remote = project({});
  git(remote, 'init', '-q', '--bare');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  git(root, 'remote', 'add', 'origin', remote);
  git(root, 'push', '-q', 'origin', 'main');

  // A stand-in for the GitHub CLI that records how it was called.
  const bin = project({});
  const log = path.join(bin, 'gh.log');
  fs.writeFileSync(
    path.join(bin, 'gh'),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "gh version 0.0.0"; exit 0; fi\nif [ "$1 $2" = "pr list" ]; then echo "[]"; exit 0; fi\necho "$@" >> ${JSON.stringify(log)}\necho "https://github.com/acme/x/pull/$(wc -l < ${JSON.stringify(log)} | tr -d ' ')"\n`,
    { mode: 0o755 },
  );
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}` };

  const dry = cli(['pr', root, '--offline', '--dry-run'], { env });
  assert.match(dry.stdout, /drift\/acme {2}would open[\s\S]*drift\/node {2}would open/);
  assert.equal(git(root, 'branch', '--list', 'drift/*'), '');

  const res = cli(['pr', root, '--offline', '--json'], { env });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(
    out.outcomes.map((o) => [o.branch, o.status, o.url, o.files]),
    [
      ['drift/acme', 'opened', 'https://github.com/acme/x/pull/1', ['b.js']],
      ['drift/node', 'opened', 'https://github.com/acme/x/pull/2', ['a.js']],
    ],
  );
  assert.deepEqual(out.unhandled.map((f) => f.rule), ['node/url-parse']);

  assert.equal(git(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(read(root, 'a.js'), SOURCE, 'base branch is unchanged');
  assert.match(git(remote, 'show', 'drift/node:a.js'), /Array\.isArray\(x\).*Buffer\.from\('x'\)/);
  assert.match(git(remote, 'show', 'drift/node:b.js'), /us-east-old/, 'branches are independent');
  assert.match(git(remote, 'show', 'drift/acme:b.js'), /us-east-1/);
  assert.match(git(remote, 'log', '-1', '--format=%s', 'drift/node'), /^drift: replace deprecated Node\.js APIs \(2\)$/);
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /pr create --base main --head drift\/node --title drift: replace deprecated Node\.js APIs \(2\) --body-file /);

  const again = JSON.parse(cli(['pr', root, '--offline', '--json'], { env }).stdout);
  assert.deepEqual(again.outcomes.map((o) => o.status), ['exists', 'exists'], 'rerunning does not duplicate pull requests');
});

test('pr: refuses a dirty tree and discards branches that fail verification', () => {
  const root = project({ 'package.json': { name: 'x', scripts: { test: 'node -e "process.exit(1)"' } }, 'a.js': SOURCE });
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  const dirty = cli(['pr', root, '--offline']);
  assert.equal(dirty.status, 2);
  assert.match(dirty.stderr, /uncommitted changes/);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');

  const res = cli(['pr', root, '--offline']);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /your tests failed \(npm test\), so the branch was discarded/);
  assert.equal(git(root, 'branch', '--list', 'drift/*'), '');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(read(root, 'a.js'), SOURCE);
});

