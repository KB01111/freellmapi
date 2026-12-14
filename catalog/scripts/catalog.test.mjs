#!/usr/bin/env node
/**
 * catalog.test — end-to-end (merge -> sign -> verify) over fixture files in a
 * temp dir, mirroring server/src/services/catalog-sync.ts verification:
 *   crypto.verify(null, rawBytes, pubkey, Buffer.from(sig, 'base64'))
 * Uses its own throwaway Ed25519 keypair; never touches any real key.
 *
 * Run: node --test catalog/scripts/catalog.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MERGE = path.join(SCRIPT_DIR, 'merge-and-validate.mjs');
const SIGN = path.join(SCRIPT_DIR, 'sign-catalog.mjs');
const VERIFY = path.join(SCRIPT_DIR, 'verify-catalog.mjs');
const INIT_KEYS = path.join(SCRIPT_DIR, 'init-keys.mjs');
const DISCOVER = path.join(SCRIPT_DIR, 'discover.mjs');
const DATE = '2026.12.13';

function model(platform, modelId, extra = {}) {
  return {
    platform,
    modelId,
    displayName: modelId,
    intelligenceRank: 10,
    speedRank: 20,
    sizeLabel: 'Medium',
    limits: { rpm: 10, rpd: 100, tpm: null, tpd: null },
    monthlyTokenBudget: null,
    contextWindow: 131072,
    enabled: true,
    supportsVision: false,
    supportsTools: true,
    ...extra,
  };
}

function runMerge(dir) {
  return spawnSync(process.execPath, [
    MERGE,
    '--baseline', path.join(dir, 'baseline.json'),
    '--discovered', path.join(dir, 'discovered.json'),
    '--overrides', path.join(dir, 'overrides.json'),
    '--out-dir', path.join(dir, 'dist'),
    '--date', DATE,
  ], { encoding: 'utf8' });
}

test('merge + sign + verify (mirrors catalog-sync)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-catalog-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const baseline = {
    version: '2026.01.01',
    generatedAt: '2026-01-01T00:00:00.000Z',
    tier: 'live',
    _contentHash: `sha256:${'0'.repeat(64)}`,
    models: [
      model('groq', 'llama-test'),
      model('groq', 'compound-test'),
      model('cerebras', 'cerebras-a'),
      model('cerebras', 'cerebras-b'),
      model('cerebras', 'cerebras-c'),
      model('openrouter', 'foo/bar:free'),
    ],
    quirks: [
      {
        slug: 'global-test-quirk', title: 'Global', body: 'Applies everywhere.',
        severity: 'warning',
        targets: [{ platform: null, modelGlob: '*test*' }],
      },
      {
        slug: 'groq-test-quirk', title: 'Groq', body: 'Groq only.',
        severity: 'info',
        targets: [{ platform: 'groq', modelGlob: null }],
      },
    ],
  };
  fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify(baseline, null, 2));

  const discovered = {
    discoveredAt: new Date().toISOString(),
    skipped: [],
    models: [
      // groq: 2 discovered vs 2 baseline -> passes floor; one new model.
      { platform: 'groq', modelId: 'llama-test', contextWindow: 999999 },
      { platform: 'groq', modelId: 'new-model', displayName: 'Brand New', contextWindow: 65536, supportsTools: true },
      // cerebras: 1 discovered vs 3 baseline -> below 50% floor, ignored.
      { platform: 'cerebras', modelId: 'cerebras-new', displayName: 'Should Be Ignored' },
      // openrouter: absent entirely (skipped provider) -> baseline preserved.
    ],
  };
  fs.writeFileSync(path.join(dir, 'discovered.json'), JSON.stringify(discovered, null, 2));

  const overrides = {
    _comment: 'fixture',
    'groq/llama-test': { limits: { rpm: 999 }, supportsTools: false },
    'openrouter/foo/bar:free': { _remove: true },
  };
  fs.writeFileSync(path.join(dir, 'overrides.json'), JSON.stringify(overrides, null, 2));

  const merge = runMerge(dir);
  assert.equal(merge.status, 0, merge.stderr);

  const latestPath = path.join(dir, 'dist', 'v1', 'latest');
  const raw = fs.readFileSync(latestPath);
  const published = JSON.parse(raw.toString('utf8'));
  assert.equal(published.tier, 'live');
  assert.ok(!('_contentHash' in published), 'pipeline-internal keys stripped');
  assert.ok(published.version > '2026.06.07', `version ${published.version} above floor`);
  assert.equal(published.version, DATE);
  assert.notEqual(published.version, baseline.version, 'version bumped vs fixture');

  const byId = new Map(published.models.map((m) => [`${m.platform}/${m.modelId}`, m]));
  // Override applied (limits nested-merged, other fields untouched).
  assert.equal(byId.get('groq/llama-test').limits.rpm, 999);
  assert.equal(byId.get('groq/llama-test').limits.rpd, 100);
  assert.equal(byId.get('groq/llama-test').supportsTools, false);
  // Discovery enriched the existing model.
  assert.equal(byId.get('groq/llama-test').contextWindow, 999999);
  // _remove dropped the model.
  assert.ok(!byId.has('openrouter/foo/bar:free'), 'removed model gone');
  // Sanity floor: cerebras baseline preserved, its lone discovered model ignored.
  assert.ok(byId.has('cerebras/cerebras-a') && byId.has('cerebras/cerebras-c'));
  assert.ok(!byId.has('cerebras/cerebras-new'), 'below-floor discovery ignored');
  // New discovered model gets documented defaults.
  const fresh = byId.get('groq/new-model');
  assert.ok(fresh, 'new discovered model present');
  assert.equal(fresh.displayName, 'Brand New');
  assert.equal(fresh.intelligenceRank, 500);
  assert.equal(fresh.speedRank, 500);
  assert.equal(fresh.sizeLabel, 'unknown');
  assert.deepEqual(fresh.limits, { rpm: null, rpd: null, tpm: null, tpd: null });
  assert.equal(fresh.contextWindow, 65536);
  assert.equal(fresh.enabled, true);
  // Quirks survive (global + free-platform target).
  assert.equal(published.quirks.length, 2);

  // Re-running with unchanged content reuses the version (stable hash).
  const again = runMerge(dir);
  assert.equal(again.status, 0, again.stderr);
  const republished = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  assert.equal(republished.version, DATE, 'unchanged content keeps version');
  assert.equal(republished.generatedAt, published.generatedAt);

  // --- sign with a throwaway keypair, verify exactly like catalog-sync ---
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const sign = spawnSync(process.execPath, [SIGN, '--out-dir', path.join(dir, 'dist')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      // Literal \n form, as stored in a CI secret / env file.
      CATALOG_SIGNING_PRIVATE_KEY: privatePem.replace(/\n/g, '\\n'),
    },
  });
  assert.equal(sign.status, 0, sign.stderr);

  const headers = fs.readFileSync(path.join(dir, 'dist', '_headers'), 'utf8');
  const sigMatch = headers.match(/^\s*X-Catalog-Signature:\s*(\S+)\s*$/m);
  assert.ok(sigMatch, `_headers carries a signature:\n${headers}`);
  const sig = sigMatch[1];
  assert.ok(headers.startsWith('/v1/latest\n'));
  assert.match(headers, /Cache-Control: public, max-age=300/);

  const verify = (bytes) => crypto.verify(null, bytes, publicKey, Buffer.from(sig, 'base64'));
  assert.equal(verify(raw), true, 'signature verifies over exact dist bytes');
  const tampered = Buffer.from(raw);
  tampered[tampered.length - 3] ^= 0xff;
  assert.equal(verify(tampered), false, 'tampered byte fails verification');
});

test('discovery merges Google pages, refreshes context limits and keeps Groq chat only', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-discover-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mockFetch = `
    let googlePages = 0;
    globalThis.fetch = async (input) => {
      const url = new URL(input);
      if (url.hostname === 'generativelanguage.googleapis.com') {
        const page = ++googlePages;
        const token = url.searchParams.get('pageToken');
        if (page === 1 && token === null) return Response.json({
          nextPageToken: 'next/+',
          models: [{ name: 'models/gemini-existing', inputTokenLimit: 32000, supportedGenerationMethods: ['generateContent'] }],
        });
        if (page === 2 && token === 'next/+') return Response.json({
          models: [
            { name: 'models/gemini-new', inputTokenLimit: 64000, supportedGenerationMethods: ['generateContent'] },
            { name: 'models/embedding-test', inputTokenLimit: 2048, supportedGenerationMethods: ['embedContent'] },
          ],
        });
      }
      if (url.hostname === 'api.groq.com') return Response.json({
        data: ['groq/compound-mini', 'whisper-large-v3', 'canopylabs/orpheus-v1-english',
          'meta-llama/llama-prompt-guard-2-86m', 'meta-llama/llama-guard-4-12b'].map(id => ({ id })),
      });
      if (url.hostname === 'openrouter.ai') return Response.json({ data: [] });
      throw new Error('Unexpected provider request');
    };
  `;
  const res = spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(mockFetch)}`,
    DISCOVER, '--out', path.join(dir, 'discovered.json'),
  ], { encoding: 'utf8', env: { GEMINI_API_KEY: 'test', GROQ_API_KEY: 'test' } });
  assert.equal(res.status, 0, res.stderr);
  const { models } = JSON.parse(fs.readFileSync(path.join(dir, 'discovered.json'), 'utf8'));
  assert.deepEqual(models.map(m => [m.modelId, m.contextWindow]), [
    ['gemini-existing', 32000], ['gemini-new', 64000], ['groq/compound-mini', undefined],
  ]);
  fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify({
    version: '2026.01.01', models: [
      model('google', 'gemini-existing'), model('google', 'gemini-baseline-2'),
      model('google', 'gemini-baseline-3'), model('google', 'gemini-baseline-4'),
      model('groq', 'whisper-large-v3'),
    ],
  }));
  const merge = runMerge(dir);
  assert.equal(merge.status, 0, merge.stderr);
  const published = JSON.parse(fs.readFileSync(path.join(dir, 'dist', 'v1', 'latest'), 'utf8'));
  const byId = new Map(published.models.map(m => [m.modelId, m]));
  assert.equal(byId.get('gemini-existing').contextWindow, 32000);
  assert.equal(byId.get('gemini-new').contextWindow, 64000);
  assert.ok(!byId.has('whisper-large-v3'));
});

test('merge retains Cloudflare, drops GitHub and rejects bad field types', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-catalog-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseline = {
    version: '2026.01.01',
    generatedAt: '2026-01-01T00:00:00.000Z',
    tier: 'live',
    // github was removed upstream (not in the Platform union): filtered out.
    models: [model('groq', 'ok'), model('github', 'gpt-4o'), model('cloudflare', '@cf/model')],
    quirks: [],
  };
  fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify(baseline));
  fs.writeFileSync(path.join(dir, 'overrides.json'), '{}');
  let res = runMerge(dir);
  assert.equal(res.status, 0, res.stderr);
  const published = JSON.parse(fs.readFileSync(path.join(dir, 'dist', 'v1', 'latest'), 'utf8'));
  assert.deepEqual(published.models.map((m) => m.platform), ['cloudflare', 'groq']);

  // A type-breaking override must fail validation loudly (exit 1, no publish).
  fs.writeFileSync(path.join(dir, 'overrides.json'), JSON.stringify({ 'groq/ok': { displayName: 42 } }));
  res = runMerge(dir);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /displayName is not a string/);
});

test('sign fails loudly without a key', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-catalog-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'latest'), '{}');
  const env = { ...process.env };
  delete env.CATALOG_SIGNING_PRIVATE_KEY;
  const res = spawnSync(process.execPath, [SIGN, '--latest', path.join(dir, 'latest'), '--headers', path.join(dir, '_headers')], { encoding: 'utf8', env });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /CATALOG_SIGNING_PRIVATE_KEY/);
});

test('verify-catalog passes with matching pinned key and fails with wrong pinned key', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-catalog-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const distDir = path.join(dir, 'dist');
  fs.mkdirSync(path.join(distDir, 'v1'), { recursive: true });
  fs.writeFileSync(
    path.join(distDir, 'v1', 'latest'),
    JSON.stringify({ version: DATE, generatedAt: '2026-12-13T00:00:00.000Z', tier: 'live', models: [], quirks: [] }),
  );

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const sign = spawnSync(process.execPath, [SIGN, '--out-dir', distDir], {
    encoding: 'utf8',
    env: { ...process.env, CATALOG_SIGNING_PRIVATE_KEY: privatePem.replace(/\n/g, '\\n') },
  });
  assert.equal(sign.status, 0, sign.stderr);

  const pinnedFor = (key) => {
    const pem = key.export({ type: 'spki', format: 'pem' });
    const pinnedPath = path.join(dir, `pinned-${Math.random().toString(36).slice(2)}.ts`);
    fs.writeFileSync(pinnedPath, 'const PINNED_CATALOG_PUBKEY = `' + pem + '`;\n');
    return pinnedPath;
  };
  const runVerify = (pinnedSource) => spawnSync(process.execPath, [
    VERIFY, '--pinned-source', pinnedSource, '--dist-dir', distDir,
  ], { encoding: 'utf8' });

  const ok = runVerify(pinnedFor(publicKey));
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /signature verified/);

  const wrong = crypto.generateKeyPairSync('ed25519');
  const bad = runVerify(pinnedFor(wrong.publicKey));
  assert.notEqual(bad.status, 0, 'wrong pinned pubkey must fail verification');
  assert.match(bad.stderr, /verification FAILED/);
  assert.ok(!bad.stderr.includes('PRIVATE KEY'), 'verify must not print key material');
});

test('init-keys --dry-run writes nothing and prints no private key', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freellmapi-catalog-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'catalog-sync.ts');
  const sentinel = 'const PINNED_CATALOG_PUBKEY = `-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n`;\n';
  fs.writeFileSync(target, sentinel);
  const out = path.join(dir, 'signing-private.pem');
  const res = spawnSync(process.execPath, [INIT_KEYS, '--dry-run', '--target', target, '--out', out], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /fingerprint sha256:[0-9a-f]{64}/);
  assert.ok(!res.stdout.includes('PRIVATE KEY'), 'dry-run must not print a private key');
  assert.equal(fs.readFileSync(target, 'utf8'), sentinel, 'target untouched');
  assert.ok(!fs.existsSync(out), 'no key file written');
});
