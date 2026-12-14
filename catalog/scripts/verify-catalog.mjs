#!/usr/bin/env node
/**
 * verify-catalog — verify dist/v1/latest against the public key PINNED in
 * server/src/services/catalog-sync.ts, mirroring the server exactly:
 *   crypto.verify(null, rawBytes, pinnedPubkey, Buffer.from(sig, 'base64'))
 * where sig is the X-Catalog-Signature header served for /v1/latest from
 * dist/_headers. This catches a CATALOG_SIGNING_PRIVATE_KEY secret that does
 * not match the pinned public key before commit-back/deploy publishes a
 * catalog every client would reject. The tests use a throwaway keypair, so
 * they cannot catch that mismatch — this script, run in the workflow with
 * the repo's real pinned source, can.
 *
 * Usage: node catalog/scripts/verify-catalog.mjs
 *        [--pinned-source <path>] [--dist-dir <path>]
 * Defaults: server/src/services/catalog-sync.ts, dist.
 * Exits 1 (without printing any key material) on a missing file/header,
 * a non-"live" payload, or a failed signature verification.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function fail(message) {
  console.error(`verify-catalog: ${message}`);
  process.exit(1);
}

function loadPinnedPubkey(pinnedSource) {
  let source;
  try {
    source = fs.readFileSync(pinnedSource, 'utf8');
  } catch {
    fail(`cannot read pinned-source file ${pinnedSource}`);
  }
  // Prefer the PEM pinned as PINNED_CATALOG_PUBKEY; fall back to the first
  // PUBLIC KEY block in the file (e.g. a bare fixture file).
  const marker = source.indexOf('PINNED_CATALOG_PUBKEY');
  const scoped = marker !== -1 ? source.slice(marker) : source;
  const match = scoped.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/)
    || source.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/);
  if (!match) {
    fail(`no PUBLIC KEY PEM found in pinned source ${pinnedSource}`);
  }
  try {
    return crypto.createPublicKey({ key: match[0], format: 'pem' });
  } catch {
    fail(`pinned PUBLIC KEY in ${pinnedSource} is not a valid PEM public key`);
  }
}

function loadSignature(headersPath) {
  let headers;
  try {
    headers = fs.readFileSync(headersPath, 'utf8');
  } catch {
    fail(`cannot read ${headersPath} (sign the catalog first)`);
  }
  // Cloudflare _headers format: a path line, then indented header lines.
  let inLatest = false;
  for (const line of headers.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) {
      inLatest = line.trim() === '/v1/latest';
      continue;
    }
    if (inLatest) {
      const match = line.match(/^\s*X-Catalog-Signature:\s*(\S+)\s*$/i);
      if (match) return match[1];
    }
  }
  fail(`no X-Catalog-Signature header for /v1/latest in ${headersPath}`);
}

function main() {
  const pinnedSource = path.resolve(
    argValue('pinned-source') || 'server/src/services/catalog-sync.ts',
  );
  const distDir = path.resolve(argValue('dist-dir') || 'dist');
  const latestPath = path.join(distDir, 'v1', 'latest');
  const headersPath = path.join(distDir, '_headers');

  const pubkey = loadPinnedPubkey(pinnedSource);
  const signature = loadSignature(headersPath);

  let bytes;
  try {
    bytes = fs.readFileSync(latestPath);
  } catch {
    fail(`cannot read ${latestPath} (run merge-and-validate first)`);
  }

  let payload;
  try {
    payload = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail(`${latestPath} does not parse as JSON`);
  }
  if (!payload || payload.tier !== 'live') {
    fail(`${latestPath} payload tier is not "live"`);
  }

  let verified;
  try {
    verified = crypto.verify(null, bytes, pubkey, Buffer.from(signature, 'base64'));
  } catch {
    fail('signature verification FAILED — catalog signature does not verify against the pinned public key');
  }
  if (!verified) {
    fail('signature verification FAILED — catalog signature does not verify against the pinned public key (CATALOG_SIGNING_PRIVATE_KEY secret likely mismatches PINNED_CATALOG_PUBKEY)');
  }
  console.log(`verify-catalog: signature verified for ${latestPath} against pinned key in ${pinnedSource}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
