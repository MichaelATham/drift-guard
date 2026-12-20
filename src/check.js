import { runAi } from './ai/index.js';
import { checkApis } from './checks/apis.js';
import { hostsFrom, scanCode } from './checks/code.js';
import { checkDependencies } from './checks/dependencies.js';
import { checkRuntime } from './checks/runtime.js';
import { sortFindings } from './findings.js';
import { SILENT } from './progress.js';
import { loadProject } from './project.js';
import { loadRules } from './rules/index.js';
import { matchesAny } from './util.js';

/** --rule and --path: narrow a run to some rules ("node", "node/*" or "node/new-buffer") or some files. */
export function wanted(f, { rules, paths } = {}) {
  if (rules?.length && !rules.some((r) => f.rule === r || f.rule.startsWith(`${r.replace(/\/?\*?$/, '')}/`))) return false;
  if (paths?.length && !(f.file && matchesAny(f.file, paths))) return false;
  return true;
}

/**
 * Run every enabled check and return findings. Read-only: never touches the working tree.
 * opts: { offline, only: ['deps','runtime','code','apis'], types, now, ai }
 */
export async function runCheck(root, config, opts = {}) {
  const progress = opts.progress ?? SILENT;
  const early = opts.aiNote ? [opts.aiNote] : [];
  progress.step('Reading the project');
  const project = loadProject(root, config);
  progress.detail(`${project.files.length} source files, ${project.packageManager}`);
  const ctx = { offline: Boolean(opts.offline), now: opts.now ?? new Date(), notes: early, progress };
  const enabled = (name) => config.checks[name] !== false && (!opts.only || opts.only.includes(name));
  const findings = [];

  if (enabled('runtime')) findings.push(...(await checkRuntime(project, config, ctx)));
  if (enabled('deps')) findings.push(...(await checkDependencies(project, config, ctx)));

  let strings = [];
  let pending = [];
  let scan = null;
  const wantApis = enabled('apis') && config.apis?.length > 0;
  if (enabled('code') || wantApis || opts.ai) {
    const rules = enabled('code') ? await loadRules(config, project.root, ctx.now) : [];
    scan = scanCode(project, config, rules, { types: enabled('code') && opts.types !== false, progress });
    strings = scan.strings;
    ctx.notes.push(...scan.notes);
    if (enabled('code')) findings.push(...scan.findings);
  }
  if (wantApis) {
    const apis = await checkApis(project, config, strings, ctx);
    findings.push(...apis.findings);
    pending = apis.pending;
  }

  if (opts.ai) {
    if (ctx.offline) ctx.notes.push('Offline: AI scan skipped.');
    else {
      // A deterministic finding on the same line already says it better.
      const taken = new Set(findings.map((f) => `${f.file}:${f.line}`));
      findings.push(...(await runAi(project, config, scan, ctx)).filter((f) => !f.line || !taken.has(`${f.file}:${f.line}`)));
    }
  }

  progress.end();
  // Show the line a finding points at, for checks that don't record it themselves (APIs, package.json).
  const cache = new Map();
  for (const f of findings) {
    if (f.snippet || !f.file || !f.line) continue;
    if (!cache.has(f.file)) cache.set(f.file, project.read(f.file)?.split('\n') ?? []);
    const line = cache.get(f.file)[f.line - 1]?.trim();
    if (line) f.snippet = line.replace(/,$/, '').slice(0, 160);
  }
  const off = new Set(config.ignore.rules ?? []);
  return {
    project,
    findings: sortFindings(findings.filter((f) => !off.has(f.rule) && wanted(f, opts))),
    notes: [...new Set(ctx.notes)],
    hosts: hostsFrom(strings),
    pendingSnapshots: pending,
  };
}
