#!/usr/bin/env node
/**
 * merge-and-validate — catalog/baseline.json < catalog/discovered.json <
 * catalog/overrides.json, validated against the shape the server's
 * catalog-sync.ts expects, then published as dist/v1/latest.
 *
 * Also rewrites baseline.json in place (merged models/quirks, new version,
 * generatedAt and _contentHash) so the next run diffs against what was last
 * published. The publishable document is exactly
 * { version, generatedAt, tier, models, quirks } — underscore-prefixed keys
 * (_contentHash) are pipeline-internal and stripped before publish.
 *
 * GitHub Models is deliberately absent: the provider was removed upstream
 * (not in the server's Platform union), so it must never reach the catalog.
 *
 * Usage:
 *   node catalog/scripts/merge-and-validate.mjs [--baseline <path>]
 *     [--discovered <path>] [--overrides <path>] [--out-dir <path>] [--date YYYY.MM.DD]
 * Env equivalents: CATALOG_BASELINE, CATALOG_DISCOVERED, CATALOG_OVERRIDES,
 * CATALOG_OUT_DIR, CATALOG_DATE. Defaults: catalog/baseline.json,
 * catalog/discovered.json (if it exists), catalog/overrides.json, dist/,
 * today's UTC date.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { isNonChatGroqModel } from './discover.mjs';

export const ALLOWED_PLATFORMS = new Set([
  'openrouter', 'groq', 'cerebras', 'nvidia',
  'google', 'mistral', 'cohere', 'huggingface', 'cloudflare',
]);
export const MIN_CATALOG_VERSION = '2026.06.07';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(CATALOG_DIR, '..');

function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

export function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if ((pa[i] ?? 0) < (pb[i] ?? 0)) return -1;
    if ((pa[i] ?? 0) > (pb[i] ?? 0)) return 1;
  }
  return 0;
}

export function incrementVersion(version) {
  const parts = String(version).split('.').map((n) => Number.parseInt(n, 10) || 0);
  parts[parts.length - 1] += 1;
  return parts.join('.');
}

function utcDateVersion(d = new Date()) {
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}.${mm}.${dd}`;
}

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Whitelist a model to the published CatalogModel fields, in fixed order. */
export function normalizeModel(m) {
  const out = {
    platform: m.platform,
    modelId: m.modelId,
    displayName: m.displayName,
    intelligenceRank: m.intelligenceRank,
    speedRank: m.speedRank,
    sizeLabel: m.sizeLabel,
    limits: {
      rpm: m.limits?.rpm ?? null,
      rpd: m.limits?.rpd ?? null,
      tpm: m.limits?.tpm ?? null,
      tpd: m.limits?.tpd ?? null,
    },
    monthlyTokenBudget: m.monthlyTokenBudget ?? null,
    contextWindow: m.contextWindow ?? null,
    enabled: m.enabled,
  };
  if (m.supportsVision !== undefined) out.supportsVision = m.supportsVision;
  if (m.supportsTools !== undefined) out.supportsTools = m.supportsTools;
  if (m.modality !== undefined) out.modality = m.modality;
  if (m.mediaNote !== undefined) out.mediaNote = m.mediaNote;
  if (m.requestStyle !== undefined) out.requestStyle = m.requestStyle;
  return out;
}

export function normalizeQuirk(q) {
  return {
    slug: q.slug,
    title: q.title,
    body: q.body,
    severity: q.severity,
    targets: (Array.isArray(q.targets) ? q.targets : []).map((t) => ({
      platform: t?.platform ?? null,
      modelGlob: t?.modelGlob ?? null,
    })),
  };
}

export function sortModels(models) {
  return [...models].sort(
    (a, b) => cmpStr(a.platform, b.platform) || cmpStr(a.modelId, b.modelId),
  );
}

export function sortQuirks(quirks) {
  return [...quirks].sort(
    (a, b) => cmpStr(a.slug, b.slug) || cmpStr(canonicalStringify(a), canonicalStringify(b)),
  );
}

/** Canonical content over which _contentHash is computed (excludes
 *  version/generatedAt/_contentHash). Input models/quirks must already be
 *  normalized; callers sort via sortModels/sortQuirks first. */
export function canonicalContent(models, quirks) {
  return { tier: 'live', models, quirks };
}

export function contentHash(models, quirks) {
  return crypto
    .createHash('sha256')
    .update(canonicalStringify(canonicalContent(models, quirks)), 'utf8')
    .digest('hex');
}

function readJsonIfExists(p) {
  if (!p || !fs.existsSync(p)) return undefined;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function validateCatalog(catalog) {
  const problems = [];
  const fail = (msg) => problems.push(msg);
  if (!catalog || typeof catalog !== 'object') return ['catalog is not an object'];
  if (catalog.tier !== 'live') fail(`tier is ${JSON.stringify(catalog.tier)} (expected "live")`);
  if (typeof catalog.version !== 'string' || !catalog.version) fail('version is not a string');
  if (typeof catalog.generatedAt !== 'string' || !catalog.generatedAt) fail('generatedAt is not a string');
  if (!Array.isArray(catalog.models) || catalog.models.length === 0) fail('models is not a non-empty array');
  if (!Array.isArray(catalog.quirks)) fail('quirks is not an array');
  if (problems.length && !Array.isArray(catalog.models)) return problems;

  const str = (v) => typeof v === 'string';
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const seen = new Set();
  (catalog.models ?? []).forEach((m, i) => {
    const at = `models[${i}] (${m?.platform}/${m?.modelId})`;
    if (!str(m?.platform)) fail(`${at}: platform is not a string`);
    else if (!ALLOWED_PLATFORMS.has(m.platform)) fail(`${at}: platform not in allowed free set`);
    if (!str(m?.modelId) || !m.modelId) fail(`${at}: modelId is not a non-empty string`);
    if (!str(m?.displayName)) fail(`${at}: displayName is not a string`);
    if (!str(m?.sizeLabel)) fail(`${at}: sizeLabel is not a string`);
    if (!num(m?.intelligenceRank)) fail(`${at}: intelligenceRank is not a number`);
    if (!num(m?.speedRank)) fail(`${at}: speedRank is not a number`);
    if (typeof m?.enabled !== 'boolean') fail(`${at}: enabled is not a boolean`);
    if (!m?.limits || typeof m.limits !== 'object') {
      fail(`${at}: limits is missing`);
    } else {
      for (const k of ['rpm', 'rpd', 'tpm', 'tpd']) {
        const v = m.limits[k];
        if (v !== null && (!num(v) || v < 0)) fail(`${at}: limits.${k} is not a number|null >= 0`);
      }
    }
    if (m?.monthlyTokenBudget !== null && !str(m?.monthlyTokenBudget)) {
      fail(`${at}: monthlyTokenBudget is not a string|null`);
    }
    if (m?.contextWindow !== null && (!num(m?.contextWindow) || m.contextWindow < 0)) {
      fail(`${at}: contextWindow is not a number|null >= 0`);
    }
    for (const k of ['supportsVision', 'supportsTools']) {
      if (m?.[k] !== undefined && m[k] !== null && typeof m[k] !== 'boolean') {
        fail(`${at}: ${k} is not a boolean|null`);
      }
    }
    if (m?.modality !== undefined && !str(m.modality)) fail(`${at}: modality is not a string`);
    if (m?.mediaNote !== undefined && !str(m.mediaNote)) fail(`${at}: mediaNote is not a string`);
    if (m?.requestStyle !== undefined && m.requestStyle !== null && !str(m.requestStyle)) {
      fail(`${at}: requestStyle is not a string|null`);
    }
    const key = `${m?.platform}/${m?.modelId}`;
    if (seen.has(key)) fail(`${at}: duplicate platform+modelId`);
    seen.add(key);
  });

  (catalog.quirks ?? []).forEach((q, i) => {
    const at = `quirks[${i}] (${q?.slug})`;
    if (!str(q?.slug)) fail(`${at}: slug is not a string`);
    if (!str(q?.title)) fail(`${at}: title is not a string`);
    if (!str(q?.body)) fail(`${at}: body is not a string`);
    if (!['blocker', 'warning', 'info'].includes(q?.severity)) fail(`${at}: severity is invalid`);
    if (!Array.isArray(q?.targets)) {
      fail(`${at}: targets is not an array`);
      return;
    }
    q.targets.forEach((t, j) => {
      if (t?.platform !== null && !str(t?.platform)) fail(`${at}.targets[${j}]: platform is not a string|null`);
      if (t?.modelGlob !== null && !str(t?.modelGlob)) fail(`${at}.targets[${j}]: modelGlob is not a string|null`);
    });
  });
  return problems;
}

export function mergeCatalogs(baseline, discovered, overrides) {
  const warnings = [];
  const byKey = new Map();
  const keyOf = (platform, modelId) => `${platform}\0${modelId}`;

  for (const raw of baseline.models ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    // Earlier discovery runs may have committed these to the chat baseline.
    if (raw.platform === 'groq' && isNonChatGroqModel(raw.modelId)) continue;
    if (!ALLOWED_PLATFORMS.has(raw.platform)) {
      warnings.push(`baseline: dropping non-free platform model ${raw.platform}/${raw.modelId}`);
      continue;
    }
    byKey.set(keyOf(raw.platform, raw.modelId), normalizeModel(raw));
  }

  // Sanity floor: a provider that suddenly reports far fewer models than the
  // baseline has is almost certainly broken/rate-limited, not shrunk — keep
  // the baseline rows for that platform untouched.
  const baselineCounts = new Map();
  for (const m of byKey.values()) {
    baselineCounts.set(m.platform, (baselineCounts.get(m.platform) ?? 0) + 1);
  }
  const discoveredModels = (Array.isArray(discovered?.models) ? discovered.models : [])
    .filter((m) => m?.platform !== 'groq' || !isNonChatGroqModel(m.modelId));
  const discoveredCounts = new Map();
  for (const d of discoveredModels) {
    if (ALLOWED_PLATFORMS.has(d?.platform)) discoveredCounts.set(d.platform, (discoveredCounts.get(d.platform) ?? 0) + 1);
  }
  const ignoredPlatforms = new Set();
  for (const [platform, baseCount] of baselineCounts) {
    const discCount = discoveredCounts.get(platform) ?? 0;
    if (discCount === 0 || discCount < baseCount * 0.5) {
      ignoredPlatforms.add(platform);
      warnings.push(
        `discovered: ignoring ${platform} discovery (${discCount} found vs ${baseCount} in baseline; below 50% sanity floor)`,
      );
    }
  }

  for (const d of discoveredModels) {
    if (!d?.platform || !d?.modelId) continue;
    if (!ALLOWED_PLATFORMS.has(d.platform)) {
      warnings.push(`discovered: ignoring model on non-free/unknown platform ${d.platform}/${d.modelId}`);
      continue;
    }
    if (ignoredPlatforms.has(d.platform)) continue;
    const key = keyOf(d.platform, d.modelId);
    const existing = byKey.get(key);
    if (existing) {
      if (d.displayName !== undefined) existing.displayName = d.displayName;
      if (d.contextWindow !== undefined) existing.contextWindow = d.contextWindow;
      if (d.supportsVision !== undefined) existing.supportsVision = d.supportsVision;
      if (d.supportsTools !== undefined) existing.supportsTools = d.supportsTools;
    } else {
      byKey.set(key, normalizeModel({
        platform: d.platform,
        modelId: d.modelId,
        displayName: d.displayName ?? d.modelId,
        intelligenceRank: 500,
        speedRank: 500,
        sizeLabel: 'unknown',
        limits: { rpm: null, rpd: null, tpm: null, tpd: null },
        monthlyTokenBudget: null,
        contextWindow: d.contextWindow ?? null,
        enabled: true,
        supportsVision: d.supportsVision ?? null,
        supportsTools: d.supportsTools ?? null,
      }));
    }
  }

  // Human overrides: keys are "platform/modelId" (split on the first slash —
  // modelIds themselves contain slashes). Underscore keys (_comment) are
  // documentation, not models. limits merge nested; everything else shallow.
  for (const [key, override] of Object.entries(overrides ?? {})) {
    if (key.startsWith('_')) continue;
    const slash = key.indexOf('/');
    if (slash <= 0) {
      warnings.push(`overrides: ignoring malformed key ${JSON.stringify(key)} (expected "platform/modelId")`);
      continue;
    }
    const platform = key.slice(0, slash);
    const modelId = key.slice(slash + 1);
    const mapKey = keyOf(platform, modelId);
    const existing = byKey.get(mapKey);
    if (!existing) {
      warnings.push(`overrides: ${key} does not match a baseline/discovered model; ignored`);
      continue;
    }
    if (override?._remove === true) {
      byKey.delete(mapKey);
      continue;
    }
    for (const [field, value] of Object.entries(override ?? {})) {
      if (field === '_remove' || field === 'platform' || field === 'modelId') continue;
      if (field === 'limits' && value && typeof value === 'object') {
        existing.limits = { ...existing.limits, ...value };
      } else {
        existing[field] = value;
      }
    }
  }

  // Quirks: keep global targets (platform null) and free-platform targets;
  // drop a quirk only when every one of its targets was filtered out.
  const quirks = [];
  for (const raw of baseline.quirks ?? []) {
    const q = normalizeQuirk(raw);
    const kept = q.targets.filter((t) => t.platform === null || ALLOWED_PLATFORMS.has(t.platform));
    if (q.targets.length > 0 && kept.length === 0) continue;
    quirks.push({ ...q, targets: kept });
  }

  return {
    warnings,
    models: sortModels([...byKey.values()].map(normalizeModel)),
    quirks: sortQuirks(quirks),
  };
}

export function resolveVersion({ baseline, hash, dateOverride }) {
  const baselineHash = typeof baseline?._contentHash === 'string'
    ? baseline._contentHash.replace(/^sha256:/, '')
    : undefined;
  if (baselineHash && baselineHash === hash
    && typeof baseline.version === 'string' && typeof baseline.generatedAt === 'string') {
    return { version: baseline.version, generatedAt: baseline.generatedAt, reused: true };
  }
  const candidate = dateOverride || utcDateVersion();
  if (!/^\d+\.\d+\.\d+$/.test(candidate)) {
    throw new Error(`invalid date/version ${JSON.stringify(candidate)} (expected YYYY.MM.DD)`);
  }
  let version = candidate;
  const prev = typeof baseline?.version === 'string' ? baseline.version : MIN_CATALOG_VERSION;
  if (compareVersions(version, prev) <= 0) version = incrementVersion(prev);
  if (compareVersions(version, MIN_CATALOG_VERSION) <= 0) version = incrementVersion(MIN_CATALOG_VERSION);
  // Incrementing the floor/previous could in principle still lose to the
  // other bound if versions are far apart in shape; loop until greater.
  while (compareVersions(version, prev) <= 0 || compareVersions(version, MIN_CATALOG_VERSION) <= 0) {
    version = incrementVersion(version);
  }
  return { version, generatedAt: new Date().toISOString(), reused: false };
}

function main() {
  const baselinePath = path.resolve(argValue('baseline') || process.env.CATALOG_BASELINE || path.join(CATALOG_DIR, 'baseline.json'));
  const discoveredPath = path.resolve(argValue('discovered') || process.env.CATALOG_DISCOVERED || path.join(CATALOG_DIR, 'discovered.json'));
  const overridesPath = path.resolve(argValue('overrides') || process.env.CATALOG_OVERRIDES || path.join(CATALOG_DIR, 'overrides.json'));
  const outDir = path.resolve(argValue('out-dir') || argValue('outDir') || process.env.CATALOG_OUT_DIR || path.join(REPO_ROOT, 'dist'));
  const dateOverride = argValue('date') || process.env.CATALOG_DATE;

  const baseline = readJsonIfExists(baselinePath);
  if (!baseline) {
    console.error(`merge-and-validate: baseline not found at ${baselinePath}`);
    process.exit(1);
  }
  const discovered = readJsonIfExists(discoveredPath) ?? { models: [] };
  const overrides = readJsonIfExists(overridesPath) ?? {};

  const { warnings, models, quirks } = mergeCatalogs(baseline, discovered, overrides);
  for (const w of warnings) console.error(`merge-and-validate: warning: ${w}`);

  const hash = contentHash(models, quirks);
  const { version, generatedAt, reused } = resolveVersion({ baseline, hash, dateOverride });

  const published = { version, generatedAt, tier: 'live', models, quirks };
  const problems = validateCatalog(published);
  if (problems.length > 0) {
    console.error('merge-and-validate: catalog failed validation:');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }

  const baselineOut = { ...published, _contentHash: `sha256:${hash}` };
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, `${JSON.stringify(baselineOut, null, 2)}\n`);

  const latestPath = path.join(outDir, 'v1', 'latest');
  fs.mkdirSync(path.dirname(latestPath), { recursive: true });
  fs.writeFileSync(latestPath, `${JSON.stringify(published, null, 2)}\n`);

  console.log(
    `merge-and-validate: ${models.length} models, ${quirks.length} quirks, version ${version} `
    + `(${reused ? 'unchanged content, reused baseline version' : 'content changed, bumped'}) `
    + `-> ${baselinePath}, ${latestPath}`,
  );
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
