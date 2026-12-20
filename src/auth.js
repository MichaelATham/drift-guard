import fs from 'node:fs';
import readline from 'node:readline';
import os from 'node:os';
import path from 'node:path';

/*
 * Saved model credentials for `drift --ai`.
 *
 * Stored in ~/.config/drift/credentials.json (or $XDG_CONFIG_HOME/drift, or $DRIFT_CONFIG_DIR),
 * outside every repository, with permissions that let only the current user read it.
 * An environment variable always wins over the saved key, so CI keeps using secrets.
 *
 *   { "default": "anthropic",
 *     "anthropic": { "key": "sk-ant-...", "model": null, "baseUrl": null },
 *     "openai":    { "key": "sk-...",     "model": "...", "baseUrl": "https://..." } }
 */

export const PROVIDERS = {
  anthropic: { label: 'Anthropic', env: 'ANTHROPIC_API_KEY', base: 'https://api.anthropic.com' },
  openai: { label: 'OpenAI-compatible', env: 'OPENAI_API_KEY', base: 'https://api.openai.com/v1' },
};

export function configDir() {
  const env = process.env;
  if (env.DRIFT_CONFIG_DIR) return env.DRIFT_CONFIG_DIR;
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'drift');
}

export const credentialsPath = () => path.join(configDir(), 'credentials.json');

/** "~/.config/drift/credentials.json" for display. */
export function displayPath(p = credentialsPath()) {
  const home = os.homedir();
  return p.startsWith(`${home}${path.sep}`) ? `~${p.slice(home.length)}` : p;
}

export function readCredentials() {
  try {
    const json = JSON.parse(fs.readFileSync(credentialsPath(), 'utf8'));
    return json && typeof json === 'object' ? json : {};
  } catch {
    return {};
  }
}

export function writeCredentials(creds) {
  const file = credentialsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600); // in case an older file had looser permissions
  return file;
}

/** Remember that the first-run offer was skipped, so drift doesn't ask on every run. */
export function markDeclined() {
  const creds = readCredentials();
  creds.declined = true;
  return writeCredentials(creds);
}

export function saveCredential(provider, { key, model = null, baseUrl = null }) {
  const creds = readCredentials();
  delete creds.declined;
  creds[provider] = { key, model, baseUrl };
  creds.default = provider;
  return writeCredentials(creds);
}

/** Remove one provider's saved key, or all of them. Returns the providers removed. */
export function removeCredentials(provider) {
  const creds = readCredentials();
  const names = provider ? [provider] : Object.keys(PROVIDERS);
  const removed = names.filter((n) => creds[n]?.key);
  for (const n of removed) delete creds[n];
  if (!PROVIDERS[creds.default] || !creds[creds.default]) {
    creds.default = Object.keys(PROVIDERS).find((n) => creds[n]?.key);
    if (!creds.default) delete creds.default;
  }
  if (Object.keys(creds).length) writeCredentials(creds);
  else fs.rmSync(credentialsPath(), { force: true });
  return removed;
}

/** "sk-ant-…x9Qz": enough to recognise a key, not enough to use it. */
export function maskKey(key) {
  if (!key) return '';
  const prefix = /^(sk-ant-|sk-proj-|sk-)/.exec(key)?.[0] ?? '';
  return `${prefix}…${key.slice(-4)}`;
}

export function detectProvider(key) {
  if (/^sk-ant-/.test(key)) return 'anthropic';
  if (/^sk-/.test(key)) return 'openai';
  return null;
}

/**
 * Ask the provider whether the key works, using the model list endpoint (free; no tokens used).
 * Returns { ok: true, models } | { ok: false, rejected: true, status } | { ok: false, reason }.
 */
export async function verifyKey(provider, key, baseUrl) {
  const base = (baseUrl || PROVIDERS[provider].base).replace(/\/+$/, '');
  const url = provider === 'anthropic' ? `${base}/v1/models?limit=100` : `${base}/models`;
  const headers = provider === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${key}` };
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (res.status === 401 || res.status === 403) return { ok: false, rejected: true, status: res.status };
    if (!res.ok) return { ok: false, reason: `the provider answered ${res.status}` };
    const json = await res.json().catch(() => ({}));
    return { ok: true, models: Array.isArray(json.data) ? json.data.map((m) => m.id).filter(Boolean) : [] };
  } catch (err) {
    return { ok: false, reason: err.cause?.code ?? err.name ?? 'network error' };
  }
}

/** Chat models from a provider's model list, newest-looking first, for suggesting a default. */
export function suggestModels(ids = []) {
  return ids
    .filter((id) => /^(gpt-|o\d|chatgpt-)/.test(id) && !/(embed|audio|tts|whisper|dall|image|realtime|transcribe|moderation|search|instruct|preview|\d{4}-\d{2}-\d{2})/.test(id))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .slice(0, 5);
}

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

/** Read a secret: masked with • in a terminal, or the whole of stdin when piped. */
export function readSecret(prompt, { input = process.stdin, output = process.stderr } = {}) {
  return new Promise((resolve, reject) => {
    if (!input.isTTY) {
      let data = '';
      input.setEncoding('utf8');
      input.on('data', (d) => (data += d));
      input.on('end', () => resolve(data.replace(/\s+/g, '')));
      input.on('error', reject);
      return;
    }
    output.write(prompt);
    let value = '';
    let escape = false;
    const finish = (err) => {
      input.setRawMode(false);
      input.pause();
      input.off('data', onData);
      output.write('\n');
      if (err) reject(err);
      else resolve(value.replace(/\s+/g, ''));
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (escape) {
          if (/[A-Za-z~]/.test(ch)) escape = false; // end of an arrow-key style sequence
          continue;
        }
        if (ch === '\u001b') escape = true;
        else if (ch === '\r' || ch === '\n') return finish();
        else if (ch === '\u0003' || ch === '\u0004') return finish(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
        else if (ch === '\u007f' || ch === '\b') {
          if (value) {
            if (value.length <= 48) output.write('\b \b');
            value = value.slice(0, -1);
          }
        } else if (ch >= ' ') {
          value += ch;
          if (value.length <= 48) output.write('•');
        }
      }
    };
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    input.on('data', onData);
  });
}

function painter(stream) {
  const on = !process.env.NO_COLOR && (Boolean(process.env.FORCE_COLOR) || Boolean(stream.isTTY));
  const wrap = (code) => (s) => (on ? `\u001b[${code}m${s}\u001b[0m` : String(s));
  return { green: wrap(32), red: wrap(31), yellow: wrap(33), dim: wrap(2), bold: wrap(1), cyan: wrap(36) };
}

/**
 * The `drift auth` flow: paste a key, drift recognises the provider, checks the key, saves it.
 * opts: { provider, model, baseUrl, verify, intro }   Returns true when a key was saved.
 */
export async function login(opts = {}) {
  const out = process.stderr;
  const p = painter(out);
  const say = (s = '') => out.write(`${s}\n`);
  const interactive = Boolean(process.stdin.isTTY);

  if (interactive) {
    say();
    say(opts.intro ?? `  ${p.bold('drift auth')}  connects a model for ${p.cyan('drift --ai')}, which reads release notes for breaking changes.`);
    say(p.dim('  Everything else drift does works without one.'));
    say();
    say(p.dim(`  Paste an API key from Anthropic (sk-ant-…) or any OpenAI-compatible provider${opts.skippable ? ', or press Enter to skip' : ''}.`));
    say(p.dim(`  It's saved in ${displayPath()}, readable only by you, never in your project.`));
    say();
  }

  let lastModels = [];
  let key;
  try {
    key = await readSecret(`  ${p.bold('API key')} ${p.dim('›')} `);
  } catch (err) {
    if (err.code === 'CANCELLED') {
      say(p.dim('  Cancelled. Nothing was saved.'));
      return false;
    }
    throw err;
  }
  if (!key) {
    if (opts.skippable) {
      markDeclined();
      say(`  ${p.dim('Skipped. drift runs without AI and won\'t ask again; drift auth turns it on any time.')}`);
      say();
    } else say(`  ${p.red('✖')} No key received. Nothing was saved.`);
    return false;
  }

  const provider = opts.provider ?? detectProvider(key);
  if (!provider || !PROVIDERS[provider]) {
    say(`  ${p.red('✖')} Couldn't tell which provider ${p.bold(maskKey(key) || 'this key')} is for. Run again with ${p.cyan('--provider anthropic')} or ${p.cyan('--provider openai')}.`);
    return false;
  }
  say(`  ${p.green('✔')} ${PROVIDERS[provider].label} key ${p.dim(maskKey(key))}`);

  if (opts.verify !== false) {
    if (interactive) out.write(`  ${p.dim('…')} Checking the key with ${PROVIDERS[provider].label}`);
    const check = await verifyKey(provider, key, opts.baseUrl || process.env.DRIFT_AI_BASE_URL);
    lastModels = check.models ?? [];
    if (interactive) out.write('\r\u001b[2K');
    if (check.rejected) {
      say(`  ${p.red('✖')} ${PROVIDERS[provider].label} rejected this key (${check.status}). Nothing was saved.`);
      return false;
    }
    if (check.ok) {
      const model = opts.model;
      const known = model && check.models.length && !check.models.includes(model) ? p.yellow(` (${model} isn't in this account's model list)`) : '';
      say(`  ${p.green('✔')} Key works${check.models.length ? p.dim(` · ${check.models.length} models available`) : ''}${known}`);
    } else {
      say(`  ${p.yellow('!')} Couldn't check the key (${check.reason}). Saving it anyway.`);
    }
  }

  // Anthropic has a default model; an OpenAI-compatible provider needs one named.
  let model = opts.model ?? null;
  if (!model && provider === 'openai') {
    const suggested = suggestModels(lastModels);
    if (interactive) {
      say();
      if (suggested.length) say(p.dim(`  Models on this account include: ${suggested.join(', ')}`));
      model = (await ask(`  ${p.bold('Model for drift to use')}${suggested[0] ? p.dim(` [${suggested[0]}]`) : ''} ${p.dim('›')} `)) || suggested[0] || null;
    } else model = suggested[0] ?? null;
    if (model) say(`  ${p.green('✔')} Model ${model}`);
    else say(`  ${p.yellow('!')} No model chosen. Run drift auth --model <name>, or pass --model when you run drift.`);
  }
  const file = saveCredential(provider, { key, model, baseUrl: opts.baseUrl ?? null });
  say(`  ${p.green('✔')} Saved to ${displayPath(file)}`);
  if (interactive && !opts.inline) {
    say();
    say(`  ${p.dim('Next:')} ${p.cyan('drift --ai')}${p.dim('   ·   pick a model per run with')} ${p.cyan('--model <name>')}`);
    say();
  }
  return true;
}

/** Where each provider's key would come from right now. */
export function authStatus(config = {}) {
  const creds = readCredentials();
  const env = process.env;
  return Object.entries(PROVIDERS).map(([name, info]) => {
    const envName = (config.ai?.provider === name && config.ai?.apiKeyEnv) || info.env;
    if (env[envName]) return { name, label: info.label, source: 'env', where: envName, key: env[envName], model: creds[name]?.model ?? null };
    if (creds[name]?.key) return { name, label: info.label, source: 'saved', where: displayPath(), key: creds[name].key, model: creds[name].model ?? null, baseUrl: creds[name].baseUrl ?? null };
    return { name, label: info.label, source: null };
  });
}
