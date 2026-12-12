// Client asset minification + content-hash manifest builder (esbuild).
// Produces minified copies of first-party browser JS/CSS into public/dist/ with a SHA-256 manifest,
// or verifies syntax + bundle savings in memory when invoked with --check.
import { transform } from 'esbuild';
import crypto from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const publicDir = path.join(root, 'public');
const distDir = path.join(publicDir, 'dist');
const checkOnly = process.argv.includes('--check');

export const CLIENT_ASSETS = [
  'retro-console.js',
  'retro-console.css',
  'omerta-ui.css',
  'noir-ui.css',
  'noir-landing.css',
  'noir-shell.js',
  'landing-loader.js',
  'player-experience.js',
  'strategy-command.js',
  'strategy-command.css',
  'world-fieldwork.js',
  'world-fieldwork.css',
  'ux-progression.js',
  'ux-quests.js',
  'ux-navigation.js',
  'ux-investigation.js',
  'ux-community.js',
  'ux-coordination.js',
  'ux-tools.js',
  'ux-feel.js',
  'ux-session.js',
  'ux-story.js',
  'ux-world.js',
  'ux-identity.js',
  'ux-task-puzzles.js',
  'ux-social.js',
  'ux-feedback.js',
  'ux-workspace.js',
  'ux-crime-minigame.js',
  'ux-flavor.js',
];

export async function buildClientAssets({ write = true } = {}) {
  const manifest = {};
  let rawBytes = 0;
  let minBytes = 0;

  if (write) await mkdir(distDir, { recursive: true });

  for (const rel of CLIENT_ASSETS) {
    const srcPath = path.join(publicDir, rel);
    const source = await readFile(srcPath, 'utf8');
    const loader = rel.endsWith('.css') ? 'css' : 'js';
    const result = await transform(source, {
      loader,
      minify: true,
      target: loader === 'js' ? 'es2020' : ['chrome90', 'firefox90', 'safari15'],
      sourcefile: rel,
    });
    const outCode = result.code;
    const hash = crypto.createHash('sha256').update(outCode).digest('hex').slice(0, 12);
    const ext = path.extname(rel);
    const base = rel.slice(0, -ext.length);
    const outFile = `${base}.${hash}${ext}`;

    const srcLen = Buffer.byteLength(source, 'utf8');
    const outLen = Buffer.byteLength(outCode, 'utf8');
    rawBytes += srcLen;
    minBytes += outLen;

    manifest[rel] = {
      file: `dist/${outFile}`,
      sha256: hash,
      rawBytes: srcLen,
      minBytes: outLen,
    };

    if (write) {
      await writeFile(path.join(distDir, outFile), outCode, 'utf8');
    }
  }

  if (write) {
    await writeFile(
      path.join(distDir, 'manifest.json'),
      JSON.stringify({ generatedAt: new Date().toISOString(), assets: manifest }, null, 2) + '\n',
      'utf8',
    );
  }

  const savedBytes = rawBytes - minBytes;
  const savedPct = rawBytes > 0 ? Math.round((savedBytes / rawBytes) * 1000) / 10 : 0;
  return { count: CLIENT_ASSETS.length, rawBytes, minBytes, savedBytes, savedPct, manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const summary = await buildClientAssets({ write: !checkOnly });
  const mode = checkOnly ? 'Checked' : 'Built';
  console.log(
    `${mode} ${summary.count} client assets: ${summary.rawBytes} -> ${summary.minBytes} bytes (-${summary.savedPct}%, saved ${summary.savedBytes} bytes).`,
  );
}
