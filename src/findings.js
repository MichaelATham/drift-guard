import { hash } from './util.js';

export const SEVERITIES = ['info', 'warn', 'error'];
export const sevRank = (s) => SEVERITIES.indexOf(s);

/**
 * A finding is one piece of drift.
 *   rule      e.g. "deps/deprecated", "node/new-buffer", "api/operation-removed"
 *   group     unit of work for fixes and PRs: "deps", "node", "openai", "api-<name>", ...
 *   severity  info | warn | error
 *   file/line/col  location, repo-relative (optional for project-level findings)
 *   fix       { kind: "edit", level, edits: [{ start, end, text }] }
 *             { kind: "dep",  level, name, section, from, to, version }
 *             level "safe" is applied by `drift fix`; "major" needs --major
 */
export function makeFinding(f) {
  const key = [f.rule, f.file ?? '', f.line ?? '', f.col ?? '', f.package ?? '', f.key ?? ''].join('|');
  return { severity: 'warn', group: f.rule.split('/')[0], ...f, id: hash(key) };
}

export function sortFindings(findings) {
  return [...findings].sort(
    (a, b) =>
      (a.file ?? '').localeCompare(b.file ?? '') ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.col ?? 0) - (b.col ?? 0) ||
      a.rule.localeCompare(b.rule),
  );
}

export function countBySeverity(findings) {
  const counts = { error: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return counts;
}

export const isFixable = (f, { major = false } = {}) => Boolean(f.fix) && (f.fix.level === 'safe' || major);

/** Whether a finding counts towards a failing exit code. Model-generated findings never do. */
export const isBlocking = (f, failOn) => !f.ai && sevRank(f.severity) >= sevRank(failOn);
