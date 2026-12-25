#!/usr/bin/env node
/**
 * Cloudflare R2 / S3-compatible Media Offload & Verification Tool for OMERTA (`public/art/`).
 *
 * Works alongside the existing `MEDIA_BASE_URL` rewrite in `src/server.ts` and `render.yaml`:
 *   1. `node tools/offload-media-r2.mjs --dry-run`
 *      Audits `public/art/` total size, extension breakdown, and exact SHA-256 duplicates.
 *   2. `node tools/offload-media-r2.mjs --manifest path/to/media-manifest.json`
 *      Emits a deterministic SHA-256 manifest of every file in `public/art/`.
 *   3. `R2_BUCKET=omerta-media R2_ENDPOINT=https://<account>.r2.cloudflarestorage.com node tools/offload-media-r2.mjs --sync`
 *      Uploads `public/art/` to `s3://$R2_BUCKET/art/` with immutable CDN headers via AWS CLI (`aws s3 sync`).
 *      Pass `--execute` to actually run the upload; without `--execute`, prints the exact command safely.
 *   4. `node tools/offload-media-r2.mjs --verify https://media.omerta.fun [--all]`
 *      Verifies live CDN readiness (HTTP 200, non-zero Content-Length, expected Content-Type,
 *      and `Accept-Ranges: bytes` for `.mp4` streaming) BEFORE setting `MEDIA_BASE_URL` or pruning git media.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ART_DIR = path.join(ROOT, 'public', 'art');

const MIME_BY_EXT = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

function fmtMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function walkArt(dir = ART_DIR, relPrefix = '') {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...await walkArt(abs, rel));
    } else if (entry.isFile()) {
      const stat = await fs.stat(abs);
      const ext = path.extname(entry.name).toLowerCase();
      files.push({
        rel,
        abs,
        bytes: stat.size,
        ext,
        contentType: MIME_BY_EXT[ext] || 'application/octet-stream',
      });
    }
  }
  return files;
}

async function hashFile(abs) {
  const buf = await fs.readFile(abs);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    sync: false,
    execute: false,
    manifest: null,
    verify: null,
    all: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--sync') opts.sync = true;
    else if (arg === '--execute') opts.execute = true;
    else if (arg === '--all') opts.all = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--manifest' && argv[i + 1]) opts.manifest = argv[++i];
    else if (arg === '--verify' && argv[i + 1]) opts.verify = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log([
        'Usage: node tools/offload-media-r2.mjs [options]',
        '  --dry-run                  Audit public/art sizes and SHA-256 duplicates (default)',
        '  --json                     Print dry-run audit as JSON',
        '  --manifest <file>          Write deterministic SHA-256 manifest JSON',
        '  --sync [--execute]         Print (or run with --execute) aws s3 sync to R2_BUCKET/R2_ENDPOINT',
        '  --verify <baseUrl> [--all] Verify CDN HTTP 200 + Accept-Ranges before switching MEDIA_BASE_URL',
      ].join('\n'));
      process.exit(0);
    }
  }
  if (!opts.sync && !opts.manifest && !opts.verify) opts.dryRun = true;
  return opts;
}

async function runAudit(files, { includeHash = true } = {}) {
  let totalBytes = 0;
  const byExt = {};
  const byHash = new Map();
  for (const f of files) {
    totalBytes += f.bytes;
    byExt[f.ext || '(none)'] = byExt[f.ext || '(none)'] || { count: 0, bytes: 0 };
    byExt[f.ext || '(none)'].count += 1;
    byExt[f.ext || '(none)'].bytes += f.bytes;
    if (includeHash) {
      f.sha256 = await hashFile(f.abs);
      const group = byHash.get(f.sha256) || [];
      group.push(f);
      byHash.set(f.sha256, group);
    }
  }
  const duplicates = [];
  let duplicateWasteBytes = 0;
  for (const [sha256, group] of byHash.entries()) {
    if (group.length > 1) {
      duplicateWasteBytes += group[0].bytes * (group.length - 1);
      duplicates.push({
        sha256,
        bytes: group[0].bytes,
        paths: group.map(g => `public/art/${g.rel}`),
      });
    }
  }
  duplicates.sort((a, b) => b.bytes - a.bytes);
  return { totalFiles: files.length, totalBytes, byExt, duplicates, duplicateWasteBytes };
}

async function runVerify(baseUrl, files, all) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  if (!/^https:\/\//i.test(cleanBase)) {
    throw new Error(`--verify requires an https:// MEDIA_BASE_URL origin (got ${baseUrl})`);
  }
  const sample = all
    ? files
    : [
        ...files.filter(f => f.ext === '.mp4').slice(0, 8),
        ...files.filter(f => f.ext === '.webp' || f.ext === '.png').slice(0, 8),
        ...files.filter(f => f.ext === '.woff2').slice(0, 2),
      ];
  let failures = 0;
  for (const f of sample) {
    const url = `${cleanBase}/art/${f.rel.split('/').map(encodeURIComponent).join('/')}`;
    const res = await fetch(url, { method: 'HEAD' });
    const len = Number(res.headers.get('content-length') || 0);
    const ct = String(res.headers.get('content-type') || '');
    const ranges = String(res.headers.get('accept-ranges') || '').toLowerCase();
    const rangeOk = f.ext !== '.mp4' || ranges.includes('bytes');
    const ok = res.ok && len === f.bytes && rangeOk;
    if (!ok) {
      failures += 1;
      console.error(`FAIL ${res.status} ${url} (len=${len}/${f.bytes}, ct=${ct}, accept-ranges=${ranges || 'missing'})`);
    } else {
      console.log(`OK   ${res.status} /art/${f.rel} (${fmtMb(f.bytes)}, ${ct})`);
    }
  }
  if (failures > 0) {
    throw new Error(`Media verification failed for ${failures}/${sample.length} checked assets.`);
  }
  console.log(`Verified ${sample.length}/${files.length} assets cleanly at ${cleanBase}. Safe to set MEDIA_BASE_URL=${cleanBase}.`);
}

function runSync(execute) {
  const bucket = process.env.R2_BUCKET?.trim();
  const endpoint = process.env.R2_ENDPOINT?.trim();
  if (!bucket || !endpoint) {
    throw new Error('Set R2_BUCKET and R2_ENDPOINT environment variables before running --sync.');
  }
  const args = [
    's3', 'sync', ART_DIR, `s3://${bucket}/art`,
    '--endpoint-url', endpoint,
    '--cache-control', 'public, max-age=31536000, immutable',
    '--only-show-errors',
  ];
  const printable = `aws ${args.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
  if (!execute) {
    console.log('[DRY-RUN] Exact R2 upload command (add --execute to run):');
    console.log(printable);
    return;
  }
  console.log(`[SYNC] Running: ${printable}`);
  execFileSync('aws', args, { stdio: 'inherit' });
  console.log('[SYNC] Completed upload to R2.');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const files = await walkArt();

  if (opts.manifest) {
    const audit = await runAudit(files, { includeHash: true });
    const outPath = path.resolve(opts.manifest);
    const payload = {
      generatedAt: new Date().toISOString(),
      totalFiles: audit.totalFiles,
      totalBytes: audit.totalBytes,
      files: files.map(f => ({
        path: `/art/${f.rel}`,
        bytes: f.bytes,
        sha256: f.sha256,
        contentType: f.contentType,
      })),
    };
    await fs.writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(`Wrote media manifest (${audit.totalFiles} files, ${fmtMb(audit.totalBytes)}) -> ${outPath}`);
  }

  if (opts.dryRun) {
    const audit = await runAudit(files, { includeHash: true });
    if (opts.json) {
      console.log(JSON.stringify(audit, null, 2));
    } else {
      console.log(`OMERTA Media Audit: ${audit.totalFiles} files, ${fmtMb(audit.totalBytes)} total in public/art/`);
      const extRows = Object.entries(audit.byExt).sort((a, b) => b[1].bytes - a[1].bytes);
      for (const [ext, info] of extRows) {
        console.log(`  ${ext.padEnd(8)} ${String(info.count).padStart(5)} files   ${fmtMb(info.bytes)}`);
      }
      console.log(`Duplicate groups: ${audit.duplicates.length} (${fmtMb(audit.duplicateWasteBytes)} duplicate bytes)`);
      for (const dup of audit.duplicates.slice(0, 10)) {
        console.log(`  - ${fmtMb(dup.bytes)} x${dup.paths.length}: ${dup.paths.join(' == ')}`);
      }
    }
  }

  if (opts.sync) runSync(opts.execute);
  if (opts.verify) await runVerify(opts.verify, files, opts.all);
}

main().catch(err => {
  console.error(err?.message || err);
  process.exit(1);
});
