import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCheck } from './check.js';
import { writeSnapshot } from './checks/apis.js';
import { isFixable } from './findings.js';
import { SILENT } from './progress.js';
import { aiFixBatch, aiFixable } from './ai/fixer.js';
import { resolveProvider } from './ai/provider.js';
import { agentCandidates, runAgent } from './fix/agent.js';
import { applyFixes, install, verify } from './fix/apply.js';
import { batchByFiles } from './fix/index.js';
import { prBody, prTitle } from './report.js';
import { run } from './util.js';

const RANK = { error: 0, warn: 1, info: 2 };

/** How many drift pull requests are open now: from GitHub when gh is available, otherwise by counting drift branches. */
function openDriftPrs({ root, remote, hasRemote, prefix }) {
  const gh = run('gh', ['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'headRefName'], { cwd: root });
  if (gh.ok) {
    try {
      return JSON.parse(gh.stdout).filter((p) => p.headRefName?.startsWith(prefix)).length;
    } catch {
      // not JSON: fall through to counting branches
    }
  }
  const heads = hasRemote
    ? run('git', ['ls-remote', '--heads', remote, `${prefix}*`], { cwd: root }).stdout
    : run('git', ['branch', '--list', `${prefix}*`], { cwd: root }).stdout;
  return heads.split('\n').filter((l) => l.trim()).length;
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function groupKey(f, single) {
  if (single) return 'all';
  if (f.fix.kind === 'dep' && f.fix.level !== 'safe') return `deps-major-${slug(f.fix.name)}`;
  return f.group;
}

/** Create the pull request with `gh` if present, else the GitHub REST API, else report the pushed branch. */
async function openPullRequest({ root, remote, branch, base, title, body, config }) {
  const bodyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'drift-pr-')), 'body.md');
  fs.writeFileSync(bodyFile, body);
  if (run('gh', ['--version']).ok) {
    const args = ['pr', 'create', '--base', base, '--head', branch, '--title', title, '--body-file', bodyFile];
    if (config.pr.draft) args.push('--draft');
    const labels = (config.pr.labels ?? []).flatMap((l) => ['--label', l]);
    let res = run('gh', [...args, ...labels], { cwd: root });
    if (!res.ok && labels.length) res = run('gh', args, { cwd: root }); // labels may not exist in the repo
    if (res.ok) return { url: res.stdout.trim().split('\n').pop() };
    return { error: res.stderr.trim() || 'gh pr create failed' };
  }
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const origin = run('git', ['remote', 'get-url', remote], { cwd: root }).stdout.trim();
  const repo = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/.exec(origin);
  if (token && repo) {
    const res = await fetch(`https://api.github.com/repos/${repo[1]}/${repo[2]}/pulls`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      body: JSON.stringify({ title, head: branch, base, body, draft: Boolean(config.pr.draft) }),
    });
    const json = await res.json().catch(() => ({}));
    return res.ok ? { url: json.html_url } : { error: json.message ?? `GitHub answered ${res.status}` };
  }
  return { error: 'branch pushed, but no `gh` CLI or GITHUB_TOKEN available to open the pull request' };
}

/**
 * One branch + pull request per group of fixes. Every branch starts from the base branch,
 * so pull requests are independent and can be merged in any order.
 * opts: { dryRun, noPush, major, single, base, agent, offline, noVerify, noInstall }
 */
export async function runPr(root, config, opts = {}) {
  root = path.resolve(root);
  const git = (...args) => run('git', args, { cwd: root });
  if (!git('rev-parse', '--is-inside-work-tree').ok) throw new Error('not a git repository');
  if (git('status', '--porcelain').stdout.trim()) throw new Error('the working tree has uncommitted changes; commit or stash them first');
  const base = opts.base ?? config.pr.base ?? git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
  if (!base || base === 'HEAD') throw new Error('detached HEAD: pass --base <branch>');
  const remote = config.pr.remote ?? 'origin';
  const hasRemote = git('remote', 'get-url', remote).ok;
  const push = !opts.noPush && hasRemote;

  const progress = opts.progress ?? SILENT;
  const result = await runCheck(root, config, opts);
  const single = opts.single || config.pr.grouping === 'single';
  const groups = new Map();
  for (const f of result.findings.filter((x) => isFixable(x, opts))) {
    const key = groupKey(f, single);
    if (!groups.has(key)) groups.set(key, { key, findings: [], kind: 'fix' });
    groups.get(key).findings.push(f);
  }
  const updates = result.pendingSnapshots.filter((s) => !s.isNew);
  if (updates.length) groups.set('api-baselines', { key: 'api-baselines', findings: [], kind: 'snapshots', snapshots: updates });
  const agentCommand = opts.agent ?? config.agent?.command;
  const forAgent = agentCandidates(result.findings);
  if (agentCommand && forAgent.length) groups.set('agent', { key: 'agent', findings: forAgent, kind: 'agent' });
  // No external agent but AI on: the model writes fixes for the rest, a batch per pull request.
  let provider = null;
  if (!agentCommand && opts.ai) {
    try {
      provider = opts.provider ?? resolveProvider(config);
    } catch {
      provider = null;
    }
  }
  const forAi = provider ? result.findings.filter(aiFixable) : [];
  if (forAi.length) groups.set('ai', { key: 'ai', findings: forAi, kind: 'ai' });

  // Big groups become several pull requests of at most maxFiles files each, most urgent first.
  const maxFiles = config.pr.maxFiles ?? 20;
  const units = [];
  for (const g of groups.values()) {
    if (g.kind === 'snapshots') {
      units.push({ ...g, base: g.key, part: 1, parts: 1 });
      continue;
    }
    const sorted = [...g.findings].sort((a, b) => RANK[a.severity] - RANK[b.severity] || (a.file ?? '').localeCompare(b.file ?? '') || (a.line ?? 0) - (b.line ?? 0));
    const size = g.kind === 'agent' ? (config.agent?.batchFiles ?? 10) : g.kind === 'ai' ? (config.ai?.fixBatchFiles ?? 5) : maxFiles;
    const batches = batchByFiles(sorted, size);
    batches.forEach((findings, i) => units.push({ ...g, key: i ? `${g.key}-${i + 1}` : g.key, base: g.key, findings, part: i + 1, parts: batches.length }));
  }
  const worst = (u) => Math.min(...u.findings.map((f) => RANK[f.severity]), 2);
  units.sort((a, b) => worst(a) - worst(b) || a.base.localeCompare(b.base) || a.part - b.part);

  // Don't flood the repository: stop opening new ones once maxOpen drift pull requests are open.
  const maxOpen = config.pr.maxOpen ?? 5;
  let open = opts.dryRun || push ? openDriftPrs({ root, remote, hasRemote, prefix: config.pr.branchPrefix }) : 0;

  const outcomes = [];
  const done = []; // { outcome, group, fixed } per unit, for the still-to-do list
  for (const group of units) {
    const branch = `${config.pr.branchPrefix}${group.key}`;
    const baseTitle = group.kind === 'snapshots' ? `drift: accept ${group.snapshots.length} non-breaking API change(s)` : prTitle(group.base, group.findings);
    let title = group.parts > 1 ? `${baseTitle.replace(/ \(\d+\)$/, '')} (part ${group.part} of ${group.parts})` : baseTitle;
    const outcome = { group: group.base, branch, title, count: group.findings.length, part: group.part, parts: group.parts };
    outcomes.push(outcome);
    const record = { outcome, group, fixed: [] };
    done.push(record);

    const exists =
      git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).ok || (hasRemote && git('ls-remote', '--heads', remote, branch).stdout.trim() !== '');
    if (exists) {
      outcome.status = 'exists';
      continue;
    }
    if ((opts.dryRun || push) && open >= maxOpen) {
      outcome.status = 'waiting';
      outcome.maxOpen = maxOpen;
      continue;
    }
    if (opts.dryRun) {
      outcome.status = 'planned';
      open++;
      continue;
    }

    const n = group.findings.length;
    const what =
      group.kind === 'agent'
        ? `handing ${n} finding${n === 1 ? '' : 's'} to the agent`
        : group.kind === 'ai'
          ? `AI is writing fixes for ${n} problem${n === 1 ? '' : 's'}`
          : group.kind === 'snapshots'
            ? 'updating API baselines'
            : `applying ${n} fix${n === 1 ? '' : 'es'}`;
    progress.step(`${branch}: ${what}`);
    let installedHere = false;
    const made = git('checkout', '-q', '-b', branch, base);
    if (!made.ok) throw new Error(`could not create branch ${branch}: ${made.stderr.trim()}`);
    const abandon = (status, extra = {}) => {
      git('reset', '-q', '--hard');
      git('clean', '-fdq');
      git('checkout', '-q', base);
      git('branch', '-q', '-D', branch);
      Object.assign(outcome, { status, ...extra });
    };
    try {
      let depsChanged = false;
      let fixed = group.findings;
      if (group.kind === 'fix') {
        const res = applyFixes(root, group.findings);
        fixed = res.applied;
        depsChanged = res.depsChanged;
        // Nested fixes (a fix inside another fix's range) land on later passes.
        for (let pass = 0; pass < 3 && !depsChanged; pass++) {
          const again = await runCheck(root, config, { ...opts, progress: SILENT, only: ['code'], offline: true });
          const inUnit = new Set(group.findings.map((f) => f.file));
          const more = again.findings.filter((f) => isFixable(f, opts) && groupKey(f, single) === group.base && inUnit.has(f.file));
          if (!more.length || !applyFixes(root, more).applied.length) break;
        }
        if (depsChanged && config.install && !opts.noInstall) {
          installedHere = true;
          progress.step(`${branch}: installing dependencies`);
          const inst = install(result.project, new Map());
          if (!inst.ok) {
            abandon('install-failed', { output: inst.output });
            continue;
          }
        }
      } else if (group.kind === 'snapshots') {
        for (const s of group.snapshots) writeSnapshot(root, s.name, s.surface);
      } else if (group.kind === 'ai') {
        let res;
        try {
          res = await aiFixBatch(root, provider, group.findings);
        } catch (err) {
          abandon('ai-failed', { output: err.message });
          continue;
        }
        fixed = [...new Set(res.changes.map((ch) => ch.problem))].map((i) => group.findings[i]);
        outcome.skipped = res.skipped.size;
        outcome.skippedReasons = [...res.skipped];
        // Title the pull request by what the model actually fixed, not what it was asked to.
        if (fixed.length) {
          title = prTitle('ai', fixed) + (group.parts > 1 ? ` (part ${group.part} of ${group.parts})` : '');
          outcome.title = title;
        }
      } else {
        outcome.agent = runAgent(root, agentCommand, group.findings);
      }

      if (!opts.noVerify) progress.step(`${branch}: running your tests`);
      const check = opts.noVerify ? null : verify(result.project, config);
      if (check && !check.ok) {
        abandon('verify-failed', { output: check.output, command: check.command });
        continue;
      }
      git('add', '-A', '--', '.', ':!node_modules');
      if (git('diff', '--cached', '--quiet').ok) {
        abandon('no-changes');
        continue;
      }
      const body = prBody(group.base, fixed, check, group.kind === 'agent' ? { agent: agentCommand } : group.kind === 'ai' ? { ai: provider.fixModel } : {});
      const commit = git('commit', '-q', '-m', title, '-m', `${fixed.map((f) => `- ${f.fix?.kind === 'dep' ? `${f.fix.name} ${f.fix.from} -> ${f.fix.to}` : `${f.file}:${f.line} ${f.rule}`}`).join('\n')}`);
      if (!commit.ok) {
        abandon('commit-failed', { output: (commit.stderr || commit.stdout).trim() });
        continue;
      }
      outcome.status = 'committed';
      record.fixed = fixed;
      outcome.files = git('show', '--name-only', '--format=', 'HEAD').stdout.trim().split('\n').filter(Boolean);
      if (push) {
        progress.step(`${branch}: pushing and opening the pull request`);
        const pushed = git('push', '-q', '-u', remote, branch);
        if (!pushed.ok) {
          outcome.status = 'push-failed';
          outcome.output = pushed.stderr.trim();
        } else {
          const pr = await openPullRequest({ root, remote, branch, base, title, body, config });
          outcome.status = pr.url ? 'opened' : 'pushed';
          open++;
          outcome.url = pr.url;
          outcome.output = pr.error;
        }
      }
    } finally {
      if (git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim() !== base) {
        git('reset', '-q', '--hard');
        git('checkout', '-q', base);
      }
      // This branch changed node_modules. Put it back before the next branch runs its tests against it.
      if (installedHere) {
        progress.step(`Restoring dependencies on ${base}`);
        install(result.project, new Map());
        // The tree was clean when we started, so anything the reinstall left behind is ours to remove.
        git('checkout', '-q', '--', '.');
        git('clean', '-fdq');
      }
    }
  }

  progress.end();
  // Still to do: anything not fixed on a branch, and not already waiting or open in another pull request.
  const handled = new Set();
  for (const { outcome, group, fixed } of done) {
    if (['exists', 'planned', 'waiting'].includes(outcome.status)) group.findings.forEach((f) => handled.add(f.id));
    else if (['committed', 'opened', 'pushed', 'push-failed'].includes(outcome.status)) fixed.forEach((f) => handled.add(f.id));
    else if (['verify-failed', 'install-failed'].includes(outcome.status) && group.kind === 'fix') {
      for (const f of group.findings) {
        f.blocked = true;
        f.detail = `drift pr tried this and your tests failed, so the branch was discarded.${f.detail ? `\n${f.detail}` : ''}`;
      }
    }
    for (const [i, why] of outcome.skippedReasons ?? []) {
      const f = group.findings[i];
      f.aiTried = true;
      f.detail = `AI looked at this and skipped it: ${why}.${f.detail ? `\n${f.detail}` : ''}`;
    }
  }
  return { base, push, outcomes, unhandled: result.findings.filter((f) => !handled.has(f.id)), notes: result.notes };
}
