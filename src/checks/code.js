import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { makeFinding } from '../findings.js';
import { applyEdits } from '../fix/apply.js';
import { SILENT } from '../progress.js';
import { builtinModules } from 'node:module';
import { collectBindings, importedModule, literalText, resolveRef } from '../rules/index.js';

const COMPILER_OPTIONS = {
  allowJs: true,
  checkJs: false,
  noEmit: true,
  skipLibCheck: true,
  strict: false,
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.Preserve,
  esModuleInterop: true,
  allowSyntheticDefaultImports: true,
  resolveJsonModule: true,
  allowImportingTsExtensions: true,
  maxNodeModuleJsDepth: 0,
};

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const posix = (p) => p.split(path.sep).join('/');

/** Best-effort HTTP method for a URL literal passed as the first argument of a call. */
function httpMethodFor(node) {
  const call = node.parent;
  if (!call || !ts.isCallExpression(call) || call.arguments[0] !== node) return null;
  const callee = call.expression;
  if (ts.isPropertyAccessExpression(callee)) {
    const name = callee.name.text.toUpperCase();
    if (HTTP_METHODS.has(name)) return name; // axios.get(url), client.post(url)
  }
  const opts = call.arguments[1];
  if (opts && ts.isObjectLiteralExpression(opts)) {
    for (const p of opts.properties) {
      if (ts.isPropertyAssignment(p) && p.name.getText() === 'method') {
        return ts.isStringLiteralLike(p.initializer) ? p.initializer.text.toUpperCase() : null;
      }
    }
    if (ts.isIdentifier(callee) && callee.text === 'fetch') return 'GET';
  }
  if (!opts && ts.isIdentifier(callee) && callee.text === 'fetch') return 'GET';
  return null;
}

const BUILTINS = new Set(builtinModules);
/** 'lodash/fp' → 'lodash', '@scope/pkg/sub' → '@scope/pkg'; null for relative paths and Node built-ins. */
export function packageName(specifier) {
  if (!specifier || /^[./]/.test(specifier) || specifier.startsWith('node:') || specifier.startsWith('#')) return null;
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return BUILTINS.has(name) ? null : name;
}

const MAX_PREVIEW = 100;

/** The affected line(s) before and after a fix, for the report. Null if the change spans more than three lines. */
export function previewEdit(text, edits) {
  const lo = Math.min(...edits.map((e) => e.start));
  const hi = Math.max(...edits.map((e) => e.end));
  const start = text.lastIndexOf('\n', lo - 1) + 1;
  let end = text.indexOf('\n', hi);
  if (end < 0) end = text.length;
  const before = text.slice(start, end);
  const after = applyEdits(before, edits.map((e) => ({ ...e, start: e.start - start, end: e.end - start }))).text;
  const b = before.split('\n');
  const a = after.split('\n');
  if (b.length > 3 || a.length > 3) return null;
  const indent = Math.min(...[...b, ...a].filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length));
  // On a long line, show the same window of both versions, starting a little before the change.
  const col = lo - start - indent;
  const from = b.length === 1 && b[0].length - indent > MAX_PREVIEW ? Math.max(0, col - 30) : 0;
  const cut = (line) => {
    let t = line.slice(indent).slice(from);
    if (from) t = `…${t}`;
    return t.length > MAX_PREVIEW ? `${t.slice(0, MAX_PREVIEW - 1)}…` : t;
  };
  return { before: b.map(cut), after: a.map(cut) };
}

function ignoreDirectives(text) {
  const next = new Map(); // 1-based line → Set of rule ids, or true for all
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const m = /(?:\/\/|\/\*)\s*drift-ignore-next-line(?:\s+([\w/,*@. -]+?))?\s*(?:\*\/)?\s*$/.exec(line);
    if (m) next.set(i + 2, m[1] ? new Set(m[1].split(/[,\s]+/).filter(Boolean)) : true);
  });
  return { file: /^\s*(?:\/\/|\/\*)\s*drift-ignore-file/m.test(text), next, lines };
}

function packageOf(fileName) {
  const i = fileName.lastIndexOf('/node_modules/');
  if (i < 0) return null;
  const parts = fileName.slice(i + '/node_modules/'.length).split('/');
  const name = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
  return name === '@types/node' ? 'node' : name.replace(/^@types\//, '');
}

function deprecationOf(tags) {
  const tag = tags?.find((t) => t.name === 'deprecated');
  if (!tag) return null;
  return (tag.text ?? []).map((p) => p.text).join('').replace(/\s+/g, ' ').trim();
}

/** Uses of symbols whose declarations in a dependency carry an @deprecated JSDoc tag. */
function typeAwareVisitor(program, checker, sf, emit) {
  const external = (decl) => {
    const file = decl.getSourceFile();
    if (program.isSourceFileDefaultLibrary(file)) return 'lib';
    if (program.isSourceFileFromExternalLibrary(file) || file.fileName.includes('/node_modules/')) return packageOf(file.fileName) ?? 'dependency';
    return null;
  };

  return (node) => {
    if (!ts.isIdentifier(node)) return;
    const parent = node.parent;
    if (!parent || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return;
    if (parent.name === node && !ts.isPropertyAccessExpression(parent)) return; // declaration name

    const expr = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
    const call = expr.parent && (ts.isCallExpression(expr.parent) || ts.isNewExpression(expr.parent)) && expr.parent.expression === expr ? expr.parent : null;

    let pkg = null;
    let note = null;
    try {
      if (call) {
        const sig = checker.getResolvedSignature(call);
        const decl = sig?.declaration;
        const text = decl && deprecationOf(sig.getJsDocTags());
        if (text !== null && decl && (pkg = external(decl))) note = text;
      }
      if (note === null) {
        let sym = checker.getSymbolAtLocation(node);
        if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
        const decls = sym?.declarations ?? [];
        if (!decls.length) return;
        const sources = decls.map(external);
        if (!sources.every(Boolean) || !decls.every((d) => ts.getJSDocDeprecatedTag(d))) return;
        pkg = sources[0];
        note = deprecationOf(sym.getJsDocTags(checker)) ?? '';
      }
    } catch {
      return; // the checker can throw on malformed code; a lint pass should never crash on it
    }
    if (note === null || !pkg) return;
    emit({ node: expr, name: node.text, pkg, note });
  };
}

export function scanCode(project, config, rules, { types = true, progress = SILENT } = {}) {
  const notes = [];
  const findings = [];
  const strings = [];
  const imports = new Map(); // file → Set of package names it imports
  const absFiles = project.files.map((f) => posix(path.join(project.root, f)));

  let program = null;
  let checker = null;
  if (types && config.checks.types && absFiles.length) {
    progress.step(`Resolving types across ${absFiles.length} source files`);
    program = ts.createProgram(absFiles, COMPILER_OPTIONS, ts.createCompilerHost(COMPILER_OPTIONS, true));
    checker = program.getTypeChecker();
    const declared = Object.keys({ ...project.pkg?.dependencies, ...project.pkg?.devDependencies }).length;
    if (declared && !project.hasNodeModules) notes.push('node_modules not found: type-aware deprecation checks need installed dependencies (run your package manager\'s install).');
  }

  progress.step(`Scanning ${absFiles.length} source files with ${rules.length} rules`);
  project.files.forEach((rel, index) => {
    if (index % 25 === 0) progress.detail(`${index}/${absFiles.length}`);
    const abs = absFiles[index];
    const sf = program?.getSourceFile(abs) ?? ts.createSourceFile(abs, fs.readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true);
    const ignore = ignoreDirectives(sf.text);
    if (ignore.file) return;

    const bindings = collectBindings(sf);
    const raw = [];
    const push = (f, node) => {
      const start = node.getStart(sf);
      const pos = sf.getLineAndCharacterOfPosition(start);
      raw.push({ ...f, file: rel, line: pos.line + 1, col: pos.character + 1, start, end: node.getEnd(), snippet: ignore.lines[pos.line]?.trim().slice(0, 160) });
    };

    const active = rules.map((rule) => ({
      rule,
      ctx: {
        ts,
        sf,
        file: rel,
        bindings,
        ref: (expr) => resolveRef(expr, bindings),
        text: (node) => node.getText(sf),
        report: ({ node, message, severity, detail, fix }) =>
          push(
            {
              rule: rule.id,
              group: rule.pack,
              severity: severity ?? rule.severity ?? 'warn',
              url: rule.url,
              noAutoFix: rule.noAutoFix || undefined,
              message,
              detail,
              fix: fix ? { kind: 'edit', level: fix.level ?? 'safe', edits: fix.edits } : null,
            },
            node,
          ),
      },
    }));

    const typed = [];
    const typeVisit = checker
      ? typeAwareVisitor(program, checker, sf, ({ node, name, pkg, note }) => {
          if (config.ignore.packages.includes(pkg)) return;
          const lib = pkg === 'lib';
          const start = node.getStart(sf);
          typed.push({ start, end: node.getEnd(), node, name, pkg, note, lib });
        })
      : null;

    const visit = (node) => {
      for (const { rule, ctx } of active) {
        try {
          rule.visit(node, ctx);
        } catch (err) {
          notes.push(`rule ${rule.id} failed on ${rel}: ${err.message}`);
        }
      }
      const pkg = packageName(importedModule(node)?.name);
      if (pkg) {
        if (!imports.has(rel)) imports.set(rel, new Set());
        imports.get(rel).add(pkg);
      }
      const text = literalText(node);
      if (text !== null && text.length > 1) {
        strings.push({ file: rel, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, text, method: httpMethodFor(node) });
      }
      typeVisit?.(node);
      ts.forEachChild(node, visit);
    };
    visit(sf);

    // A pack rule (with a precise message and maybe a fix) wins over the generic type-aware finding.
    const seen = new Set();
    for (const t of typed) {
      if (raw.some((r) => r.start <= t.end && r.end >= t.start)) continue;
      if (seen.has(t.start)) continue;
      seen.add(t.start);
      push(
        {
          rule: t.lib ? 'types/deprecated-lib' : 'types/deprecated',
          group: 'types',
          severity: t.lib ? 'info' : 'warn',
          package: t.lib ? undefined : t.pkg,
          message: `\`${t.name}\` ${t.lib ? '(JavaScript standard library)' : `from ${t.pkg}`} is marked @deprecated${t.note ? `: ${t.note}` : ''}`,
          fix: null,
        },
        t.node,
      );
    }

    for (const f of raw) {
      const directive = ignore.next.get(f.line);
      if (directive === true || directive?.has(f.rule)) continue;
      if (f.fix?.kind === 'edit') f.preview = previewEdit(sf.text, f.fix.edits) ?? undefined;
      findings.push(makeFinding(f));
    }
  });

  progress.detail(`${findings.length} findings`);
  return { findings, strings, imports, notes };
}

/** External hosts referenced from URL literals, with usage counts. */
export function hostsFrom(strings) {
  const hosts = new Map();
  for (const s of strings) {
    for (const m of s.text.matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?::\d+)?/gi)) {
      const host = m[1].toLowerCase();
      const entry = hosts.get(host) ?? { host, count: 0, files: new Set() };
      entry.count++;
      entry.files.add(s.file);
      hosts.set(host, entry);
    }
  }
  return [...hosts.values()].sort((a, b) => b.count - a.count);
}
