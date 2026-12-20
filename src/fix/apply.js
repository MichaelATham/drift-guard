import fs from 'node:fs';
import path from 'node:path';
import { sh, tail } from '../util.js';

/** Apply non-overlapping edits to a string, last first so offsets stay valid. */
export function applyEdits(text, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text;
  let floor = Infinity;
  let applied = 0;
  for (const e of sorted) {
    if (e.end > floor) continue; // overlaps an edit already applied; it will be picked up on the next run
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    floor = e.start;
    applied++;
  }
  return { text: out, applied };
}

/** Rewrite one dependency range in package.json text, preserving indentation and newline style. */
export function bumpDependency(raw, { name, section, to }) {
  const json = JSON.parse(raw);
  if (!json[section]?.[name]) return raw;
  json[section][name] = to;
  const indent = /^(\s+)"/m.exec(raw)?.[1] ?? '  ';
  return JSON.stringify(json, null, indent) + (raw.endsWith('\n') ? '\n' : '');
}

/**
 * Apply the fixes of the given findings to the working tree.
 * Returns { applied: [findings], files: [relative paths], depsChanged, backups: Map(abs → original text) }.
 */
export function applyFixes(root, findings) {
  const backups = new Map();
  const applied = [];
  const files = new Set();
  const write = (rel, next) => {
    const abs = path.join(root, rel);
    const prev = fs.readFileSync(abs, 'utf8');
    if (prev === next) return false;
    if (!backups.has(abs)) backups.set(abs, prev);
    fs.writeFileSync(abs, next);
    files.add(rel);
    return true;
  };

  const byFile = new Map();
  for (const f of findings) {
    if (f.fix?.kind !== 'edit') continue;
    if (!byFile.has(f.file)) byFile.set(f.file, []);
    byFile.get(f.file).push(f);
  }
  for (const [rel, group] of byFile) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    // Apply finding by finding so we know which ones landed.
    const ordered = [...group].sort((a, b) => Math.max(...b.fix.edits.map((e) => e.start)) - Math.max(...a.fix.edits.map((e) => e.start)));
    let out = text;
    let floor = Infinity;
    for (const f of ordered) {
      const top = Math.max(...f.fix.edits.map((e) => e.end));
      if (top > floor) continue;
      out = applyEdits(out, f.fix.edits).text;
      floor = Math.min(...f.fix.edits.map((e) => e.start));
      applied.push(f);
    }
    write(rel, out);
  }

  let depsChanged = false;
  const depFixes = findings.filter((f) => f.fix?.kind === 'dep');
  if (depFixes.length) {
    const before = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    let raw = before;
    for (const f of depFixes) {
      const next = bumpDependency(raw, f.fix);
      if (next !== raw) applied.push(f);
      raw = next;
    }
    depsChanged = write('package.json', raw);
  }

  return { applied, files: [...files], depsChanged, backups };
}

/** Restore backed-up files. A null backup means the file did not exist before and is removed. */
export function revert(backups) {
  for (const [abs, text] of backups) {
    if (text === null) fs.rmSync(abs, { force: true });
    else fs.writeFileSync(abs, text);
  }
}

const LOCKFILE = { npm: 'package-lock.json', pnpm: 'pnpm-lock.yaml', yarn: 'yarn.lock', bun: 'bun.lock' };
const INSTALL = { npm: 'npm install --no-audit --no-fund', pnpm: 'pnpm install', yarn: 'yarn install', bun: 'bun install' };

/** Bring lockfile and node_modules in line with package.json. Lockfiles are backed up first so a revert restores them. */
export function install(project, backups) {
  for (const lock of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock']) {
    const abs = path.join(project.root, lock);
    if (backups.has(abs)) continue;
    if (fs.existsSync(abs)) backups.set(abs, fs.readFileSync(abs, 'utf8'));
    else if (lock === LOCKFILE[project.packageManager]) backups.set(abs, null); // install will create it
  }
  const command = INSTALL[project.packageManager];
  const res = sh(command, { cwd: project.root });
  return { command, ok: res.ok, output: tail(res.stdout + res.stderr) };
}

/** Run the project's own checks. config.verify: null = auto-detect, false = skip, string = command. */
export function verify(project, config) {
  let command = config.verify;
  if (command === false) return { ran: false, ok: true, reason: 'disabled' };
  if (!command) {
    const test = project.pkg?.scripts?.test;
    if (!test || /no test specified/.test(test)) return { ran: false, ok: true, reason: 'no test script found' };
    command = `${project.packageManager} test`;
  }
  const res = sh(command, { cwd: project.root, env: { ...process.env, CI: process.env.CI ?? '1' } });
  return { ran: true, ok: res.ok, command, output: tail(res.stdout + res.stderr) };
}
