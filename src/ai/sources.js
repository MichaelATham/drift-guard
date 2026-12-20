import semver from 'semver';

const RAW = () => (process.env.DRIFT_GITHUB_RAW || 'https://raw.githubusercontent.com').replace(/\/+$/, '');
const API = () => (process.env.DRIFT_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
const INTERESTING = /break|deprecat|remov|renam|migrat|drop|no longer|security|upgrad/i;

async function getText(url, headers = {}) {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

export function githubRepo(repository) {
  const url = typeof repository === 'string' ? repository : repository?.url;
  const m = url && /github\.com[:/]([^/]+)\/([^/#]+?)(?:\.git)?(?:[#/].*)?$/.exec(url);
  return m ? { owner: m[1], repo: m[2], directory: typeof repository === 'object' ? repository.directory : undefined } : null;
}

/** Keep the sections of a changelog for versions in (from, to]. Null when it has no version headings. */
export function sliceChangelog(text, from, to) {
  const sections = [];
  let current = null;
  for (const line of text.split('\n')) {
    const heading = /^#{1,3}\s.*?v?(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(line);
    if (heading && semver.valid(heading[1])) {
      current = { version: heading[1], lines: [line] };
      sections.push(current);
    } else current?.lines.push(line);
  }
  if (!sections.length) return null;
  return sections
    .filter((s) => semver.gt(s.version, from) && semver.lte(s.version, to))
    .map((s) => s.lines.join('\n').trim())
    .join('\n\n');
}

/** Fit notes into a budget by keeping the lines and sub-sections that talk about breaking change. */
export function condense(text, maxChars) {
  if (text.length <= maxChars) return text;
  const out = [];
  let keep = false;
  for (const line of text.split('\n')) {
    if (/^#{1,3}\s/.test(line) && /\d+\.\d+\.\d+/.test(line)) {
      out.push(line);
      keep = false;
    } else if (/^#{2,5}\s/.test(line)) {
      keep = INTERESTING.test(line);
      if (keep) out.push(line);
    } else if (keep || INTERESTING.test(line)) out.push(line);
  }
  return out.join('\n').slice(0, maxChars);
}

/** Release notes for a package between two versions: CHANGELOG.md in its repository, else GitHub releases. */
export async function fetchPackageNotes({ name, from, to, repository }) {
  const gh = githubRepo(repository);
  if (!gh) return null;
  const dirs = gh.directory ? [`${gh.directory}/`, ''] : [''];
  for (const dir of dirs) {
    for (const file of ['CHANGELOG.md', 'HISTORY.md', 'changelog.md']) {
      const url = `${RAW()}/${gh.owner}/${gh.repo}/HEAD/${dir}${file}`;
      const text = await getText(url);
      const slice = text && sliceChangelog(text, from, to);
      if (slice) return { text: slice, url: `https://github.com/${gh.owner}/${gh.repo}/blob/HEAD/${dir}${file}` };
    }
  }
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const body = await getText(`${API()}/repos/${gh.owner}/${gh.repo}/releases?per_page=100`, {
    accept: 'application/vnd.github+json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  });
  try {
    const notes = JSON.parse(body ?? '[]')
      .map((r) => ({ version: semver.coerce(String(r.tag_name).replace(new RegExp(`^${name}@`), ''))?.version, body: r.body ?? '', tag: r.tag_name }))
      .filter((r) => r.version && semver.gt(r.version, from) && semver.lte(r.version, to) && r.body.trim())
      .map((r) => `## ${r.version}\n${r.body.trim()}`);
    if (notes.length) return { text: notes.join('\n\n'), url: `https://github.com/${gh.owner}/${gh.repo}/releases` };
  } catch {
    // not JSON: rate-limited or blocked
  }
  return null;
}

/** A changelog page the user pointed at (API providers). HTML is flattened to text. */
export async function fetchPage(url) {
  const html = await getText(url);
  if (!html) return null;
  const text = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h\d|tr|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  return { text, url };
}
