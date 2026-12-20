import semver from 'semver';
import { makeFinding } from '../findings.js';

const SCHEDULE_URL = 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json';
const WARN_WINDOW_DAYS = 90;

// Used when the live schedule cannot be fetched (offline, proxy).
const FALLBACK_EOL = {
  10: '2021-04-30',
  12: '2022-04-30',
  14: '2023-04-30',
  16: '2023-09-11',
  18: '2025-04-30',
  20: '2026-04-30',
  22: '2027-04-30',
  24: '2028-04-30',
};

async function loadSchedule(ctx) {
  if (!ctx.offline) {
    try {
      const res = await fetch(SCHEDULE_URL, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const json = await res.json();
        const out = {};
        for (const [key, value] of Object.entries(json)) {
          const major = /^v(\d+)$/.exec(key)?.[1];
          if (major && value.end) out[major] = value.end;
        }
        if (Object.keys(out).length) return out;
      }
    } catch {
      // fall through to the bundled table
    }
  }
  return FALLBACK_EOL;
}

function declaredNodeVersions(project) {
  const out = [];
  const engines = project.pkg?.engines?.node;
  if (engines && semver.validRange(engines)) {
    const min = semver.minVersion(engines);
    if (min) out.push({ source: 'package.json', where: 'engines.node', major: min.major, raw: engines });
  }
  for (const file of ['.nvmrc', '.node-version']) {
    const raw = project.read(file)?.trim();
    const major = raw && /^v?(\d+)/.exec(raw)?.[1];
    if (major) out.push({ source: file, where: file, major: Number(major), raw });
  }
  return out;
}

export async function checkRuntime(project, config, ctx) {
  const declared = declaredNodeVersions(project);
  if (!declared.length) return [];
  ctx.progress.step('Checking the Node.js release schedule');
  const schedule = await loadSchedule(ctx);
  const findings = [];
  for (const d of declared) {
    const end = schedule[d.major];
    if (!end) continue;
    const days = Math.round((new Date(end) - ctx.now) / 86_400_000);
    if (days > WARN_WINDOW_DAYS) continue;
    const past = days <= 0;
    findings.push(
      makeFinding({
        rule: 'runtime/node-eol',
        group: 'runtime',
        severity: past ? 'error' : 'warn',
        file: d.source,
        key: d.where,
        message: past
          ? `Node.js ${d.major} reached end-of-life on ${end} (${d.where}: "${d.raw}")`
          : `Node.js ${d.major} reaches end-of-life on ${end}, in ${days} days (${d.where}: "${d.raw}")`,
        detail: 'End-of-life lines get no security fixes. Move to an active LTS line.',
        url: 'https://github.com/nodejs/Release#release-schedule',
      }),
    );
  }
  return findings;
}
