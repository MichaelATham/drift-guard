import fs from 'node:fs';
import path from 'node:path';
import { runCheck } from '../check.js';
import { writeSnapshot } from '../checks/apis.js';
import { isFixable } from '../findings.js';
import { SILENT } from '../progress.js';
import { aiFixBatch, aiFixable } from '../ai/fixer.js';
import { resolveProvider } from '../ai/provider.js';
import { agentCandidates, runAgent } from './agent.js';
import { applyFixes, install, revert, verify } from './apply.js';

const MAX_PASSES = 5;

/** Fixes are kept or undone a group at a time: one rule pack, or all dependency bumps. */
export const fixGroup = (f) => (f.fix?.kind === 'dep' ? 'deps' : f.group);

/** Split findings into batches that each touch at most `max` files (findings in one file stay together). */
export function batchByFiles(findings, max) {
  const byFile = new Map();
  for (const f of findings) {
    const key = f.file ?? 'project';
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push(f);
  }
  const batches = [];
  let current = [];
  let count = 0;
  for (const list of byFile.values()) {
    if (count >= max) {
      batches.push(current);
      current = [];
      count = 0;
    }
    current.push(...list);
    count++;
  }
  if (current.length) batches.push(current);
  return batches;
}

/**
 * check → apply deterministic fixes → install → verify → (optional) agent → verify → re-check.
 * Anything that fails verification is rolled back.
 * opts: { major, dryRun, noInstall, noVerify, agent, offline, only }
 */
export async function runFix(root, config, opts = {}) {
  const progress = opts.progress ?? SILENT;
  // Later passes re-check quietly; the steps below say what is happening instead.
  const quiet = { ...opts, progress: SILENT };
  let result = await runCheck(root, config, opts);
  const initial = result.findings;
  const out = { initial, fixed: [], files: [], verify: null, install: null, agent: null, snapshots: [], reverted: false, notes: result.notes };

  if (opts.dryRun) {
    return { ...out, dryRun: true, wouldFix: initial.filter((f) => isFixable(f, opts)), remaining: initial.filter((f) => !isFixable(f, opts)) };
  }

  const backups = new Map();
  const files = new Set();
  let depsChanged = false;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const fixable = result.findings.filter((f) => isFixable(f, opts));
    if (!fixable.length) break;
    progress.step(`Applying ${fixable.length} fixes${pass ? ` (pass ${pass + 1})` : ''}`);
    const res = applyFixes(result.project.root, fixable);
    if (!res.applied.length) break;
    for (const [abs, text] of res.backups) if (!backups.has(abs)) backups.set(abs, text);
    res.files.forEach((f) => files.add(f));
    out.fixed.push(...res.applied);
    if (res.depsChanged) {
      depsChanged = true;
      if (config.install && !opts.noInstall) {
        progress.step(`Installing dependencies (${result.project.packageManager} install)`);
        out.install = install(result.project, backups);
        if (!out.install.ok) break;
      }
    }
    progress.step('Re-checking');
    result = await runCheck(root, config, quiet);
  }

  const undo = (saved, deps) => {
    if (deps && config.install && !opts.noInstall) {
      // Put package.json back, reinstall to match it, then restore (or remove) the lockfile.
      revert(new Map([...saved].filter(([abs]) => abs.endsWith('package.json'))));
      install(result.project, new Map());
    }
    revert(saved);
  };

  out.failedGroups = [];
  if (out.fixed.length) {
    let failed = out.install && !out.install.ok ? out.install : null;
    if (!failed && !opts.noVerify) {
      progress.step('Running your tests to verify the fixes');
      out.verify = verify(result.project, config);
      progress.detail(out.verify.ran ? (out.verify.ok ? 'passed' : 'failed') : 'skipped');
      if (!out.verify.ok) failed = out.verify;
    }
    if (failed) {
      progress.step('Your tests failed, undoing everything');
      undo(backups, depsChanged);
      const groups = [...new Set(out.fixed.map(fixGroup))];
      out.fixed = [];
      files.clear();
      if (groups.length < 2) {
        out.reverted = true;
      } else {
        // Try again one group at a time: keep each group that passes, undo only the one that breaks.
        groups.sort((a, b) => (a === 'deps') - (b === 'deps') || a.localeCompare(b));
        for (const group of groups) {
          progress.step(`Retrying the ${group} fixes on their own`);
          const saved = new Map();
          const applied = [];
          let groupDeps = false;
          for (let pass = 0; pass < MAX_PASSES; pass++) {
            const now = await runCheck(root, config, group === 'deps' ? { ...quiet, only: ['deps'] } : { ...quiet, only: ['code'], offline: true });
            const todo = now.findings.filter((f) => isFixable(f, opts) && fixGroup(f) === group);
            if (!todo.length) break;
            const res = applyFixes(now.project.root, todo);
            if (!res.applied.length) break;
            for (const [abs, text] of res.backups) if (!saved.has(abs)) saved.set(abs, text);
            applied.push(...res.applied);
            if (res.depsChanged) groupDeps = true;
          }
          if (!applied.length) continue;
          let check = { ok: true, ran: false };
          if (groupDeps && config.install && !opts.noInstall) {
            const inst = install(result.project, saved);
            if (!inst.ok) check = { ok: false, ran: true, command: inst.command, output: inst.output };
          }
          if (check.ok && !opts.noVerify) check = verify(result.project, config);
          progress.detail(check.ok ? 'kept' : 'undone');
          if (check.ok) {
            out.fixed.push(...applied);
            [...saved.keys()].forEach((abs) => files.add(path.relative(root, abs).split(path.sep).join('/')));
            if (check.ran) out.verify = check;
          } else {
            undo(saved, groupDeps);
            out.failedGroups.push({ group, count: applied.length, command: check.command, output: check.output });
          }
        }
        out.reverted = out.fixed.length === 0;
        if (out.reverted) out.verify = failed;
      }
    }
    if (failed) result = await runCheck(root, config, quiet);
  }

  // With AI on and no external agent configured, the model writes fixes for what's left.
  const command = opts.agent ?? config.agent?.command;
  let provider = null;
  if (opts.ai && !command && !out.reverted) {
    try {
      provider = opts.provider ?? resolveProvider(config);
    } catch {
      provider = null;
    }
  }
  const aiCandidates = provider ? result.findings.filter(aiFixable) : [];
  if (aiCandidates.length) {
    const { project } = result;
    const key = (f) => `${f.rule}|${f.file}|${f.message}`;
    const reasons = new Map();
    const batches = batchByFiles(aiCandidates, config.ai?.fixBatchFiles ?? 5);
    out.ai = { model: provider.fixModel, attempted: aiCandidates.length, batches: batches.length, failedBatches: 0, failures: [], changes: [], resolved: 0 };
    for (const [i, batch] of batches.entries()) {
      progress.step(`AI is writing fixes: batch ${i + 1} of ${batches.length} (${batch.length} problem${batch.length === 1 ? '' : 's'}) with ${provider.fixModel}`);
      let res;
      try {
        res = await aiFixBatch(project.root, provider, batch);
      } catch (err) {
        out.ai.error = err.message;
        break;
      }
      for (const [idx, why] of res.skipped) reasons.set(key(batch[idx]), `AI looked at this and skipped it: ${why}.`);
      if (!res.changes.length) continue;
      if (!opts.noVerify) progress.detail('running your tests');
      const check = opts.noVerify ? { ok: true, ran: false } : verify(project, config);
      progress.detail(check.ok ? 'kept' : 'undone');
      if (check.ok) {
        out.ai.changes.push(...res.changes.map((ch) => ({ ...ch, finding: batch[ch.problem] })));
        for (const abs of res.backups.keys()) files.add(path.relative(project.root, abs).split(path.sep).join('/'));
        if (check.ran) out.verify = check;
      } else {
        revert(res.backups);
        out.ai.failedBatches++;
        out.ai.failures.push({ count: new Set(res.changes.map((ch) => ch.problem)).size, command: check.command, output: check.output });
        for (const ch of res.changes) reasons.set(key(batch[ch.problem]), "AI wrote a fix but your tests failed with it, so it was undone.");
      }
    }
    progress.step('Re-checking');
    result = await runCheck(root, config, quiet);
    const left = new Set(result.findings.map(key));
    out.ai.resolved = aiCandidates.filter((f) => !left.has(key(f))).length;
    // What AI couldn't fix becomes "needs you", with the reason.
    for (const f of result.findings) {
      if (!aiFixable(f) || !aiCandidates.some((c) => key(c) === key(f))) continue;
      f.aiTried = true;
      f.detail = `${reasons.get(key(f)) ?? "AI didn't find a safe fix."}${f.detail ? `\n${f.detail}` : ''}`;
    }
  }

  // Hand what is left to an external fixer, if one is configured.
  const candidates = agentCandidates(result.findings);
  if (command && candidates.length && !out.reverted) {
    const { project } = result;
    // A few files at a time, each batch tested on its own, so one bad batch doesn't cost the rest.
    const batches = batchByFiles(candidates, config.agent?.batchFiles ?? 10);
    out.agent = { command, ok: true, attempted: candidates.length, resolved: 0, reverted: false, batches: batches.length, failedBatches: 0 };
    for (const [i, batch] of batches.entries()) {
      const watched = [...project.files, 'package.json'].filter((f) => fs.existsSync(path.join(project.root, f)));
      const before = new Map(watched.map((f) => [path.join(project.root, f), fs.readFileSync(path.join(project.root, f), 'utf8')]));
      progress.step(`Agent: batch ${i + 1} of ${batches.length} (${batch.length} finding${batch.length === 1 ? '' : 's'})`);
      const run = runAgent(project.root, command, batch);
      if (!run.ok) out.agent.ok = false;
      out.agent.output = run.output;
      const changed = new Map([...before].filter(([abs, text]) => !fs.existsSync(abs) || fs.readFileSync(abs, 'utf8') !== text));
      if (!changed.size) continue;
      const check = opts.noVerify ? { ok: true, ran: false } : verify(project, config);
      progress.detail(check.ok ? 'kept' : 'undone');
      if (!check.ok) {
        revert(changed);
        out.agent.failedBatches++;
        out.agent.verify = check;
      } else {
        for (const abs of changed.keys()) files.add(path.relative(project.root, abs).split(path.sep).join('/'));
        if (check.ran) out.verify = check;
      }
    }
    out.agent.reverted = out.agent.failedBatches === batches.length;
    progress.step('Re-checking');
    const after = await runCheck(root, config, quiet);
    const left = new Set(after.findings.map((f) => `${f.rule}|${f.file}|${f.message}`));
    out.agent.resolved = candidates.filter((f) => !left.has(`${f.rule}|${f.file}|${f.message}`)).length;
    result = after;
  }

  // API changes that affect nothing we call are accepted into the baseline.
  for (const snap of result.pendingSnapshots) {
    const file = writeSnapshot(result.project.root, snap.name, snap.surface);
    out.snapshots.push({ name: snap.name, file: path.relative(result.project.root, file), isNew: snap.isNew });
  }

  // Fixes that broke the tests aren't "fixable now" any more: say so, so nobody runs drift fix into the same wall.
  const broken = new Set(out.failedGroups.map((g) => g.group));
  for (const f of result.findings) {
    if (f.fix && broken.has(fixGroup(f))) {
      f.blocked = true;
      f.detail = `drift fix tried this and your tests failed (see above). Check what the test expects, then change it by hand.${f.detail ? `\n${f.detail}` : ''}`;
    }
  }

  progress.end();
  return { ...out, files: [...files], remaining: result.findings, notes: result.notes };
}
