#!/usr/bin/env node
/**
 * discover — probe each free provider's public model list and record what is
 * actually served today. Output is an intermediate only
 * (catalog/discovered.json); merge-and-validate.mjs decides what survives
 * into the signed catalog (see its 50% sanity floor).
 *
 * Resilient by design: a missing key, timeout (10s) or provider error skips
 * only that provider and records the reason — the run never throws overall.
 *
 * GitHub Models is intentionally NOT probed: the provider was removed
 * upstream (not in the server's Platform union), so a GITHUB_TOKEN may be
 * present in the environment but produces no discovered models.
 *
 * Usage: node catalog/scripts/discover.mjs [--out <path>]
 * Env: DISCOVERED_OUT overrides the output path; provider keys come from
 * GROQ_API_KEY, CEREBRAS_API_KEY, NVIDIA_API_KEY, MISTRAL_API_KEY,
 * COHERE_API_KEY, HF_TOKEN||HUGGINGFACE_API_KEY, GEMINI_API_KEY and the
 * optional OPENROUTER_API_KEY.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_DIR = path.resolve(SCRIPT_DIR, '..');
const TIMEOUT_MS = 10000;

function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function pickNumber(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}

function pickBool(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === 'boolean') return v;
  }
  return undefined;
}

/** Map one provider model entry (the shapes vary wildly) to our record. */
function mapGeneric(platform, item) {
  const modelId = item?.id ?? item?.name ?? item?.modelId ?? item?.model;
  if (typeof modelId !== 'string' || !modelId) return null;
  const out = { platform, modelId };
  const displayName = item.displayName ?? item.display_name ?? item.name;
  // For list endpoints `name` is an id (Google), not a display name; only use
  // it as displayName when it differs from the id.
  if (typeof displayName === 'string' && displayName && displayName !== modelId) {
    out.displayName = displayName;
  }
  const ctx = pickNumber(item, ['context_length', 'contextWindow', 'context_window', 'max_context_length']);
  if (ctx !== undefined) out.contextWindow = ctx;
  const vision = pickBool(item, ['supportsVision', 'supports_vision'])
    ?? pickBool(item.capabilities, ['vision', 'imageInput', 'supportsVision']);
  if (vision !== undefined) out.supportsVision = vision;
  const tools = pickBool(item, ['supportsTools', 'supports_tools'])
    ?? pickBool(item.capabilities, ['tools', 'toolCalling', 'functionCalling', 'supportsTools']);
  if (tools !== undefined) out.supportsTools = tools;
  return out;
}

function mapOpenRouter(item) {
  const modelId = item?.id;
  if (typeof modelId !== 'string' || !modelId.endsWith(':free')) return null;
  const out = { platform: 'openrouter', modelId };
  if (typeof item.name === 'string' && item.name) out.displayName = item.name;
  const ctx = pickNumber(item, ['context_length', 'contextWindow']);
  if (ctx !== undefined) out.contextWindow = ctx;
  const params = Array.isArray(item.supported_parameters) ? item.supported_parameters : [];
  if (params.length > 0) out.supportsTools = params.includes('tools') || params.includes('tool_choice');
  const modality = item.architecture?.modality;
  const inputModalities = item.architecture?.input_modalities;
  if (typeof modality === 'string') out.supportsVision = modality.includes('image');
  else if (Array.isArray(inputModalities)) out.supportsVision = inputModalities.includes('image');
  return out;
}

function mapGoogle(item) {
  const raw = item?.name ?? item?.id;
  if (typeof raw !== 'string' || !raw) return null;
  const methods = item.supportedGenerationMethods;
  if (Array.isArray(methods) && !methods.includes('generateContent')) return null;
  const mapped = mapGeneric('google', { ...item, id: raw.replace(/^models\//, '') });
  if (!mapped) return null;
  const inputLimit = pickNumber(item, ['inputTokenLimit']);
  if (inputLimit !== undefined && inputLimit > 0) mapped.contextWindow = inputLimit;
  // Google list entries carry no separate display name worth trusting over
  // the id when it equals the (prefix-stripped) id; drop self-referential fs.
  if (mapped.displayName === mapped.modelId) delete mapped.displayName;
  if (typeof item.displayName === 'string' && item.displayName) mapped.displayName = item.displayName;
  return mapped;
}

// Groq lists transcription, speech synthesis and prompt-classifier /
// moderation models (llama-prompt-guard-*, llama-guard-*) alongside chat
// models, without a modality field on the model-list entries.
export function isNonChatGroqModel(modelId) {
  return /(?:^|\/)(?:whisper-|distil-whisper-|orpheus-|playai-tts|llama-(?:prompt-)?guard-)/i.test(modelId);
}

async function fetchJson(url, headers, signal = AbortSignal.timeout(TIMEOUT_MS)) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', ...headers },
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function bearerProvider(platform, url, envKey, keyNames) {
  return {
    platform,
    async run() {
      const key = keyNames.map((n) => process.env[n]).find((v) => v?.trim());
      if (!key) return { skipped: { platform, reason: `missing ${envKey}` } };
      const json = await fetchJson(url, { Authorization: `Bearer ${key.trim()}` });
      const items = Array.isArray(json?.data) ? json.data
        : Array.isArray(json?.models) ? json.models
        : Array.isArray(json) ? json : [];
      const models = items.map((it) => mapGeneric(platform, it)).filter(Boolean);
      return { models: platform === 'groq' ? models.filter((m) => !isNonChatGroqModel(m.modelId)) : models };
    },
  };
}

const PROVIDERS = [
  {
    platform: 'openrouter',
    async run() {
      const headers = {};
      if (process.env.OPENROUTER_API_KEY?.trim()) {
        headers.Authorization = `Bearer ${process.env.OPENROUTER_API_KEY.trim()}`;
      }
      const json = await fetchJson('https://openrouter.ai/api/v1/models', headers);
      const items = Array.isArray(json?.data) ? json.data : [];
      return { models: items.map(mapOpenRouter).filter(Boolean) };
    },
  },
  bearerProvider('groq', 'https://api.groq.com/openai/v1/models', 'GROQ_API_KEY', ['GROQ_API_KEY']),
  bearerProvider('cerebras', 'https://api.cerebras.ai/v1/models', 'CEREBRAS_API_KEY', ['CEREBRAS_API_KEY']),
  bearerProvider('nvidia', 'https://integrate.api.nvidia.com/v1/models', 'NVIDIA_API_KEY', ['NVIDIA_API_KEY']),
  {
    platform: 'google',
    async run() {
      const key = process.env.GEMINI_API_KEY?.trim();
      if (!key) return { skipped: { platform: 'google', reason: 'missing GEMINI_API_KEY' } };
      const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
      const headers = { 'x-goog-api-key': key };
      const signal = AbortSignal.timeout(TIMEOUT_MS);
      const items = [];
      const seenTokens = new Set();
      while (true) {
        const json = await fetchJson(url, headers, signal);
        const page = Array.isArray(json?.models) ? json.models : json?.data;
        if (!Array.isArray(page)) throw new Error('invalid model list');
        items.push(...page);
        const token = json.nextPageToken;
        if (!token) break;
        if (typeof token !== 'string' || seenTokens.has(token)) throw new Error('invalid nextPageToken');
        seenTokens.add(token);
        url.searchParams.set('pageToken', token);
      }
      return { models: items.map(mapGoogle).filter(Boolean) };
    },
  },
  bearerProvider('mistral', 'https://api.mistral.ai/v1/models', 'MISTRAL_API_KEY', ['MISTRAL_API_KEY']),
  bearerProvider('cohere', 'https://api.cohere.ai/compatibility/v1/models', 'COHERE_API_KEY', ['COHERE_API_KEY']),
  bearerProvider('huggingface', 'https://router.huggingface.co/v1/models', 'HF_TOKEN||HUGGINGFACE_API_KEY', ['HF_TOKEN', 'HUGGINGFACE_API_KEY']),
];

async function main() {
  if (process.env.GITHUB_TOKEN) {
    console.log('discover: github skipped — GitHub Models provider was removed upstream (not in the Platform union); no github models are emitted');
  }
  const outPath = path.resolve(argValue('out') || process.env.DISCOVERED_OUT || path.join(CATALOG_DIR, 'discovered.json'));

  const models = [];
  const skipped = [];
  for (const provider of PROVIDERS) {
    try {
      const result = await provider.run();
      if (result.skipped) {
        skipped.push(result.skipped);
        console.error(`discover: ${provider.platform} skipped — ${result.skipped.reason}`);
      } else {
        models.push(...(result.models ?? []));
        console.log(`discover: ${provider.platform} — ${(result.models ?? []).length} models`);
      }
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? `timeout after ${TIMEOUT_MS}ms` : String(err?.message ?? err);
      skipped.push({ platform: provider.platform, reason });
      console.error(`discover: ${provider.platform} skipped — ${reason}`);
    }
  }

  const seen = new Set();
  const deduped = models
    .filter((m) => {
      const k = `${m.platform}\0${m.modelId}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => (a.platform < b.platform ? -1 : a.platform > b.platform ? 1
      : a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0));

  const out = { discoveredAt: new Date().toISOString(), models: deduped, skipped };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`discover: wrote ${deduped.length} models (${skipped.length} providers skipped) -> ${outPath}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error(`discover: failed: ${err?.message ?? err}`);
    process.exit(1);
  });
}
