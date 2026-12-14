#!/usr/bin/env node
/**
 * init-keys — mint a NEW Ed25519 catalog signing keypair, pin the public key
 * in server/src/services/catalog-sync.ts (PINNED_CATALOG_PUBKEY), and write
 * the private key to catalog/signing-private.pem.
 *
 * This is an operator tool: run it once, paste the printed private key into
 * the GitHub secret CATALOG_SIGNING_PRIVATE_KEY, and never commit
 * signing-private.pem. Rotating the keypair invalidates every catalog signed
 * with the old key, so only run it when you intend to republish with the new
 * pinned pubkey.
 *
 * Usage: node catalog/scripts/init-keys.mjs [--dry-run]
 *        [--target <catalog-sync.ts>] [--out <private-key path>]
 * Env: CATALOG_SYNC_PATH, CATALOG_PRIVATE_KEY_PATH.
 * --dry-run prints only a fingerprint (and the public key) and writes nothing.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(CATALOG_DIR, '..');

function argValue(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const PINNED_RE = /const PINNED_CATALOG_PUBKEY = `-----BEGIN PUBLIC KEY-----[^`]*-----END PUBLIC KEY-----\s*`;/g;

function fingerprint(pem) {
  return crypto.createHash('sha256').update(pem, 'utf8').digest('hex');
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const targetPath = path.resolve(
    argValue('target') || process.env.CATALOG_SYNC_PATH
    || path.join(REPO_ROOT, 'server', 'src', 'services', 'catalog-sync.ts'),
  );
  const privateKeyPath = path.resolve(
    argValue('out') || process.env.CATALOG_PRIVATE_KEY_PATH
    || path.join(CATALOG_DIR, 'signing-private.pem'),
  );

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  if (dryRun) {
    console.log(`init-keys (dry-run): public key fingerprint sha256:${fingerprint(publicPem)}`);
    console.log(publicPem.trim());
    console.log('init-keys (dry-run): nothing written.');
    return;
  }

  let source;
  try {
    source = fs.readFileSync(targetPath, 'utf8');
  } catch {
    console.error(`init-keys: cannot read ${targetPath}`);
    process.exit(1);
  }
  const matches = [...source.matchAll(PINNED_RE)];
  if (matches.length !== 1) {
    console.error(
      `init-keys: expected exactly one PINNED_CATALOG_PUBKEY template literal in ${targetPath}, `
      + `found ${matches.length}. Refusing to edit.`,
    );
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(privateKeyPath), { recursive: true });
  fs.writeFileSync(privateKeyPath, privatePem, { mode: 0o600 });
  try { fs.chmodSync(privateKeyPath, 0o600); } catch { /* best effort (e.g. Windows) */ }

  const replacement = 'const PINNED_CATALOG_PUBKEY = `' + publicPem + '`;';
  const updated = source.replace(PINNED_RE, replacement);
  fs.writeFileSync(targetPath, updated);

  console.log('');
  console.log('=== NEW CATALOG SIGNING PRIVATE KEY (Ed25519) ===');
  console.log(privatePem.trim());
  console.log('=== END PRIVATE KEY ===');
  console.log('');
  console.log(`Public key fingerprint: sha256:${fingerprint(publicPem)}`);
  console.log(`Pinned public key updated in: ${targetPath}`);
  console.log(`Private key also written to: ${privateKeyPath} (mode 0600)`);
  console.log('');
  console.log('NEXT STEPS:');
  console.log('  1. Paste the private key above into the GitHub repository secret');
  console.log('     CATALOG_SIGNING_PRIVATE_KEY (Settings > Secrets and variables > Actions).');
  console.log('  2. Commit the PINNED_CATALOG_PUBKEY change in catalog-sync.ts and ship it.');
  console.log('  3. Delete the printed key from your terminal scrollback and from');
  console.log('     signing-private.pem once it is stored in the secret manager.');
  console.log('');
  console.log('WARNING: signing-private.pem must NEVER be committed or shared. Anyone');
  console.log('holding it can sign malicious catalogs that every install will trust.');
  console.log('If it leaks, mint a new keypair with this script immediately (rotation');
  console.log('invalidates all catalogs signed with the leaked key).');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) main();
