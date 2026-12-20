import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export const hash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 10);

/** Minimal glob: `**` crosses directories, `*` stays within one, `?` is one char. */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** True if a repo-relative posix path matches any glob. A bare directory name matches everything under it. */
export function matchesAny(relPath, globs = []) {
  return globs.some((g) => {
    const dir = g.replace(/\/+$/, '');
    return globToRegExp(g).test(relPath) || relPath.startsWith(`${dir}/`);
  });
}

export function run(cmd, args = [], opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? (res.error ? String(res.error.message) : ''),
  };
}

export function sh(command, opts = {}) {
  return run(command, [], { shell: true, ...opts });
}

export async function pool(items, limit, fn, onDone) {
  const out = new Array(items.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
      onDone?.(++done, items.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// NO_COLOR wins over FORCE_COLOR, so asking for plain text always gets plain text.
const colorOn = () => !process.env.NO_COLOR && (Boolean(process.env.FORCE_COLOR) || Boolean(process.stdout.isTTY));
const wrap = (code) => (s) => (colorOn() ? `\u001b[${code}m${s}\u001b[0m` : String(s));
export const c = {
  red: wrap(31),
  yellow: wrap(33),
  blue: wrap(34),
  green: wrap(32),
  magenta: wrap(35),
  cyan: wrap(36),
  dim: wrap(2),
  bold: wrap(1),
};

export const tail = (text, lines = 30) => text.trim().split('\n').slice(-lines).join('\n');
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
