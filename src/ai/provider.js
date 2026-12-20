import { readCredentials } from '../auth.js';
import { sh } from '../util.js';

// The work is extraction and yes/no classification, so the smallest current model is the default. Override with ai.model.
const DEFAULT_MODEL = { anthropic: 'claude-haiku-5-5' };
// Writing code fixes needs more than reading release notes, so fixes default to a stronger model.
const DEFAULT_FIX_MODEL = { anthropic: 'claude-sonnet-5-5' };
const KEY_ENV = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY' };

async function post(url, headers, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`model request failed (${res.status}): ${json.error?.message ?? res.statusText}`);
  return json;
}

/**
 * Pick the model drift talks to. Three back ends, all returning plain text:
 *   anthropic  Messages API                        (ANTHROPIC_API_KEY)
 *   openai     any OpenAI-compatible chat endpoint (OPENAI_API_KEY, ai.baseUrl)
 *   command    a shell command: prompt on stdin, answer on stdout
 */
const NEEDS_KEY = '--ai needs a model. Run `drift auth` once to save an API key, or set ANTHROPIC_API_KEY or OPENAI_API_KEY (as in CI).';
const noModel = (message = NEEDS_KEY) => Object.assign(new Error(message), { code: 'NO_MODEL' });

/**
 * Precedence, highest first:
 *   provider  --provider / DRIFT_AI_PROVIDER, ai.provider, ai.command, a key in the environment, the key saved by `drift auth`
 *   key       the environment variable, then the saved key
 *   model     --model / DRIFT_AI_MODEL, ai.model, the model saved by `drift auth`, the default
 */
export function resolveProvider(config) {
  const ai = config.ai ?? {};
  const env = process.env;
  const saved = readCredentials();
  const savedDefault = saved[saved.default]?.key ? saved.default : saved.anthropic?.key ? 'anthropic' : saved.openai?.key ? 'openai' : null;
  const name =
    env.DRIFT_AI_PROVIDER || ai.provider || (ai.command ? 'command' : env.ANTHROPIC_API_KEY ? 'anthropic' : env.OPENAI_API_KEY ? 'openai' : savedDefault);
  if (!name) throw noModel();

  if (name === 'command') {
    if (!ai.command) throw new Error('ai.provider is "command" but ai.command is not set');
    return {
      name,
      model: ai.command,
      fixModel: ai.command,
      async complete(system, prompt) {
        const res = sh(ai.command, { input: `${system}\n\n${prompt}`, timeout: 300_000 });
        if (!res.ok) throw new Error(`ai.command failed: ${res.stderr.trim().split('\n').pop()}`);
        return res.stdout;
      },
    };
  }

  if (!KEY_ENV[name]) throw new Error(`unknown ai.provider "${name}" (use anthropic, openai or command)`);
  const keyEnv = ai.apiKeyEnv ?? KEY_ENV[name];
  const stored = saved[name] ?? {};
  const key = env[keyEnv] || stored.key;
  if (!key) throw noModel(`--ai is set to use ${name}, but there's no key for it. Run \`drift auth\`, or set ${keyEnv}.`);
  const keySource = env[keyEnv] ? keyEnv : 'drift auth';
  const model = env.DRIFT_AI_MODEL || ai.model || stored.model || DEFAULT_MODEL[name];
  const fixModel = env.DRIFT_AI_MODEL || ai.fixModel || ai.model || stored.model || DEFAULT_FIX_MODEL[name] || model;
  if (!model) throw new Error(`--ai: choose a model for the ${name} provider with --model <name> (or "ai.model" in drift.config.json)`);
  const baseUrl = ai.baseUrl || env.DRIFT_AI_BASE_URL || stored.baseUrl || null;

  if (name === 'anthropic') {
    const base = (baseUrl ?? 'https://api.anthropic.com').replace(/\/+$/, '');
    return {
      name,
      model,
      keySource,
      fixModel,
      async complete(system, prompt, options = {}) {
        const json = await post(`${base}/v1/messages`, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, {
          model: options.model ?? model,
          max_tokens: options.maxTokens ?? 8000,
          system,
          messages: [{ role: 'user', content: prompt }],
        });
        return (json.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
      },
    };
  }

  const base = (baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  return {
    name,
    model,
    keySource,
    fixModel,
    async complete(system, prompt, options = {}) {
      const json = await post(`${base}/chat/completions`, { authorization: `Bearer ${key}` }, {
        model: options.model ?? model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
      });
      return json.choices?.[0]?.message?.content ?? '';
    },
  };
}

/** Models wrap JSON in prose or fences; take the outermost array. */
export function parseJsonArray(text) {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}
