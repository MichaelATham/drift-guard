import ts from 'typescript';
import { importedModule } from '../index.js';

// Deprecated Node.js built-in APIs. Codes refer to https://nodejs.org/api/deprecations.html
const DOCS = 'https://nodejs.org/api/deprecations.html';
const rule = (r) => ({ pack: 'node', severity: 'warn', url: DOCS, ...r });
const calleeEdit = (node, ctx, text) => ({ start: node.expression.getStart(ctx.sf), end: node.expression.getEnd(), text });
const isCall = (node) => ts.isCallExpression(node) || ts.isNewExpression(node);

const TYPEOF = { isBoolean: 'boolean', isNumber: 'number', isString: 'string', isSymbol: 'symbol', isFunction: 'function' };
const COMPARE = { isNull: '=== null', isUndefined: '=== undefined', isNullOrUndefined: '== null' };
const UTIL_TYPES = new Set(['isDate', 'isRegExp']);
const UTIL_OTHER = new Set(['isObject', 'isPrimitive', 'isError']);

export const nodeRules = [
  rule({
    id: 'node/new-buffer',
    visit(node, ctx) {
      if (!isCall(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'Buffer') return;
      const bound = ctx.bindings.get('Buffer');
      if (bound && bound.module !== 'buffer') return;
      const arg = node.arguments?.[0];
      const method = !arg
        ? null
        : ts.isNumericLiteral(arg)
          ? 'alloc'
          : ts.isStringLiteralLike(arg) || ts.isTemplateExpression(arg) || ts.isArrayLiteralExpression(arg)
            ? 'from'
            : null;
      ctx.report({
        node,
        message: 'The Buffer() constructor is deprecated (DEP0005); use Buffer.from() or Buffer.alloc()',
        detail: method ? undefined : 'Not auto-fixed: the right replacement depends on whether the argument is a size (Buffer.alloc) or data (Buffer.from).',
        fix: method && { level: 'safe', edits: [{ start: node.getStart(ctx.sf), end: node.expression.getEnd(), text: `Buffer.${method}` }] },
      });
    },
  }),

  rule({
    id: 'node/util-is',
    visit(node, ctx) {
      if (!ts.isCallExpression(node)) return;
      const ref = ctx.ref(node.expression);
      if (ref?.module !== 'util') return;
      const name = ref.export;
      const arg = node.arguments.length === 1 ? ctx.text(node.arguments[0]) : null;
      const whole = (text) => ({ level: 'safe', edits: [{ start: node.getStart(ctx.sf), end: node.getEnd(), text }] });
      let fix = null;
      let instead;
      if (name === 'isArray') {
        instead = 'Array.isArray()';
        fix = { level: 'safe', edits: [calleeEdit(node, ctx, 'Array.isArray')] };
      } else if (name === 'isBuffer') {
        instead = 'Buffer.isBuffer()';
        fix = { level: 'safe', edits: [calleeEdit(node, ctx, 'Buffer.isBuffer')] };
      } else if (TYPEOF[name]) {
        instead = `typeof value === '${TYPEOF[name]}'`;
        fix = arg && whole(`(typeof ${arg} === '${TYPEOF[name]}')`);
      } else if (COMPARE[name]) {
        instead = `value ${COMPARE[name]}`;
        fix = arg && whole(`(${arg} ${COMPARE[name]})`);
      } else if (UTIL_TYPES.has(name)) {
        instead = `util.types.${name}()`;
        if (ts.isPropertyAccessExpression(node.expression)) {
          const at = node.expression.name.getStart(ctx.sf);
          fix = { level: 'safe', edits: [{ start: at, end: at, text: 'types.' }] };
        }
      } else if (UTIL_OTHER.has(name)) {
        instead = 'an explicit check';
      } else return;
      ctx.report({
        node: node.expression,
        message: `util.${name}() is deprecated and was removed in Node.js 23; use ${instead}`,
        fix,
      });
    },
  }),

  rule({
    id: 'node/util-extend',
    visit(node, ctx) {
      if (!ts.isCallExpression(node)) return;
      const ref = ctx.ref(node.expression);
      if (ref?.module !== 'util' || ref.export !== '_extend') return;
      ctx.report({
        node: node.expression,
        message: 'util._extend() is deprecated (DEP0060); use Object.assign()',
        fix: { level: 'safe', edits: [calleeEdit(node, ctx, 'Object.assign')] },
      });
    },
  }),

  rule({
    id: 'node/fs-rmdir-recursive',
    visit(node, ctx) {
      if (!ts.isCallExpression(node)) return;
      const ref = ctx.ref(node.expression);
      if (!ref) return;
      const key = `${ref.module}:${ref.export}`;
      const to = { 'fs:rmdir': 'rm', 'fs:rmdirSync': 'rmSync', 'fs:promises.rmdir': 'rm', 'fs/promises:rmdir': 'rm' }[key];
      if (!to) return;
      const opts = node.arguments[1];
      const recursive =
        opts &&
        ts.isObjectLiteralExpression(opts) &&
        opts.properties.some(
          (p) => ts.isPropertyAssignment(p) && p.name.getText(ctx.sf) === 'recursive' && p.initializer.kind === ts.SyntaxKind.TrueKeyword,
        );
      if (!recursive) return;
      const prop = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : null;
      ctx.report({
        node: node.expression,
        message: `fs.${ref.export.split('.').pop()}() with { recursive: true } is deprecated (DEP0147); use fs.${to}()`,
        fix: prop && { level: 'safe', edits: [{ start: prop.getStart(ctx.sf), end: prop.getEnd(), text: to }] },
      });
    },
  }),

  rule({
    id: 'node/url-parse',
    visit(node, ctx) {
      if (!ts.isCallExpression(node)) return;
      const ref = ctx.ref(node.expression);
      if (ref?.module !== 'url' || ref.export !== 'parse') return;
      ctx.report({
        node: node.expression,
        message: 'url.parse() is deprecated (DEP0169); use the WHATWG URL API (new URL())',
        detail: 'Not auto-fixed: the WHATWG URL constructor, new URL(), needs a base for relative input and returns a different shape.',
      });
    },
  }),

  rule({
    id: 'node/fs-exists',
    visit(node, ctx) {
      if (!ts.isCallExpression(node)) return;
      const ref = ctx.ref(node.expression);
      if (ref?.module !== 'fs' || ref.export !== 'exists') return;
      ctx.report({
        node: node.expression,
        message: 'fs.exists() is deprecated; use fs.access() or fs.existsSync()',
        detail: 'Not auto-fixed: the callback signature differs (no error-first argument).',
      });
    },
  }),

  rule({
    id: 'node/crypto-createcipher',
    severity: 'error',
    visit(node, ctx) {
      if (!ts.isCallExpression(node)) return;
      const ref = ctx.ref(node.expression);
      if (ref?.module !== 'crypto' || !['createCipher', 'createDecipher'].includes(ref.export)) return;
      ctx.report({
        node: node.expression,
        message: `crypto.${ref.export}() was removed in Node.js 22 (DEP0106); use crypto.${ref.export}iv() with an explicit key and IV`,
        detail: 'Not auto-fixed: key derivation and IV handling must be chosen deliberately, and existing ciphertext needs a migration path.',
      });
    },
  }),

  rule({
    id: 'node/deprecated-module',
    visit(node, ctx) {
      const imp = importedModule(node);
      if (!imp) return;
      const why = {
        punycode: 'the built-in punycode module is deprecated (DEP0040); use the userland "punycode/" package or URL APIs',
        'node:punycode': 'the built-in punycode module is deprecated (DEP0040); use the userland "punycode/" package or URL APIs',
        domain: 'the domain module is deprecated (DEP0032); use AsyncLocalStorage or explicit error handling',
        'node:domain': 'the domain module is deprecated (DEP0032); use AsyncLocalStorage or explicit error handling',
        sys: 'the sys module is deprecated (DEP0025); use util',
        'node:sys': 'the sys module is deprecated (DEP0025); use util',
      }[imp.name];
      if (why) ctx.report({ node: imp.node, message: `Importing "${imp.name}": ${why}` });
    },
  }),
];
