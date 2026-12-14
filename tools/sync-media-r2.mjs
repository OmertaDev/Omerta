#!/usr/bin/env node
// Zero-dependency S3 / Cloudflare R2 SigV4 uploader for public/art/* (Wave 35 #47).
// Cloudflare R2 free tier gives 10 GB storage + 0 egress fees ($0/mo).
//
// Usage:
//   R2_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com \
//   R2_BUCKET=omerta-media \
//   R2_ACCESS_KEY_ID=... \
//   R2_SECRET_ACCESS_KEY=... \
//   node tools/sync-media-r2.mjs [--dry-run] [--prefix=art]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ART_DIR = path.join(ROOT, 'public', 'art');

const CONTENT_TYPES = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.woff2': 'font/woff2',
  '.vtt': 'text/vtt; charset=utf-8',
};

const SKIP_EXTENSIONS = new Set(['.json', '.html', '.md']);

function walkFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SKIP_EXTENSIONS.has(ext) || !CONTENT_TYPES[ext]) continue;
      out.push({
        fullPath: full,
        relPath: path.relative(base, full).replace(/\\/g, '/'),
        contentType: CONTENT_TYPES[ext],
        size: fs.statSync(full).size,
      });
    }
  }
  return out;
}

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function signSigV4({ method, url, headers, payloadHash, accessKeyId, secretAccessKey, region = 'auto', service = 's3', now = new Date() }) {
  const u = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const canonicalHeadersObj = {
    host: u.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), String(v).trim()])),
  };
  const sortedKeys = Object.keys(canonicalHeadersObj).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${canonicalHeadersObj[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalPath = u.pathname.split('/').map((seg) => encodeURIComponent(decodeURIComponent(seg))).join('/');
  const canonicalRequest = [method, canonicalPath, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return {
    ...canonicalHeadersObj,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function planR2Sync(files = walkFiles(ART_DIR), { prefix = 'art' } = {}) {
  const cleanPrefix = String(prefix || 'art').replace(/^\/+|\/+$/g, '');
  let totalBytes = 0;
  const objects = files.map((f) => {
    totalBytes += f.size;
    return {
      key: cleanPrefix ? `${cleanPrefix}/${f.relPath}` : f.relPath,
      fullPath: f.fullPath,
      contentType: f.contentType,
      size: f.size,
      cacheControl: 'public, max-age=31536000, immutable',
    };
  });
  return { count: objects.length, totalBytes, objects };
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const prefixArg = args.find((a) => a.startsWith('--prefix='));
  const prefix = prefixArg ? prefixArg.slice('--prefix='.length) : 'art';
  const plan = planR2Sync(walkFiles(ART_DIR), { prefix });

  if (dryRun) {
    console.log(JSON.stringify({
      dryRun: true,
      files: plan.count,
      totalMb: Number((plan.totalBytes / 1048576).toFixed(2)),
      sample: plan.objects.slice(0, 10).map((o) => ({ key: o.key, contentType: o.contentType, kb: Math.round(o.size / 1024) })),
    }, null, 2));
    return;
  }

  const endpoint = String(process.env.R2_ENDPOINT || '').replace(/\/+$/, '');
  const bucket = String(process.env.R2_BUCKET || '').trim();
  const accessKeyId = String(process.env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const region = String(process.env.R2_REGION || 'auto').trim();
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    console.error('Set R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY (or pass --dry-run).');
    process.exit(1);
  }

  let uploaded = 0;
  let skipped = 0;
  const rawConcurrency = Number(process.env.R2_CONCURRENCY ?? 4);
  const concurrency = Math.max(1, Math.min(8, Number.isFinite(rawConcurrency) && rawConcurrency > 0 ? Math.trunc(rawConcurrency) : 4));
  let nextIdx = 0;

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (nextIdx < plan.objects.length) {
      const obj = plan.objects[nextIdx++];
      const body = fs.readFileSync(obj.fullPath);
      const md5 = crypto.createHash('md5').update(body).digest('hex');
      const targetUrl = `${endpoint}/${bucket}/${obj.key}`;

      // HEAD check by ETag so unchanged binaries skip upload
      const headHeaders = signSigV4({
        method: 'HEAD',
        url: targetUrl,
        headers: {},
        payloadHash: sha256Hex(''),
        accessKeyId,
        secretAccessKey,
        region,
      });
      const headRes = await fetch(targetUrl, { method: 'HEAD', headers: headHeaders });
      const remoteEtag = String(headRes.headers.get('etag') || '').replace(/"/g, '');
      if (headRes.ok && remoteEtag === md5) {
        skipped++;
        continue;
      }

      const payloadHash = sha256Hex(body);
      const putHeaders = signSigV4({
        method: 'PUT',
        url: targetUrl,
        headers: {
          'content-type': obj.contentType,
          'cache-control': obj.cacheControl,
        },
        payloadHash,
        accessKeyId,
        secretAccessKey,
        region,
      });
      const putRes = await fetch(targetUrl, { method: 'PUT', headers: putHeaders, body });
      if (!putRes.ok) {
        const text = await putRes.text().catch(() => '');
        throw new Error(`R2 upload failed for ${obj.key}: HTTP ${putRes.status} ${text.slice(0, 200)}`);
      }
      uploaded++;
    }
  }));

  console.log(`[media:sync-r2] done — uploaded=${uploaded}, unchanged_skipped=${skipped}, total=${plan.count}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
