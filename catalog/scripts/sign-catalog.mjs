#!/usr/bin/env node
/**
 * sign-catalog — sign dist/v1/latest with Ed25519. The server verifies
 * crypto.verify(null, rawBytes, pubkey, Buffer.from(sig, 'base64')) over the
 * EXACT file bytes, so this script signs the file as-is and never
 * re-serializes it. The signature is delivered out-of-band via the
 * _headers file Cloudflare Pages serves next to the document.
 *
 * Private key: CATALOG_SIGNING_PRIVATE_KEY (PEM; literal "\n" sequences are
 * unescaped, and a base64-encoded PEM is decoded). The key is never logged.
 *
 * Usage: node catalog/scripts/sign-catalog.mjs [--latest <path>]
 *        [--headers <path>] [--out-dir <path>]
 * Env: CATALOG_LATEST_PATH, CATALOG_HEADERS_PATH, CATALOG_OUT_DIR.
 * Defaults: dist/v1/latest -> dist/_headers.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function loadPrivateKey(raw) {
  if (!raw || !String(raw).trim()) {
    throw new Error('CATALOG_SIGNING_PRIVATE_KEY is not set (Ed25519 private key PEM required)');
  }
  let pem = String(raw).trim().replace(/\\n/g, '\n');
  if (!pem.includes('BEGIN') && /^[A-Za-z0-9+/=\s]+$/.test(pem)) {
    const decoded = Buffer.from(pem.replace(/\s+/g, ''), 'base64').toString('utf8');
    if (decoded.includes('BEGIN')) pem = decoded.trim();
  }
  let key;
  try {
    key = crypto.createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new Error('CATALOG_SIGNING_PRIVATE_KEY is not a valid PEM private key');
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`CATALOG_SIGNING_PRIVATE_KEY is a ${key.asymmetricKeyType} key, expected ed25519`);
  }
  return key;
}

function main() {
  const outDirArg = argValue('out-dir') || argValue('outDir') || process.env.CATALOG_OUT_DIR;
  const latestPath = path.resolve(
    argValue('latest') || argValue('file') || process.env.CATALOG_LATEST_PATH
    || (outDirArg ? path.join(outDirArg, 'v1', 'latest') : path.join('dist', 'v1', 'latest')),
  );
  const headersPath = path.resolve(
    argValue('headers') || process.env.CATALOG_HEADERS_PATH
    || (outDirArg
      ? path.join(outDirArg, '_headers')
      : path.join(path.dirname(path.dirname(latestPath)), '_headers')),
  );

  let key;
  try {
    key = loadPrivateKey(process.env.CATALOG_SIGNING_PRIVATE_KEY);
  } catch (err) {
    console.error(`sign-catalog: ${err.message}`);
    process.exit(1);
  }

  let bytes;
  try {
    bytes = fs.readFileSync(latestPath);
  } catch {
    console.error(`sign-catalog: cannot read ${latestPath} (run merge-and-validate first)`);
    process.exit(1);
  }

  const signature = crypto.sign(null, bytes, key).toString('base64');
  const headers = '/v1/latest\n'
    + '  Content-Type: application/json; charset=utf-8\n'
    + `  X-Catalog-Signature: ${signature}\n`
    + '  Cache-Control: public, max-age=300\n';
  fs.mkdirSync(path.dirname(headersPath), { recursive: true });
  fs.writeFileSync(headersPath, headers);
  console.log(`sign-catalog: signed ${latestPath} -> ${headersPath}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
