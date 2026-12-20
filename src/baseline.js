import fs from 'node:fs';
import path from 'node:path';
import { hash } from './util.js';

/*
 * The baseline: problems a repository already had when drift was switched on.
 * `drift check` reports them as a count and fails only on problems that are new.
 *
 * Fingerprints use the rule, the file and the text of the line, not the line number,
 * so editing elsewhere in a file doesn't turn known problems into "new" ones.
 * Each fingerprint keeps a count, so two identical lines in one file are two entries.
 */

export const baselinePath = (root) => path.join(root, '.drift', 'baseline.json');

export function fingerprint(f) {
  const where = (f.snippet ?? f.message ?? '').replace(/\s+/g, ' ').trim();
  return hash([f.rule, f.file ?? '', f.package ?? '', where].join('|'));
}

/** Model-generated findings are left out: they vary from run to run and never fail the build anyway. */
const counted = (findings) => findings.filter((f) => !f.ai);

export function writeBaseline(root, findings) {
  const entries = {};
  for (const f of counted(findings)) {
    const key = fingerprint(f);
    entries[key] ??= { rule: f.rule, file: f.file ?? null, count: 0 };
    entries[key].count++;
  }
  const file = baselinePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sorted = Object.fromEntries(Object.entries(entries).sort(([, a], [, b]) => (a.file ?? '').localeCompare(b.file ?? '') || a.rule.localeCompare(b.rule)));
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, created: new Date().toISOString().slice(0, 10), total: counted(findings).length, entries: sorted }, null, 2)}\n`);
  return { file: path.relative(root, file), total: counted(findings).length };
}

export function readBaseline(root) {
  try {
    const json = JSON.parse(fs.readFileSync(baselinePath(root), 'utf8'));
    return json?.entries ? json : null;
  } catch {
    return null;
  }
}

/**
 * Split findings into new ones and ones the baseline already knows.
 * Returns { fresh, known, gone }: gone is how many baselined problems no longer exist.
 */
export function applyBaseline(findings, baseline) {
  if (!baseline) return { fresh: findings, known: [], gone: 0 };
  const left = Object.fromEntries(Object.entries(baseline.entries).map(([k, v]) => [k, v.count]));
  const fresh = [];
  const known = [];
  for (const f of findings) {
    const key = fingerprint(f);
    if (!f.ai && left[key] > 0) {
      left[key]--;
      known.push(f);
    } else fresh.push(f);
  }
  const gone = Object.values(left).reduce((a, b) => a + b, 0);
  return { fresh, known, gone };
}
