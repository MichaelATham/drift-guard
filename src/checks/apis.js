import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { makeFinding } from '../findings.js';
import { matchesAny } from '../util.js';

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const isUrl = (s) => /^https?:\/\//i.test(s);
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export const snapshotPath = (root, name) => path.join(root, '.drift', 'apis', `${slug(name)}.json`);

export async function loadSpec(api, root, ctx) {
  let text;
  if (isUrl(api.spec)) {
    if (ctx.offline) return null;
    const res = await fetch(api.spec, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`${api.spec} answered ${res.status}`);
    text = await res.text();
  } else {
    text = fs.readFileSync(path.resolve(root, api.spec), 'utf8');
  }
  return text.trimStart().startsWith('{') ? JSON.parse(text) : YAML.parse(text);
}

function deref(doc, obj) {
  if (!obj?.$ref || !obj.$ref.startsWith('#/')) return obj;
  return obj.$ref.slice(2).split('/').reduce((node, key) => node?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], doc) ?? obj;
}

/** Reduce an OpenAPI 3 / Swagger 2 document to the surface drift compares. */
export function surface(doc) {
  const servers = doc.servers?.map((s) => s.url).filter(isUrl) ?? [];
  if (!servers.length && doc.host) servers.push(`${doc.schemes?.[0] ?? 'https'}://${doc.host}${doc.basePath ?? ''}`);
  const operations = {};
  for (const [route, item] of Object.entries(doc.paths ?? {})) {
    if (!item || typeof item !== 'object') continue;
    const shared = (item.parameters ?? []).map((p) => deref(doc, p));
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      const required = [...shared, ...(op.parameters ?? []).map((p) => deref(doc, p))]
        .filter((p) => p?.required && p.in !== 'path')
        .map((p) => `${p.in}:${p.name}`);
      if (deref(doc, op.requestBody)?.required) required.push('body');
      operations[`${method.toUpperCase()} ${route}`] = {
        deprecated: Boolean(op.deprecated),
        sunset: op['x-sunset'] ?? null,
        replacement: op['x-replaced-by'] ?? null,
        required: [...new Set(required)].sort(),
      };
    }
  }
  return { title: doc.info?.title ?? null, version: doc.info?.version ?? null, servers: servers.map((s) => s.replace(/\/+$/, '')), operations };
}

export function readSnapshot(root, name) {
  try {
    return JSON.parse(fs.readFileSync(snapshotPath(root, name), 'utf8'));
  } catch {
    return null;
  }
}

export function writeSnapshot(root, name, surf) {
  const file = snapshotPath(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(surf, null, 2)}\n`);
  return file;
}

const routeRegex = (route) =>
  new RegExp(`^${route.replace(/\/+$/, '').split(/\{[^}]+\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+')}$`);
const literalSegments = (route) => route.split('/').filter((s) => s && !s.startsWith('{')).length;

/** Find where code calls this API, as { file, line, route, method } (method null when it can't be read off the call). */
export function findUsages(strings, { baseUrls, clients = [], routes }) {
  const hosts = baseUrls.map((b) => b.replace(/^https?:\/\//, '').split('/')[0]);
  const filesWithHost = new Set(strings.filter((s) => hosts.some((h) => s.text.includes(h))).map((s) => s.file));
  const compiled = routes.map((route) => ({ route, re: routeRegex(route), weight: literalSegments(route) }));
  const usages = [];
  for (const s of strings) {
    let rest = null;
    for (const base of baseUrls) {
      const at = s.text.indexOf(base);
      if (at >= 0) rest = s.text.slice(at + base.length);
    }
    // Relative paths ("/pets/1", `${BASE}/pets/${id}`) count only where the file clearly talks to this API.
    if (rest === null && (filesWithHost.has(s.file) || matchesAny(s.file, clients))) {
      if (s.text.startsWith('/')) rest = s.text;
      else if (s.text.startsWith('{}/')) rest = s.text.slice(2);
    }
    if (rest === null) continue;
    const reqPath = rest.split(/[?#]/)[0].replace(/\/+$/, '');
    if (!reqPath) continue;
    const hits = compiled.filter((r) => r.re.test(reqPath)).sort((a, b) => b.weight - a.weight);
    if (hits.length) usages.push({ file: s.file, line: s.line, route: hits[0].route, method: s.method });
  }
  return usages;
}

export async function checkApis(project, config, strings, ctx) {
  const findings = [];
  const pending = []; // snapshots that can be refreshed: [{ name, surface, changed }]
  for (const api of config.apis ?? []) {
    if (!api?.name || !api.spec) {
      ctx.notes.push('Skipped an "apis" entry without "name" and "spec".');
      continue;
    }
    ctx.progress.step(`Comparing the ${api.name} API spec with its baseline`);
    let doc;
    try {
      doc = await loadSpec(api, project.root, ctx);
    } catch (err) {
      ctx.notes.push(`API ${api.name}: could not load spec (${err.message}).`);
      continue;
    }
    if (!doc) {
      ctx.notes.push(`API ${api.name}: offline, remote spec not fetched.`);
      continue;
    }
    const current = surface(doc);
    const snap = readSnapshot(project.root, api.name);
    const baseUrls = (api.baseUrls ?? current.servers).map((b) => b.replace(/\/+$/, ''));
    if (!baseUrls.length) {
      ctx.notes.push(`API ${api.name}: no server URL in the spec; set "baseUrls" so drift can find calls to it.`);
    }
    const keys = new Set([...Object.keys(current.operations), ...Object.keys(snap?.operations ?? {})]);
    const routes = [...new Set([...keys].map((k) => k.slice(k.indexOf(' ') + 1)))];
    const usages = findUsages(strings, { baseUrls, clients: api.clients, routes });
    const group = `api-${slug(api.name)}`;
    const versions = snap ? `${snap.version ?? '?'} → ${current.version ?? '?'}` : `${current.version ?? '?'}`;
    const before = findings.length;

    for (const u of usages) {
      const candidates = u.method ? [`${u.method} ${u.route}`] : [...keys].filter((k) => k.endsWith(` ${u.route}`));
      const live = candidates.filter((k) => current.operations[k]);
      const base = { group, file: u.file, line: u.line, url: isUrl(api.spec) ? api.spec : undefined };
      const label = u.method ? `${u.method} ${u.route}` : u.route;

      if (!live.length) {
        if (candidates.some((k) => snap?.operations?.[k])) {
          findings.push(
            makeFinding({ ...base, rule: 'api/operation-removed', severity: 'error', key: label, message: `${api.name}: ${label} no longer exists in the API (spec ${versions})` }),
          );
        }
        continue;
      }
      // With an unknown method, only report what is true for every operation on the route.
      if (live.every((k) => current.operations[k].deprecated)) {
        const op = current.operations[live[0]];
        const past = op.sunset && new Date(op.sunset) <= ctx.now;
        findings.push(
          makeFinding({
            ...base,
            rule: 'api/operation-deprecated',
            severity: past ? 'error' : 'warn',
            key: label,
            message: `${api.name}: ${label} is deprecated${op.sunset ? ` (sunset ${op.sunset})` : ''}`,
            detail: op.replacement ? `Replaced by ${op.replacement}.` : undefined,
          }),
        );
      }
      if (snap && u.method) {
        const key = live[0];
        const was = new Set(snap.operations[key]?.required ?? []);
        const added = snap.operations[key] ? current.operations[key].required.filter((r) => !was.has(r)) : [];
        if (added.length) {
          findings.push(
            makeFinding({
              ...base,
              rule: 'api/required-param-added',
              severity: 'warn',
              key: `${label}|${added.join(',')}`,
              message: `${api.name}: ${label} now requires ${added.join(', ')} (spec ${versions})`,
            }),
          );
        }
      }
    }

    const changed = !snap || JSON.stringify(snap.operations) !== JSON.stringify(current.operations) || snap.version !== current.version;
    if (!snap) ctx.notes.push(`API ${api.name}: no baseline yet, so removals can't be detected. Run \`drift snapshot\` and commit .drift/.`);
    // Changes that touch nothing the code calls are safe to accept into the baseline.
    if (changed && findings.length === before) pending.push({ name: api.name, surface: current, isNew: !snap });
  }
  return { findings, pending };
}
