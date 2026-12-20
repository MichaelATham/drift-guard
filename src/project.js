import fs from 'node:fs';
import path from 'node:path';
import { matchesAny, run } from './util.js';

const SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', 'vendor', '.drift']);
const SKIP_FILES = /(?:\.d\.[cm]?ts|\.min\.[cm]?js)$/;

const readIfExists = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

function walk(root, dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, path.join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(path.relative(root, path.join(dir, entry.name)).split(path.sep).join('/'));
    }
  }
}

function listFiles(root) {
  // Prefer git so .gitignore is honoured; fall back to walking the tree.
  const git = run('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root });
  if (git.ok && git.stdout.trim()) {
    return git.stdout.split('\n').filter(Boolean);
  }
  const out = [];
  walk(root, root, out);
  return out;
}

export function loadProject(root, config) {
  root = path.resolve(root);
  if (!fs.existsSync(root)) throw new Error(`no such directory: ${root}`);
  const pkgPath = path.join(root, 'package.json');
  const pkgRaw = readIfExists(pkgPath);
  const pkg = pkgRaw ? JSON.parse(pkgRaw) : null;

  const lockRaw = readIfExists(path.join(root, 'package-lock.json'));
  let lock = null;
  try {
    lock = lockRaw ? JSON.parse(lockRaw) : null;
  } catch {
    lock = null;
  }

  const has = (f) => fs.existsSync(path.join(root, f));
  const packageManager = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock') || has('bun.lockb') ? 'bun' : 'npm';

  const files = listFiles(root)
    .filter((f) => SOURCE_EXT.test(f) && !SKIP_FILES.test(f))
    .filter((f) => !f.split('/').some((seg) => SKIP_DIRS.has(seg)))
    .filter((f) => !matchesAny(f, config.ignore.paths))
    .filter((f) => !config.include || matchesAny(f, config.include))
    .filter((f) => fs.existsSync(path.join(root, f)))
    .sort();

  return {
    root,
    pkg,
    pkgPath,
    pkgRaw,
    packageManager,
    files,
    hasNodeModules: has('node_modules'),
    read: (rel) => readIfExists(path.join(root, rel)),
    /** Version actually installed: lockfile first, then node_modules. */
    installedVersion(name) {
      const fromLock = lock?.packages?.[`node_modules/${name}`]?.version ?? lock?.dependencies?.[name]?.version;
      if (fromLock) return fromLock;
      const installed = readIfExists(path.join(root, 'node_modules', name, 'package.json'));
      try {
        return installed ? JSON.parse(installed).version : null;
      } catch {
        return null;
      }
    },
  };
}
