import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runCheck } from './check.js';
import { loadSpec, surface, writeSnapshot } from './checks/apis.js';
import { loadConfig } from './config.js';
import { learnRules } from './ai/index.js';
import { SEVERITIES, isBlocking } from './findings.js';
import { runFix } from './fix/index.js';
import { runInit } from './init.js';
import { PROVIDERS, authStatus, displayPath, login, maskKey, readCredentials, removeCredentials } from './auth.js';
import { aiFixable } from './ai/fixer.js';
import { resolveProvider } from './ai/provider.js';
import { applyBaseline, readBaseline, writeBaseline } from './baseline.js';
import { runPr } from './pr.js';
import { createProgress, SILENT } from './progress.js';
import { briefOutput, formatCheck, formatFix, formatGithub, formatSections, formatSummary } from './report.js';
import { loadProject } from './project.js';
import { loadRules } from './rules/index.js';
import { c, plural } from './util.js';

const HELP = `drift — find and fix deprecated dependencies and API usage

Usage
  drift [check] [dir]     Report drift. Exits 1 when findings reach --fail-on. Changes nothing.
  drift fix [dir]         Apply safe fixes, run your tests, roll back if they fail.
  drift pr [dir]          Put each group of fixes on its own branch and open pull requests.
  drift snapshot [dir]    Record the current state of tracked API specs as the baseline.
  drift inventory [dir]   List the dependencies and external APIs the code uses.
  drift rules [dir]       List active rules.
  drift init [dir]        Write drift.config.json (--ci adds GitHub Actions workflows).
  drift auth              Save an API key for --ai (once). Also: drift auth status, drift auth logout
  drift baseline [dir]    Accept today's problems, so drift check fails only on new ones

Options
  --json                  Machine-readable output (check, fix, pr, inventory)
  --all                   Show every problem in full, including ones in the baseline
  --rule <ids>            Only these rules, e.g. --rule node or --rule node/new-buffer,deps
  --path <globs>          Only these files or folders, e.g. --path src/api
  --fail-on <level>       info | warn | error (default: warn, or "failOn" in config)
  --only <checks>         Comma-separated: deps,runtime,code,apis
  --offline               Skip anything that needs the network
  --no-types              Skip type-aware @deprecated detection (faster)
  --ai                    Insist on AI (asks for a key if none is saved). AI is on by default when a key is available
  --no-ai                 Run without AI: no model calls, no release-notes scan, no AI-written fixes
  --learn                 With --ai: save confirmed findings as rules in .drift/rules/learned.json
  --model <name>          Model for --ai, e.g. --model claude-sonnet-5-5 (overrides config)
  --provider <name>       anthropic | openai | command (default: whichever API key is set)
  --base-url <url>        Endpoint for an OpenAI-compatible provider
  -q, --quiet             No live progress, only the report
  --verbose               Keep every progress step on screen
  --major                 Also apply fixes that cross a major version
  --dry-run               Show what fix / pr would do
  --no-install            Don't run the package manager after dependency bumps
  --no-verify             Don't run tests after fixing
  --agent <command>       Hand findings without a mechanical fix to this command
  --base <branch>         Base branch for pr (default: current branch)
  --single                One pull request for everything
  --no-push               Create branches and commits locally only
  -h, --help / -v, --version
`;

const OPTIONS = {
  json: { type: 'boolean' },
  'fail-on': { type: 'string' },
  only: { type: 'string' },
  offline: { type: 'boolean' },
  'no-types': { type: 'boolean' },
  'no-ai': { type: 'boolean' },
  ai: { type: 'boolean' },
  learn: { type: 'boolean' },
  model: { type: 'string' },
  provider: { type: 'string' },
  'base-url': { type: 'string' },
  quiet: { type: 'boolean', short: 'q' },
  verbose: { type: 'boolean' },
  all: { type: 'boolean' },
  rule: { type: 'string' },
  path: { type: 'string' },
  major: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  'no-install': { type: 'boolean' },
  'no-verify': { type: 'boolean' },
  agent: { type: 'string' },
  base: { type: 'string' },
  single: { type: 'boolean' },
  'no-push': { type: 'boolean' },
  ci: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

const COMMANDS = new Set(['check', 'fix', 'pr', 'baseline', 'snapshot', 'inventory', 'rules', 'init', 'auth', 'help']);
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const print = (s) => process.stdout.write(`${s}\n`);
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export async function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  if (values.version) {
    print(VERSION);
    return 0;
  }
  const command = COMMANDS.has(positionals[0]) ? positionals.shift() : 'check';
  if (values.help || command === 'help') {
    print(HELP);
    return 0;
  }
  if (command === 'auth') return auth(positionals, values);
  if (positionals.length > 1) throw new Error(`unexpected argument "${positionals[1]}" (see drift --help)`);
  const root = path.resolve(positionals[0] ?? '.');
  if (!fs.existsSync(root)) throw new Error(`no such directory: ${root}`);
  const config = loadConfig(root);
  // Flags beat environment variables, which beat the config file.
  if (values.model) process.env.DRIFT_AI_MODEL = values.model;
  if (values.provider) process.env.DRIFT_AI_PROVIDER = values.provider;
  if (values['base-url']) config.ai.baseUrl = values['base-url'];

  const failOn = values['fail-on'] ?? config.failOn;
  if (!SEVERITIES.includes(failOn)) throw new Error(`--fail-on must be one of ${SEVERITIES.join(', ')}`);
  const only = values.only?.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = only?.find((o) => !['deps', 'runtime', 'code', 'apis'].includes(o));
  if (bad) throw new Error(`--only: unknown check "${bad}"`);
  const opts = {
    offline: values.offline,
    only,
    types: !values['no-types'],
    rules: values.rule?.split(',').map((r) => r.trim()).filter(Boolean),
    paths: values.path?.split(',').map((p) => p.trim().replace(/^\.\//, '')).filter(Boolean),
    // Progress goes to stderr, so the report on stdout (and --json) is unaffected.
    progress: values.quiet || !['check', 'fix', 'pr', 'baseline'].includes(command) ? SILENT : createProgress(process.stderr, { verbose: values.verbose }),
    major: values.major,
    dryRun: values['dry-run'],
    noInstall: values['no-install'],
    noVerify: values['no-verify'],
    agent: values.agent,
    base: values.base,
    single: values.single,
    noPush: values['no-push'],
  };
  // AI: on whenever a model is available, unless --no-ai or "ai": { "enabled": false }.
  // --ai insists (and asks for a key if needed); with neither, a terminal gets a one-time offer.
  const wantAi = values['no-ai'] || config.ai?.enabled === false ? 'off' : values.ai || values.learn ? 'required' : 'auto';
  let aiOff = null;
  opts.ai = false;
  if (wantAi === 'off') aiOff = 'disabled';
  else if (opts.offline) {
    aiOff = 'offline';
    if (wantAi === 'required') opts.aiNote = 'Offline: AI scan skipped.';
  }
  else if (['check', 'fix', 'pr'].includes(command)) {
    const tty = process.stdin.isTTY && process.stderr.isTTY && !values.json;
    try {
      opts.provider = resolveProvider(config);
      opts.ai = true;
    } catch (err) {
      if (err.code !== 'NO_MODEL') {
        // Set up but not usable (for example no model named): run without AI and say why, unless --ai insisted.
        if (wantAi === 'required') throw err;
        aiOff = 'misconfigured';
        opts.aiNote = `AI is off: ${err.message.replace(/^--ai: /, '')}`;
      }
      if (err.code === 'NO_MODEL' && wantAi === 'required' && !tty) throw err;
      if (err.code === 'NO_MODEL' && (wantAi === 'required' || (tty && !readCredentials().declined))) {
        const ok = await login({
          provider: values.provider,
          baseUrl: values['base-url'],
          inline: true,
          skippable: wantAi === 'auto',
          intro:
            wantAi === 'required'
              ? `  ${c.bold('drift --ai')} needs a model API key. Paste one once and drift remembers it.`
              : `  ${c.bold('drift works best with AI.')} It reads your dependencies' release notes for breaking changes\n  and writes fixes for what drift can't fix on its own, checked by your tests.`,
        });
        if (ok) {
          try {
            opts.provider = resolveProvider(config);
            opts.ai = true;
          } catch (again) {
            if (wantAi === 'required') throw again;
            aiOff = 'misconfigured';
            opts.aiNote = `AI is off: ${again.message.replace(/^--ai: /, '')}`;
          }
          process.stderr.write('\n');
        } else if (wantAi === 'required') return 2;
      }
      if (!opts.ai && !aiOff) aiOff = 'no-key';
    }
  }
  if (opts.progress !== SILENT) {
    const where = path.relative(process.cwd(), root) || path.basename(root);
    process.stderr.write(`${c.dim(`drift ${VERSION}`)}  ${{ check: 'checking', fix: 'fixing', pr: 'preparing pull requests for', baseline: 'recording a baseline for' }[command]} ${c.bold(where)}${opts.ai ? c.dim('  · AI on') : ''}\n`);
  }
  const started = Date.now();
  // One line saying what was covered, in place of the step list.
  const done = (project, verb = 'Checked') => {
    if (opts.progress === SILENT) return;
    const deps = Object.keys({ ...project?.pkg?.dependencies, ...project?.pkg?.devDependencies, ...project?.pkg?.optionalDependencies }).length;
    const what = [count(project?.files.length ?? 0, 'source file'), count(deps, 'dependency', 'dependencies')];
    if (config.apis?.length) what.push(count(config.apis.length, 'API'));
    const list = what.length > 1 ? `${what.slice(0, -1).join(', ')} and ${what.at(-1)}` : what[0];
    process.stderr.write(`${c.green('✔')} ${verb} ${list}${opts.ai ? ' plus release notes' : ''} ${c.dim(`in ${((Date.now() - started) / 1000).toFixed(1)}s`)}\n`);
  };
  const fails = (findings) => (findings.some((f) => isBlocking(f, failOn)) ? 1 : 0);
  const strip = ({ project, ...rest }) => rest;

  switch (command) {
    case 'check': {
      const result = await runCheck(root, config, opts);
      result.ranAi = Boolean(opts.ai);
      result.aiOff = aiOff;
      if (opts.ai) for (const f of result.findings) if (aiFixable(f)) f.aiCandidate = true;
      // With a baseline, only new problems are reported in detail and decide the exit code.
      const baseline = readBaseline(root);
      if (baseline && !values.all) {
        const split = applyBaseline(result.findings, baseline);
        result.baseline = split;
        result.allFindings = result.findings;
        result.findings = split.fresh;
      } else if (baseline) {
        result.baseline = { ...applyBaseline(result.findings, baseline), included: true };
      }
      if (!values.json) done(result.project);
      if (values.learn) result.learned = learnRules(result.project, config, result.findings.filter((f) => f.ai));
      if (values.json) print(JSON.stringify({ findings: result.findings, known: result.baseline?.known.length ?? 0, notes: result.notes, learned: result.learned }, null, 2));
      else print(`${opts.progress !== SILENT ? '\n' : ''}${formatCheck(result, { failOn, all: values.all })}`);
      // Inside GitHub Actions: annotate the diff and write the job summary.
      if (process.env.GITHUB_ACTIONS === 'true' && !values.json) {
        const annotations = formatGithub(result.findings);
        if (annotations) print(annotations);
        if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatSummary(result.findings));
      }
      return fails(result.findings);
    }

    case 'fix': {
      const res = await runFix(root, config, opts);
      if (!values.json) done(loadProject(root, config));
      res.aiOff = aiOff;
      if (values.json) print(JSON.stringify(strip(res), null, 2));
      else print(`${opts.progress !== SILENT ? '\n' : ''}${formatFix(res, { all: values.all })}`);
      if (res.reverted) return 1;
      return fails(res.remaining);
    }

    case 'pr': {
      const res = await runPr(root, config, opts);
      if (!values.json) done(loadProject(root, config), 'Checked');
      if (values.json) {
        print(JSON.stringify(res, null, 2));
      } else {
        if (opts.progress !== SILENT) print('');
        if (!res.outcomes.length) print(c.green('✔ Nothing to open a pull request for.'));
        else print(`${c.bold('Pull requests')} ${c.dim(`(${res.outcomes.length})`)}`);
        const STATUS = {
          opened: (o) => [c.green('✔'), c.cyan(o.url)],
          pushed: (o) => [c.yellow('!'), c.yellow(`pushed, but the pull request wasn't opened: ${o.output}`)],
          committed: () => [c.green('✔'), 'committed on its branch (not pushed)'],
          planned: () => [c.dim('○'), 'would open'],
          exists: () => [c.dim('–'), c.dim('already has a branch, skipped')],
          waiting: (o) => [c.dim('…'), c.dim(`waiting: drift keeps at most ${o.maxOpen} of its pull requests open; this opens on a later run once some merge`)],
          'no-changes': () => [c.dim('–'), c.dim('no changes, skipped')],
          'verify-failed': (o) => [c.red('✖'), c.red(`your tests failed (${o.command}), so the branch was discarded`)],
          'install-failed': () => [c.red('✖'), c.red('install failed, so the branch was discarded')],
          'ai-failed': (o) => [c.red('✖'), c.red(`the model couldn't be reached: ${o.output}`)],
          'commit-failed': (o) => [c.red('✖'), c.red(`commit failed: ${o.output}`)],
          'push-failed': (o) => [c.red('✖'), c.red(`push failed: ${o.output}`)],
        };
        const waiting = res.outcomes.filter((o) => o.status === 'waiting');
        for (const o of res.outcomes.filter((x) => x.status !== 'waiting' || waiting.length === 1)) {
          const [icon, text] = STATUS[o.status]?.(o) ?? ['?', o.status];
          print(`\n  ${icon} ${c.bold(o.title)}`);
          print(`      ${c.dim(o.branch)}  ${text}`);
          if (['verify-failed', 'install-failed'].includes(o.status) && o.output) print(c.dim(briefOutput(o.output).replace(/^/gm, '      ')));
        }
        if (waiting.length > 1) {
          print(`\n  ${c.dim('…')} ${c.bold(`${waiting.length} more waiting`)}`);
          const names = [];
          for (const o of waiting) {
            if (names.join(', ').length + o.branch.length > 80) {
              names.push('…');
              break;
            }
            names.push(o.branch);
          }
          print(c.dim(`      ${names.join(', ')}`));
          print(c.dim(`      Drift keeps at most ${waiting[0].maxOpen} of its pull requests open (pr.maxOpen). These open on later runs as those merge.`));
        }
        if (res.unhandled.length) print(`\n${c.bold('Still to do')} ${c.dim(`(${res.unhandled.length})`)}\n${formatSections(res.unhandled, { all: values.all })}`);
        for (const note of res.notes) print(c.dim(`\nℹ ${note}`));
      }
      return res.outcomes.some((o) => /failed/.test(o.status)) ? 1 : 0;
    }

    case 'baseline': {
      const result = await runCheck(root, config, { ...opts, ai: false });
      const { file, total } = writeBaseline(root, result.findings);
      done(result.project);
      if (opts.progress !== SILENT) process.stderr.write('\n');
      if (!total) {
        print(`${c.green('✔')} No problems to record. ${c.dim(`Wrote an empty baseline to ${file}.`)}`);
        return 0;
      }
      print(`${c.green('✔')} Saved ${c.bold(count(total, 'known problem'))} to ${file}`);
      print(c.dim('  From now on drift check fails only on new problems; known ones show as a count.'));
      print(c.dim('  drift fix and drift pr still fix known problems, so the count goes down over time.'));
      print(`\n  ${c.dim('Next:')} commit ${file}`);
      return 0;
    }

    case 'snapshot': {
      if (!config.apis?.length) {
        print('No APIs are tracked. Add entries under "apis" in drift.config.json (see README).');
        return 0;
      }
      for (const api of config.apis) {
        const doc = await loadSpec(api, root, { offline: opts.offline });
        if (!doc) {
          print(c.yellow(`${api.name}: skipped (offline)`));
          continue;
        }
        const surf = surface(doc);
        const file = writeSnapshot(root, api.name, surf);
        print(`${api.name}: ${plural(Object.keys(surf.operations).length, 'operation')} → ${path.relative(root, file)}`);
      }
      return 0;
    }

    case 'inventory': {
      const result = await runCheck(root, config, { ...opts, offline: true, only: ['code'], types: false });
      const pkg = result.project.pkg ?? {};
      const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
      const hosts = result.hosts.map((h) => ({ host: h.host, references: h.count, files: [...h.files] }));
      if (values.json) {
        print(JSON.stringify({ dependencies: deps, hosts, trackedApis: config.apis.map((a) => a.name) }, null, 2));
        return 0;
      }
      print(c.bold(`Dependencies (${Object.keys(deps).length})`));
      for (const [name, spec] of Object.entries(deps)) print(`  ${name.padEnd(32)} ${c.dim(spec)}`);
      print(`\n${c.bold(`External API hosts (${hosts.length})`)}`);
      for (const h of hosts) print(`  ${h.host.padEnd(32)} ${c.dim(`${plural(h.references, 'reference')} in ${plural(h.files.length, 'file')}`)}`);
      print(`\n${c.bold(`Tracked API specs (${config.apis.length})`)}`);
      for (const a of config.apis) print(`  ${a.name.padEnd(32)} ${c.dim(a.spec)}`);
      return 0;
    }

    case 'rules': {
      const rules = await loadRules(config, root);
      for (const r of rules) print(`${r.id.padEnd(30)} ${(r.severity ?? 'warn').padEnd(6)} ${c.dim(r.url ?? '')}`);
      print(c.dim('\nAlso built in (not listed above): deps/deprecated, deps/major-behind, runtime/node-eol, types/deprecated, types/deprecated-lib, api/*'));
      return 0;
    }

    case 'init': {
      const { created, skipped } = runInit(root, { ci: values.ci });
      for (const f of created) print(c.green(`created ${f}`));
      for (const f of skipped) print(c.dim(`exists  ${f}`));
      return 0;
    }
  }
  return 0;
}

async function auth(positionals, values) {
  const sub = positionals[0] ?? 'login';
  if (sub === 'login') {
    if (values.provider && !PROVIDERS[values.provider]) throw new Error('--provider must be anthropic or openai for drift auth');
    const ok = await login({ provider: values.provider, model: values.model, baseUrl: values['base-url'], verify: !values['no-verify'] });
    return ok ? 0 : 1;
  }
  if (sub === 'status') {
    const rows = authStatus();
    const used = rows.find((r) => r.source === 'env') ?? rows.find((r) => r.source === 'saved');
    print('');
    for (const r of rows) {
      if (!r.source) {
        print(`  ${c.dim('–')} ${r.label.padEnd(18)} ${c.dim('not set')}`);
        continue;
      }
      const from = r.source === 'env' ? `from $${r.where} in this shell` : `saved in ${r.where}`;
      const extra = [r.model && `model ${r.model}`, r.baseUrl && r.baseUrl].filter(Boolean).join(', ');
      print(`  ${c.green('✔')} ${r.label.padEnd(18)} ${maskKey(r.key).padEnd(14)} ${c.dim(from)}${extra ? c.dim(` · ${extra}`) : ''}${r === used ? c.cyan('  ← used by --ai') : ''}`);
    }
    print('');
    if (!used) print(c.dim('  No key yet. Run drift auth to add one.\n'));
    return 0;
  }
  if (sub === 'logout') {
    const which = positionals[1];
    if (which && !PROVIDERS[which]) throw new Error('usage: drift auth logout [anthropic|openai]');
    const removed = removeCredentials(which);
    if (removed.length) print(`${c.green('✔')} Removed the saved ${removed.join(' and ')} key from ${displayPath()}.`);
    else print(c.dim('No saved key to remove.'));
    const envSet = Object.values(PROVIDERS).filter((p) => process.env[p.env]).map((p) => p.env);
    if (envSet.length) print(c.dim(`  ${envSet.join(' and ')} ${envSet.length > 1 ? 'are' : 'is'} still set in this shell, and --ai will use ${envSet.length > 1 ? 'them' : 'it'}.`));
    return 0;
  }
  throw new Error(`unknown auth command "${sub}" (use drift auth, drift auth status or drift auth logout)`);
}
