import { countBySeverity, isBlocking, isFixable, sortFindings } from './findings.js';
import { c, plural } from './util.js';

const LABEL = { error: 'error', warn: 'warning', info: 'info' };
const ICON = { error: '✖', warn: '▲', info: '●' };
const paint = { error: c.red, warn: c.yellow, info: c.blue };
const RANK = { error: 0, warn: 1, info: 2 };

const cols = () => (process.stdout.isTTY ? process.stdout.columns || 0 : 0);
const visible = (s) => s.replace(/\u001b\[[0-9;]*m/g, '').length;
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Wrap plain text for a column that starts `indent` characters in. Unwrapped when output isn't a terminal. */
function wrap(text, indent) {
  const width = cols() - indent - 1;
  if (!cols() || width < 30 || text.length <= width) return [text];
  const out = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (line && line.length + 1 + word.length > width) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}

export function summaryLine(findings) {
  const n = countBySeverity(findings);
  return `${plural(findings.length, 'finding')} (${plural(n.error, 'error')}, ${plural(n.warn, 'warning')}, ${n.info} info)`;
}

/**
 * Sort findings by what you'd do about them. Each problem is in exactly one section.
 *   now     drift fix applies it
 *   major   drift fix --major applies it
 *   manual  no safe automatic fix
 *   fyi     info: worth knowing, never failing
 */
export function sections(findings) {
  const out = { now: [], ai: [], major: [], manual: [], fyi: [] };
  for (const f of findings) {
    if (f.severity === 'info') out.fyi.push(f);
    else if (f.blocked) out.manual.push(f);
    else if (f.aiCandidate && !f.aiTried) out.ai.push(f);
    else if (f.fix?.level === 'safe') out.now.push(f);
    else if (f.fix) out.major.push(f);
    else out.manual.push(f);
  }
  return out;
}

const SECTION = {
  now: { title: 'Fixable now', mark: () => c.green('■'), hint: () => `${c.cyan('drift fix')} ${c.dim('applies these and runs your tests')}` },
  ai: { title: 'Fixable with AI', mark: () => c.cyan('■'), hint: () => `${c.cyan('drift fix')} ${c.dim('has the model write these, then runs your tests')}` },
  major: { title: 'Fixable with --major', mark: () => c.yellow('■'), hint: () => `${c.cyan('drift fix --major')} ${c.dim('crosses a major version; check the release notes')}` },
  manual: { title: 'Needs you', mark: () => c.magenta('■'), hint: () => c.dim('no safe automatic fix; each says what to do') },
  fyi: { title: 'Worth knowing', mark: () => c.blue('■'), hint: () => c.dim("doesn't fail the build") },
};

/** The headline: for code fixes the before/after already shows the "use X instead" part. */
function headline(f) {
  if (f.preview || f.fix?.kind === 'dep') return f.message.replace(/;\s*use .*$/i, '');
  return f.message;
}

function sectionHeader(key, n) {
  const s = SECTION[key];
  return `${s.mark()} ${c.bold(s.title)} ${c.dim(`(${n})`)}   ${s.hint()}`;
}

/** One section: findings grouped by file, each with its code and, if it needs you, why and where to read more. */
function renderSection(key, findings) {
  const lines = ['', sectionHeader(key, findings.length)];
  const width = Math.max(3, ...findings.map((f) => String(f.line ?? '').length));
  const pad = 4 + width + 2;
  const under = ' '.repeat(pad + 2);
  const byFile = new Map();
  for (const f of findings) {
    const file = f.file ?? 'project';
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(f);
  }
  for (const [file, list] of byFile) {
    lines.push('', `  ${c.bold(c.cyan(file))}`);
    list.forEach((f, i) => {
      // Items with an explanation get room to breathe; one-liners and diffs stay compact.
      if (i && (key === 'manual' || key === 'major' || key === 'ai')) lines.push('');
      const rule = c.dim(f.rule) + (f.ai ? c.blue(' [ai]') : '');
      const head = `    ${c.dim(String(f.line ?? '').padStart(width))}  ${paint[f.severity](ICON[f.severity])} `;
      const text = wrap(headline(f), pad + 2);
      text.forEach((t, i) => lines.push((i ? under : head) + t));
      // The rule goes at the end of the headline when it fits, otherwise on its own line.
      const last = lines.length - 1;
      if (!cols() || visible(lines[last]) + 2 + visible(rule) < cols()) lines[last] += `  ${rule}`;
      else lines.push(under + rule);

      if (key === 'fyi') return;
      if (f.preview) {
        for (const l of f.preview.before) lines.push(under + c.red(`- ${l}`));
        for (const l of f.preview.after) lines.push(under + c.green(`+ ${l}`));
      } else if (f.fix?.kind === 'dep') {
        lines.push(under + c.red(`- "${f.fix.name}": "${f.fix.from}"`), under + c.green(`+ "${f.fix.name}": "${f.fix.to}"`));
      } else if (f.snippet) {
        lines.push(under + c.dim(`│ ${f.snippet}`));
      }
      if (f.detail && key !== 'now') {
        // First paragraph is the advice; any further paragraph (a quoted notice) is supporting text.
        f.detail.replace(/^Not auto-fixed:\s*(\w)/i, (m, ch) => ch.toUpperCase()).split('\n').forEach((para, p) => {
          for (const l of wrap(para, pad + 2)) lines.push(under + (p ? c.dim(l) : l));
        });
      }
      if (f.url && key !== 'now') lines.push(under + c.dim(`→ ${f.url}`));
    });
  }
  return lines;
}

/** Above this many problems a report shows one line per rule instead of every occurrence. */
export const SUMMARY_AT = 30;
export const isLarge = (findings) => findings.filter((f) => f.severity !== 'info').length > SUMMARY_AT;

/** One section as one line per rule: how many, in how many files, one example, and what it is. */
function renderSummarySection(key, findings) {
  const lines = ['', sectionHeader(key, findings.length), ''];
  const byRule = new Map();
  for (const f of findings) {
    if (!byRule.has(f.rule)) byRule.set(f.rule, []);
    byRule.get(f.rule).push(f);
  }
  const rows = [...byRule].map(([rule, list]) => ({
    rule,
    list,
    worst: list.reduce((w, f) => (RANK[f.severity] < RANK[w] ? f.severity : w), 'info'),
    files: new Set(list.map((f) => f.file ?? 'project')).size,
    ai: list.some((f) => f.ai),
  }));
  rows.sort((a, b) => RANK[a.worst] - RANK[b.worst] || b.list.length - a.list.length || a.rule.localeCompare(b.rule));
  const nw = Math.max(...rows.map((r) => String(r.list.length).length));
  const rw = Math.max(...rows.map((r) => r.rule.length));
  const fw = Math.max(...rows.map((r) => count(r.files, 'file').length));
  const under = ' '.repeat(4 + 2 + nw + 2);
  for (const r of rows) {
    const ex = r.list[0];
    const where = ex.file ? `e.g. ${ex.file}${ex.line ? `:${ex.line}` : ''}` : '';
    lines.push(`    ${paint[r.worst](ICON[r.worst])} ${c.bold(String(r.list.length).padStart(nw))}  ${r.rule.padEnd(rw)}  ${c.dim(count(r.files, 'file').padEnd(fw))}  ${c.dim(where)}${r.ai ? c.blue(' [ai]') : ''}`);
    const text = r.list.length > 1 && new Set(r.list.map(headline)).size > 1 ? `${headline(ex)} (and similar)` : headline(ex);
    for (const l of wrap(text, under.length)) lines.push(under + c.dim(l));
  }
  return lines;
}

/** All sections, in the order you'd act on them. Shared by check, fix and pr. Large reports are summarised unless all is set. */
export function formatSections(findings, { skip = [], all = false } = {}) {
  const s = sections(findings);
  const summary = !all && isLarge(findings);
  const lines = [];
  for (const key of ['now', 'ai', 'major', 'manual', 'fyi']) {
    if (!s[key].length || skip.includes(key)) continue;
    lines.push(...(summary ? renderSummarySection(key, s[key]) : renderSection(key, s[key])));
  }
  return lines.join('\n');
}

/** How to see more, after a summarised report. */
function summaryHint(findings) {
  const top = [...new Set(findings.filter((f) => f.severity !== 'info').map((f) => f.rule))][0];
  const dir = findings.find((f) => f.file?.includes('/'))?.file.split('/').slice(0, -1).join('/');
  const rows = [['drift --all', 'every finding in full']];
  if (top) rows.push([`drift --rule ${top}`, 'one kind']);
  if (dir) rows.push([`drift --path ${dir}`, 'one folder']);
  const w = Math.max(...rows.map(([cmd]) => cmd.length)) + 3;
  return ['', c.dim(`That's a summary of ${count(findings.length, 'finding')}. To see more:`), ...rows.map(([cmd, what]) => `  ${c.cyan(cmd.padEnd(w))}${c.dim(what)}`)];
}

/** Kept for callers that want a plain list (pr's leftovers). */
export function formatFindings(findings) {
  return formatSections(findings).replace(/^\n/, '');
}

function headlineCounts(findings) {
  const n = countBySeverity(findings);
  const files = new Set(findings.map((f) => f.file ?? 'project')).size;
  const parts = [];
  if (n.error) parts.push(c.red(`✖ ${count(n.error, 'error')}`));
  if (n.warn) parts.push(c.yellow(`▲ ${count(n.warn, 'warning')}`));
  if (n.info) parts.push(c.blue(`● ${n.info} info`));
  const problems = findings.length - n.info;
  const title = problems ? count(problems, 'problem') : count(n.info, 'note');
  return `${c.bold(title)} ${c.dim(`in ${count(files, 'file')}`)}    ${parts.join('   ')}`;
}

function nextSteps(s, { after = false, knownNow = 0 } = {}) {
  const steps = [];
  if (after) steps.push(['git diff', 'review what changed, then commit']);
  const these = s.now.length === 1 ? 'the fix' : `the ${s.now.length} fixes`;
  const ai = s.ai.length ? `${s.now.length ? ' and' : ''} have AI write ${s.ai.length === 1 ? 'one more' : `${s.ai.length} more`}` : '';
  if (s.now.length) steps.push(['drift fix', `apply ${these} marked "Fixable now"${ai}${knownNow ? `, plus ${knownNow} known from the baseline` : ''}`]);
  else if (s.ai.length) steps.push(['drift fix', `have AI write ${s.ai.length === 1 ? 'the fix' : `the ${s.ai.length} fixes`} marked "Fixable with AI"`]);
  else if (knownNow) steps.push(['drift fix', `apply ${knownNow} safe ${knownNow === 1 ? 'fix' : 'fixes'} to known problems from the baseline`]);
  if (s.major.length) {
    const deps = s.major.filter((f) => f.fix.kind === 'dep').map((f) => `${f.fix.name} → ${f.fix.version}`);
    steps.push(['drift fix --major', deps.length ? `also upgrade ${deps.slice(0, 2).join(', ')}${deps.length > 2 ? ` and ${deps.length - 2} more` : ''}` : 'also apply the major-version fixes']);
  }
  if (!after && (s.now.length || s.major.length)) steps.push(['drift pr', 'or get the same fixes as pull requests']);
  if (!steps.length) return [];
  const w = Math.max(...steps.map(([cmd]) => cmd.length)) + 3;
  return ['', c.bold('Next'), ...steps.map(([cmd, what]) => `  ${c.cyan(cmd.padEnd(w))}${c.dim(what)}`)];
}

function notesBlock(notes) {
  const out = [];
  for (const note of notes) wrap(note, 2).forEach((l, i) => out.push(c.dim(`${i ? ' ' : 'ℹ'} ${l}`)));
  return out.length ? ['', ...out] : [];
}

/** When AI is off for want of a key, say what it would add. */
function aiOffTip(result, s) {
  if (result.aiOff !== 'no-key') return null;
  const manual = s?.manual.filter((f) => !f.noAutoFix && f.file && f.file !== 'package.json').length ?? 0;
  return `AI is off: no API key. Run drift auth to turn it on, and drift will also read release notes for breaking changes${manual ? ` and write fixes for ${manual === 1 ? 'the problem' : `${manual} of the problems`} marked "Needs you"` : ''}.`;
}

function baselineLines(b, { all }) {
  if (!b) return [];
  const out = [];
  if (b.known.length) {
    out.push(c.dim(`+ ${count(b.known.length, 'known problem')} from the baseline${all ? ', included above' : ` · ${'drift --all'} includes them`}`));
  }
  if (b.gone) out.push(c.green(`✔ ${count(b.gone, 'baselined problem')} fixed since the baseline`) + c.dim(' · run drift baseline to lock that in'));
  return out;
}

export function formatCheck(result, { failOn = 'warn', all = false } = {}) {
  const { findings, notes, project, baseline } = result;
  if (!findings.length) {
    const deps = Object.keys({ ...project?.pkg?.dependencies, ...project?.pkg?.devDependencies }).length;
    const what = c.dim(` in ${count(project?.files.length ?? 0, 'source file')} and ${count(deps, 'dependency', 'dependencies')}.`);
    return [
      baseline?.known.length ? c.green('✔ No new drift') + what : c.green('✔ No drift found') + what,
      ...baselineLines(baseline, { all }),
      ...notesBlock(notes),
      ...nextSteps(sections([]), { knownNow: baseline ? sections(baseline.known).now.length : 0 }),
    ].join('\n');
  }
  const s = sections(findings);
  const head = baseline?.known.length ? headlineCounts(findings).replace(/(\d+ )(problems?|notes?)/, '$1new $2') : headlineCounts(findings);
  const out = [
    head,
    ...baselineLines(baseline, { all }),
    formatSections(findings, { all }),
    ...(isLarge(findings) && !all ? summaryHint(findings) : []),
    ...notesBlock(notes),
    ...nextSteps(s, { knownNow: baseline && !all ? sections(baseline.known).now.length : 0 }),
  ];

  const ai = findings.filter((f) => f.ai).length;
  const aside = ai
    ? `${ai} marked [ai] came from a model reading release notes. They never fail the build; --learn keeps the confirmed ones as rules.`
    : aiOffTip(result, s);
  if (aside) out.push('', ...wrap(aside, 0).map((l) => c.dim(l)));
  if (result.learned?.added.length) out.push(c.green(`✔ Saved ${plural(result.learned.added.length, 'learned rule')} to ${result.learned.file}.`));
  if (!findings.some((f) => isBlocking(f, failOn))) out.push(c.dim(`Nothing at or above "${failOn}", so this run passes.`));
  return out.join('\n');
}

/** What drift changed. Large sets are summarised per rule; git diff has the detail. */
function formatChanges(fixed, all = false) {
  if (!all && fixed.length > SUMMARY_AT) {
    const byRule = new Map();
    for (const f of fixed) {
      const key = f.fix.kind === 'dep' ? 'dependency upgrades' : f.rule;
      if (!byRule.has(key)) byRule.set(key, { n: 0, files: new Set() });
      byRule.get(key).n++;
      byRule.get(key).files.add(f.file);
    }
    const rows = [...byRule].sort((a, b) => b[1].n - a[1].n);
    const nw = Math.max(...rows.map(([, r]) => String(r.n).length));
    const rw = Math.max(...rows.map(([k]) => k.length));
    return ['', ...rows.map(([k, r]) => `    ${c.bold(String(r.n).padStart(nw))}  ${k.padEnd(rw)}  ${c.dim(count(r.files.size, 'file'))}`), '', c.dim('    git diff shows every change; drift fix --all lists them here.')];
  }
  return formatChangesInFull(fixed);
}

function formatChangesInFull(fixed) {
  const out = [];
  let file;
  const width = Math.max(3, ...fixed.map((f) => String(f.line ?? '').length));
  for (const f of sortFindings(fixed)) {
    if (f.file !== file) {
      out.push('', `  ${c.bold(c.cyan(f.file))}`);
      file = f.file;
    }
    const lines = f.fix.kind === 'dep'
      ? [c.red(`- "${f.fix.name}": "${f.fix.from}"`), c.green(`+ "${f.fix.name}": "${f.fix.to}"`)]
      : f.preview
        ? [...f.preview.before.map((l) => c.red(`- ${l}`)), ...f.preview.after.map((l) => c.green(`+ ${l}`))]
        : [headline(f)];
    const pos = f.fix.kind === 'dep' ? '' : String(f.line ?? '');
    lines.forEach((l, i) => out.push(`    ${c.dim((i ? '' : pos).padStart(width))}  ${l}`));
  }
  return out;
}

/** The useful part of a failed test run: the error lines, not the stack. */
export function briefOutput(text = '') {
  const lines = text.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim() && !/^\s+at /.test(l) && l.trim() !== '}' && !/^\s*code: '/.test(l));
  const errors = lines.filter((l) => /error|fail|✖|not ok|assert|expected/i.test(l) && !/^>/.test(l.trim()));
  const kept = (errors.length ? errors : lines).slice(-4);
  const max = Math.max(60, (cols() || 148) - 8);
  return kept.map((l) => (l.length > max ? `${l.slice(0, max - 1)}…` : l)).join('\n');
}

export function formatFix(res, { all = false } = {}) {
  const out = [];
  if (res.dryRun) {
    if (res.wouldFix.length) out.push(c.bold(`Would fix ${count(res.wouldFix.length, 'problem')}`) + c.dim('  (nothing has been changed)'), ...formatChanges(res.wouldFix, all));
    else out.push('Nothing to fix automatically.');
    if (res.remaining.length) out.push('', c.dim(`${count(res.remaining.length, 'finding')} would remain.`));
    return out.join('\n');
  }

  if (res.install && !res.install.ok) out.push(c.red(`✖ ${res.install.command} failed, so every change was undone.`), c.dim(briefOutput(res.install.output).replace(/^/gm, '  ')), '');
  if (res.reverted && res.verify && !res.verify.ok) {
    out.push(c.red(`✖ Your tests failed after fixing (${res.verify.command}), so every change was undone.`), c.dim(briefOutput(res.verify.output).replace(/^/gm, '  ')), c.dim(`  Run ${res.verify.command} to see the full output.`), '');
  }
  if (res.fixed.length) {
    const verdict = res.verify?.ran
      ? c.green(` · your tests passed (${res.verify.command})`)
      : res.verify
        ? c.yellow(` · not verified: ${res.verify.reason}`)
        : '';
    out.push(`${c.green('✔')} ${c.bold(`Fixed ${count(res.fixed.length, 'problem')} in ${count(res.files.length, 'file')}`)}${verdict}`, ...formatChanges(res.fixed, all));
  }
  // Groups that broke the tests on their own were undone; everything else was kept.
  for (const g of res.failedGroups ?? []) {
    out.push('', `${c.red('✖')} ${c.bold(`Undid the ${g.group} fixes (${g.count})`)}${c.red(` · your tests failed with them${g.command ? ` (${g.command})` : ''}`)}`);
    if (g.output) out.push(c.dim(briefOutput(g.output).replace(/^/gm, '    ')));
  }
  if (res.ai) {
    const a = res.ai;
    if (a.changes.length) {
      const fixedNow = new Set(a.changes.map((ch) => `${ch.file}|${ch.problem}`)).size;
      const verdict = res.verify?.ran ? c.green(` · your tests passed (${res.verify.command})`) : '';
      out.push('', `${c.green('✔')} ${c.bold(`AI fixed ${fixedNow} of ${count(a.attempted, 'problem')}`)}${verdict}${c.dim(`  ${a.model}`)}`);
      let file;
      for (const ch of [...a.changes].sort((x, y) => x.file.localeCompare(y.file) || x.line - y.line)) {
        if (ch.file !== file) {
          out.push('', `  ${c.bold(c.cyan(ch.file))}`);
          file = ch.file;
        }
        const cut = (t) => {
          const lines = t.replace(/\n$/, '').split('\n');
          return lines.length > 6 ? [...lines.slice(0, 6), '…'] : lines;
        };
        const before = cut(ch.before);
        const after = cut(ch.after);
        const indent = Math.min(...[...before, ...after].filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length));
        before.forEach((l, i) => out.push(`    ${c.dim((i ? '' : String(ch.line)).padStart(4))}  ${c.red(`- ${l.slice(indent)}`)}`));
        after.forEach((l) => out.push(`          ${c.green(`+ ${l.slice(indent)}`)}`));
      }
    } else if (!a.error) {
      out.push('', c.dim(`AI looked at ${count(a.attempted, 'problem')} and found no safe fix.`));
    }
    for (const f of a.failures) {
      out.push('', `${c.red('✖')} ${c.bold(`Undid an AI fix for ${count(f.count, 'problem')}`)}${c.red(` · your tests failed with it${f.command ? ` (${f.command})` : ''}`)}`);
      if (f.output) out.push(c.dim(briefOutput(f.output).replace(/^/gm, '    ')));
    }
    if (a.error) out.push('', c.yellow(`! AI fixing stopped: ${a.error}`));
  }
  if (res.agent) {
    const a = res.agent;
    const batches = a.batches > 1 ? ` in ${a.batches} batches` : '';
    out.push('', a.reverted
      ? c.red(`✖ The agent's changes broke your tests and were undone (${a.command}).`)
      : `${c.green('✔')} The agent resolved ${a.resolved} of ${count(a.attempted, 'finding')}${batches}${a.failedBatches ? c.yellow(` · ${count(a.failedBatches, 'batch', 'batches')} undone because the tests failed`) : ''}.`);
  }
  for (const s of res.snapshots) out.push(c.dim(`${s.isNew ? 'Created' : 'Updated'} API baseline ${s.file}`));

  if (res.remaining.length) {
    out.push('', `${c.bold('Still to do')} ${c.dim(`(${res.remaining.length})`)}`, formatSections(res.remaining, { all }));
    if (isLarge(res.remaining) && !all) out.push(...summaryHint(res.remaining));
  } else if (!res.reverted) {
    out.push('', c.green('✔ No drift left.'));
  }
  const tip = aiOffTip(res, sections(res.remaining));
  out.push(...notesBlock(res.notes), ...nextSteps(sections(res.remaining), { after: res.fixed.length > 0 || Boolean(res.ai?.changes.length) }));
  if (tip) out.push('', ...wrap(tip, 0).map((l) => c.dim(l)));
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const GROUP_TITLES = {
  deps: (n) => `move off ${n} deprecated ${n === 1 ? 'dependency' : 'dependencies'}`,
  node: (n) => `replace deprecated Node.js APIs (${n})`,
  agent: (n) => `fix ${plural(n, 'deprecation')} without a mechanical fix`,
  ai: (n) => `fix ${plural(n, 'deprecation')} with AI`,
  all: (n) => `fix ${plural(n, 'drift finding')}`,
};

export function prTitle(group, findings) {
  if (group.startsWith('deps-major-')) {
    const f = findings[0];
    return `drift: upgrade ${f.fix.name} to ${f.fix.version}`;
  }
  const make = GROUP_TITLES[group] ?? ((n) => `update deprecated ${group} usage (${n})`);
  return `drift: ${make(findings.length)}`;
}

export function prBody(group, findings, check, extra = {}) {
  const rows = findings.map((f) => {
    const where = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\`` : '';
    const change = f.fix?.kind === 'dep' ? `\`${f.fix.name}\` ${f.fix.from} → ${f.fix.to}` : f.message;
    const ref = f.url ? ` ([reference](${f.url}))` : '';
    return `| ${LABEL[f.severity]} | ${where} | ${change.replace(/\|/g, '\\|')}${ref} | \`${f.rule}\` |`;
  });
  const verified = !check
    ? '_Not run._'
    : check.ran
      ? `\`${check.command}\` ${check.ok ? 'passed ✅' : 'failed ❌'}`
      : `_Skipped: ${check.reason}._`;
  return [
    'Drift Guard found dependencies or API usage in this repository that are deprecated or removed, and this pull request fixes them.',
    '',
    '### Changes',
    '',
    '| Severity | Where | What | Rule |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    ...(extra.agent ? [`These changes were written by the configured agent (\`${extra.agent}\`), not by a mechanical codemod. Review them with that in mind.`, ''] : []),
    ...(extra.ai ? [`These changes were written by an AI model (\`${extra.ai}\`) and kept only because your tests passed with them. Review them as you would any contributor's.`, ''] : []),
    '### Verification',
    '',
    verified,
    '',
    '---',
    'Opened by drift-guard. To silence a finding, add `// drift-ignore-next-line <rule>` above it or list the rule under `ignore.rules` in `drift.config.json`.',
    '',
  ].join('\n');
}

const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** GitHub Actions workflow commands: findings appear as annotations on the pull request diff. */
export function formatGithub(findings) {
  const level = { error: 'error', warn: 'warning', info: 'notice' };
  return findings
    .filter((f) => f.file)
    .map((f) => `::${level[f.severity]} file=${escProp(f.file)},line=${f.line ?? 1}${f.col ? `,col=${f.col}` : ''},title=${escProp(f.rule)}::${esc(f.message)}`)
    .join('\n');
}

/** Markdown for the job summary page. */
export function formatSummary(findings) {
  if (!findings.length) return '### drift\n\nNo drift found. ✅\n';
  const rows = findings.slice(0, 100).map((f) => `| ${LABEL[f.severity]} | \`${f.file ?? ''}${f.line ? `:${f.line}` : ''}\` | ${f.message.replace(/\|/g, '\\|')} | \`${f.rule}\` |`);
  const more = findings.length > 100 ? [`\n…and ${findings.length - 100} more.`] : [];
  return ['### drift', '', summaryLine(findings), '', '| Severity | Where | What | Rule |', '| --- | --- | --- | --- |', ...rows, ...more, ''].join('\n');
}

