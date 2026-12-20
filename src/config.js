import fs from 'node:fs';
import path from 'node:path';

export const DEFAULTS = {
  include: null, // globs of source files to scan; null = every JS/TS file
  ignore: { paths: [], rules: [], packages: [] },
  failOn: 'warn', // lowest severity that makes `drift check` exit 1: info | warn | error
  checks: { deps: true, runtime: true, code: true, types: true, apis: true },
  deps: { outdatedMajors: true, registry: null },
  rules: [], // declarative rules, see SPEC.md §6
  plugins: [], // paths to JS modules exporting `rules`
  apis: [], // tracked OpenAPI specs, see SPEC.md §5.4
  verify: null, // null = auto-detect the test script, false = skip, string = shell command
  install: true, // run the package manager after dependency bumps
  // Model used by --ai. provider: anthropic | openai | command (null = pick from the API key that is set).
  ai: { provider: null, model: null, baseUrl: null, apiKeyEnv: null, command: null, maxPackages: 10, maxChars: 30000, minConfidence: 'medium', sources: [] },
  agent: null, // { command } — external fixer for findings without a deterministic fix
  // maxFiles: split a group into several pull requests above this many files. maxOpen: stop opening new ones at this many.
  pr: { grouping: 'group', branchPrefix: 'drift/', base: null, remote: 'origin', labels: ['drift'], draft: false, maxFiles: 20, maxOpen: 5 },
};

export const CONFIG_FILES = ['drift.config.json', '.driftrc.json'];

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) {
    out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`could not parse ${file}: ${err.message}`);
  }
}

export function loadConfig(root) {
  let user = null;
  let source = null;
  for (const name of CONFIG_FILES) {
    user = readJson(path.join(root, name));
    if (user) {
      source = name;
      break;
    }
  }
  if (!user) {
    const pkg = readJson(path.join(root, 'package.json'));
    if (pkg?.drift) {
      user = pkg.drift;
      source = 'package.json#drift';
    }
  }
  const config = merge(DEFAULTS, user ?? {});
  if (typeof config.agent === 'string') config.agent = { command: config.agent };
  if (config.agent && config.agent.batchFiles === undefined) config.agent.batchFiles = 10;
  config.source = source;
  return config;
}
