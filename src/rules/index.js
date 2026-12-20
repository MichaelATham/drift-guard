import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { nodeRules } from './packs/node.js';

/*
 * Rule interface (what packs and plugins export):
 *   { id, pack, severity, url, visit(node, ctx) }
 * ctx: { ts, sf, file, bindings, ref(expr), text(node), report({ node, message, severity?, detail?, fix? }) }
 * fix: { level: 'safe' | 'major', edits: [{ start, end, text }] }
 */

export const normModule = (m) => m.replace(/^node:/, '');

/** `require('x')` → 'x' (as written), otherwise null. */
export function requireArg(node) {
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'require' &&
    node.arguments.length === 1 &&
    ts.isStringLiteralLike(node.arguments[0])
  ) {
    return node.arguments[0].text;
  }
  return null;
}

function requireTarget(expr) {
  const direct = requireArg(expr);
  if (direct) return { module: normModule(direct), export: '*' };
  if (ts.isPropertyAccessExpression(expr)) {
    const inner = requireArg(expr.expression);
    if (inner) return { module: normModule(inner), export: expr.name.text };
  }
  return null;
}

/**
 * Map local names to what they import: `const util = require('util')`, `import { parse } from 'node:url'`, ...
 * File-level and syntactic by design: no scope analysis, so a shadowed name can be misattributed.
 */
export function collectBindings(sf) {
  const bindings = new Map();
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.importClause) {
      const module = normModule(node.moduleSpecifier.text);
      const { name, namedBindings } = node.importClause;
      if (name) bindings.set(name.text, { module, export: '*' });
      if (namedBindings && ts.isNamespaceImport(namedBindings)) bindings.set(namedBindings.name.text, { module, export: '*' });
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const el of namedBindings.elements) bindings.set(el.name.text, { module, export: (el.propertyName ?? el.name).text });
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const target = requireTarget(node.initializer);
      if (target && ts.isIdentifier(node.name)) bindings.set(node.name.text, target);
      else if (target && target.export === '*' && ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const exported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
          bindings.set(el.name.text, { module: target.module, export: exported });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return bindings;
}

/** Resolve `util.isArray`, `fs.promises.rmdir`, a destructured `parse`, ... to { module, export }. */
export function resolveRef(expr, bindings) {
  if (ts.isIdentifier(expr)) return bindings.get(expr.text) ?? null;
  if (ts.isPropertyAccessExpression(expr)) {
    const inner = requireTarget(expr.expression) ?? resolveRef(expr.expression, bindings);
    if (!inner) return null;
    return { module: inner.module, export: inner.export === '*' ? expr.name.text : `${inner.export}.${expr.name.text}` };
  }
  return null;
}

/** Text of a string or template literal; `${...}` holes become `{}`. Null for anything else. */
export function literalText(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => `{}${s.literal.text}`).join('');
  return null;
}

/** The module named by an import declaration or require call, exactly as written. */
export function importedModule(node) {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) return { name: node.moduleSpecifier.text, node: node.moduleSpecifier };
  const req = requireArg(node);
  return req ? { name: req, node: node.arguments[0] } : null;
}

const fill = (template, vars) => template.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);

/** Turn a declarative (JSON) rule into a rule object. See SPEC.md §6. */
export function compileRule(def, now = new Date()) {
  if (!def?.id || !def.kind) throw new Error(`rule needs "id" and "kind": ${JSON.stringify(def)}`);
  const pack = def.pack ?? def.id.split('/')[0];
  const sunsetPassed = def.sunset && new Date(def.sunset) <= now;
  const severity = sunsetPassed ? 'error' : (def.severity ?? 'warn');
  const base = { id: def.id, pack, severity, url: def.url, declarative: true, noAutoFix: Boolean(def.noAutoFix) };
  const message = (vars) => fill(def.message ?? `${def.id} matched "{match}"`, vars);
  const level = def.fixLevel ?? 'safe';

  if (def.kind === 'string') {
    // "dated" maps a value to the day it stops working: before that day it is a warning, after it an error.
    const dated = def.dated ?? {};
    const values = def.values || def.dated ? new Set([...(def.values ?? []), ...Object.keys(dated)]) : null;
    const pattern = def.pattern ? new RegExp(def.pattern) : null;
    if (!values && !pattern) throw new Error(`rule ${def.id}: "string" rules need "values", "dated" or "pattern"`);
    return {
      ...base,
      visit(node, ctx) {
        const text = literalText(node);
        if (text === null) return;
        // Module specifiers are the import rule's business.
        if (node.parent && (ts.isImportDeclaration(node.parent) || requireArg(node.parent))) return;
        if (!(values?.has(text) || pattern?.test(text))) return;
        const plain = !ts.isTemplateExpression(node);
        const fix =
          def.replaceWith !== undefined && plain && values?.has(text)
            ? { level, edits: [{ start: node.getStart(ctx.sf) + 1, end: node.getEnd() - 1, text: def.replaceWith }] }
            : null;
        const day = dated[text];
        const gone = day ? new Date(day) <= now : null;
        const when = day ? (gone ? `stopped working on ${day}` : `stops working on ${day}`) : 'is no longer available';
        ctx.report({ node, message: message({ match: text, when }), severity: day ? (gone ? 'error' : 'warn') : undefined, detail: def.detail, fix });
      },
    };
  }

  if (def.kind === 'call') {
    if (!def.module || !def.export) throw new Error(`rule ${def.id}: "call" rules need "module" and "export"`);
    return {
      ...base,
      visit(node, ctx) {
        if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return;
        const ref = ctx.ref(node.expression);
        if (!ref || ref.module !== def.module || ref.export !== def.export) return;
        const fix = def.replaceCallee
          ? { level, edits: [{ start: node.expression.getStart(ctx.sf), end: node.expression.getEnd(), text: def.replaceCallee }] }
          : null;
        ctx.report({ node: node.expression, message: message({ match: `${def.module}.${def.export}` }), detail: def.detail, fix });
      },
    };
  }

  if (def.kind === 'import') {
    if (!def.module) throw new Error(`rule ${def.id}: "import" rules need "module"`);
    return {
      ...base,
      visit(node, ctx) {
        const imp = importedModule(node);
        if (!imp || normModule(imp.name) !== def.module) return;
        const fix = def.replaceModule
          ? { level, edits: [{ start: imp.node.getStart(ctx.sf) + 1, end: imp.node.getEnd() - 1, text: def.replaceModule }] }
          : null;
        ctx.report({ node: imp.node, message: message({ match: imp.name }), detail: def.detail, fix });
      },
    };
  }

  throw new Error(`rule ${def.id}: unknown kind "${def.kind}"`);
}

function readRuleFile(file) {
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(json) ? json : (json.rules ?? []);
}

/** Built-in packs + .drift/rules/*.json + config.rules + config.plugins. */
export async function loadRules(config, root, now = new Date()) {
  const defs = readRuleFile(new URL('./packs/providers.json', import.meta.url));
  const localDir = path.join(root, '.drift', 'rules');
  if (fs.existsSync(localDir)) {
    for (const name of fs.readdirSync(localDir).sort()) {
      if (name.endsWith('.json')) defs.push(...readRuleFile(path.join(localDir, name)));
    }
  }
  defs.push(...(config.rules ?? []));

  const rules = [...nodeRules, ...defs.map((d) => compileRule(d, now))];
  for (const plugin of config.plugins ?? []) {
    const mod = await import(pathToFileURL(path.resolve(root, plugin)).href);
    rules.push(...(mod.rules ?? mod.default?.rules ?? []));
  }
  const off = new Set(config.ignore.rules ?? []);
  return rules.filter((r) => !off.has(r.id) && !off.has(`${r.pack}/*`));
}
