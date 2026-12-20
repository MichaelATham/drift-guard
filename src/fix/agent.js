import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sh, tail } from '../util.js';

/** The task handed to an external fixer: plain markdown, one entry per finding. */
export function agentTask(findings) {
  const items = findings.map((f, i) => {
    const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '(project)';
    return [
      `${i + 1}. [${f.rule}] ${where}`,
      `   ${f.message}`,
      f.snippet ? `   Code: ${f.snippet}` : null,
      f.detail ? `   Note: ${f.detail}` : null,
      f.url ? `   Reference: ${f.url}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  });
  return [
    '# Drift Guard: fix deprecated usage',
    '',
    'This repository uses dependencies or APIs that are deprecated or removed. Fix each item below in place.',
    '',
    'Rules:',
    '- Make the smallest change that removes the deprecated usage while keeping behaviour the same.',
    '- Follow the linked reference for the supported replacement. Do not guess at APIs.',
    '- Do not refactor unrelated code, and do not add `drift-ignore` comments.',
    '- If an item cannot be fixed safely, leave it unchanged.',
    '- Do not commit; drift verifies and commits the result.',
    '',
    '## Findings',
    '',
    ...items,
    '',
  ].join('\n');
}

/**
 * Run the configured fixer command in the repo. The task is piped to stdin and also
 * available as $DRIFT_TASK_FILE (markdown) and $DRIFT_FINDINGS_FILE (JSON).
 */
export function runAgent(root, command, findings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-agent-'));
  const taskFile = path.join(dir, 'task.md');
  const findingsFile = path.join(dir, 'findings.json');
  const task = agentTask(findings);
  fs.writeFileSync(taskFile, task);
  fs.writeFileSync(findingsFile, JSON.stringify(findings, null, 2));
  const res = sh(command, {
    cwd: root,
    input: task,
    timeout: 30 * 60 * 1000,
    env: { ...process.env, DRIFT_TASK_FILE: taskFile, DRIFT_FINDINGS_FILE: findingsFile },
  });
  return { command, ok: res.ok, output: tail(res.stdout + res.stderr, 15) };
}

/** Findings worth handing to an agent: real problems that have no deterministic fix. */
export const agentCandidates = (findings) => findings.filter((f) => !f.fix && f.severity !== 'info' && f.file);
