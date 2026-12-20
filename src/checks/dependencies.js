import semver from 'semver';
import { makeFinding } from '../findings.js';
import { pool } from '../util.js';

const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'];

export function registryUrl(config) {
  return (process.env.DRIFT_NPM_REGISTRY || config.deps.registry || process.env.npm_config_registry || 'https://registry.npmjs.org').replace(/\/+$/, '');
}

async function fetchPackument(registry, name) {
  const res = await fetch(`${registry}/${name.replace('/', '%2f')}`, {
    // The abbreviated document is far smaller and still carries `deprecated` per version.
    headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`registry answered ${res.status}`);
  return res.json();
}

const maxOf = (versions) => versions.sort(semver.rcompare)[0] ?? null;

/** Keep the user's range style (^, ~ or exact) when moving to a new version. */
function rerange(spec, version) {
  const prefix = /^[\^~]/.exec(spec.trim())?.[0];
  if (prefix) return prefix + version;
  return semver.valid(spec.trim()) ? version : `^${version}`;
}

function lineOf(raw, name) {
  const idx = raw?.indexOf(`"${name}"`) ?? -1;
  return idx < 0 ? undefined : raw.slice(0, idx).split('\n').length;
}

export function evaluatePackage({ name, spec, section, installed, doc, config, line }) {
  const versions = doc.versions ?? {};
  const latest = doc['dist-tags']?.latest;
  const current = installed ?? semver.minVersion(spec)?.version;
  if (!current || !semver.valid(current)) return null;

  const healthy = Object.keys(versions).filter((v) => !semver.prerelease(v) && !versions[v].deprecated);
  const newer = healthy.filter((v) => semver.gt(v, current));
  const base = { file: 'package.json', line, package: name, group: 'deps' };
  const dep = (level, to) => ({ kind: 'dep', level, name, section, from: spec, to: rerange(spec, to), version: to });

  const notice = versions[current]?.deprecated;
  if (notice) {
    const inMajor = maxOf(newer.filter((v) => semver.satisfies(v, `^${current}`)));
    const any = maxOf(newer);
    const fix = inMajor ? dep('safe', inMajor) : any ? dep('major', any) : null;
    const next = inMajor
      ? `${inMajor} is a compatible, non-deprecated release.`
      : any
        ? `The next non-deprecated release is ${any} (a major upgrade).`
        : 'No maintained release exists; the package needs replacing.';
    return makeFinding({
      ...base,
      rule: 'deps/deprecated',
      severity: any ? 'warn' : 'error',
      message: `${name}@${current} is deprecated`,
      detail: `${next}\n“${String(notice).trim().replace(/\s+/g, ' ')}”`,
      url: `https://www.npmjs.com/package/${name}`,
      fix,
    });
  }

  if (config.deps.outdatedMajors && latest && semver.valid(latest) && !versions[latest]?.deprecated) {
    const behind = semver.major(latest) - semver.major(current);
    if (behind > 0) {
      return makeFinding({
        ...base,
        rule: 'deps/major-behind',
        severity: 'info',
        message: `${name}@${current} is ${behind} major version${behind === 1 ? '' : 's'} behind (latest ${latest})`,
        url: `https://www.npmjs.com/package/${name}?activeTab=versions`,
        fix: dep('major', latest),
      });
    }
  }
  return null;
}

export async function checkDependencies(project, config, ctx) {
  if (!project.pkg) {
    ctx.notes.push('No package.json found; dependency checks skipped.');
    return [];
  }
  if (ctx.offline) {
    ctx.notes.push('Offline: dependency checks skipped.');
    return [];
  }
  const registry = registryUrl(config);
  const entries = [];
  for (const section of SECTIONS) {
    for (const [name, spec] of Object.entries(project.pkg[section] ?? {})) {
      if (config.ignore.packages.includes(name)) continue;
      // Only registry ranges: skips file:, git, workspace:, npm: aliases and dist-tags.
      if (typeof spec !== 'string' || !semver.validRange(spec)) continue;
      entries.push({ name, spec, section });
    }
  }

  ctx.progress.step(`Checking ${entries.length} dependencies against the npm registry`);
  let failures = 0;
  const results = await pool(entries, 8, async (entry) => {
    try {
      const doc = await fetchPackument(registry, entry.name);
      if (!doc) return null;
      return evaluatePackage({
        ...entry,
        doc,
        config,
        installed: project.installedVersion(entry.name),
        line: lineOf(project.pkgRaw, entry.name),
      });
    } catch (err) {
      failures++;
      if (failures === 1) ctx.notes.push(`Could not reach the npm registry (${err.cause?.code ?? err.message}); some dependency checks were skipped.`);
      return null;
    }
  }, (done, total) => ctx.progress.detail(`${done}/${total}`));
  return results.filter(Boolean);
}
