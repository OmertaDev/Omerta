// Client asset minification + content-hash manifest builder (esbuild).
// Produces minified copies of first-party browser JS/CSS into public/dist/ with a SHA-256 manifest,
// or verifies syntax + bundle savings in memory when invoked with --check.
import { transform } from 'esbuild';
import crypto from 'node:crypto';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const publicDir = path.join(root, 'public');
const distDir = path.join(publicDir, 'dist');
const checkOnly = process.argv.includes('--check');

export const CLIENT_ASSETS = [
  'game-core.css',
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
  'strategy-atmosphere.js',
  'strategy-atmosphere.css',
  'site-analytics.js',
  'world-fieldwork.js',
  'world-fieldwork.css',
  'city-adventure-ui.js',
  'city-home-ui.js',
  'ux-progression.js',
  'ux-progression.css',
  'ux-quests.js',
  'ux-quests.css',
  'ux-navigation.js',
  'ux-navigation.css',
  'ux-investigation.js',
  'ux-investigation.css',
  'ux-community.js',
  'ux-community.css',
  'ux-coordination.js',
  'ux-coordination.css',
  'ux-tools.js',
  'ux-tools.css',
  'ux-feel.js',
  'ux-feel.css',
  'ux-session.js',
  'ux-story.js',
  'ux-story.css',
  'ux-world.js',
  'ux-world.css',
  'ux-identity.js',
  'ux-identity.css',
  'ux-clues.js',
  'ux-clues.css',
  'ux-task-puzzles.js',
  'ux-task-puzzles.css',
  'ux-social.js',
  'ux-social.css',
  'ux-feedback.js',
  'ux-feedback.css',
  'ux-workspace.js',
  'ux-crime-minigame.js',
  'ux-crime-minigame.css',
  'ux-flavor.js',
  'ux-interconnect.js',
  'ui-hubs.js',
  'screens/start-helpers.js',
];

export async function buildClientAssets({ write = true } = {}) {
  const manifest = {};
  const writtenFiles = new Set(['manifest.json']);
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
    const base = rel.slice(0, -ext.length).replaceAll('/', '-');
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
      writtenFiles.add(outFile);
      await writeFile(path.join(distDir, outFile), outCode, 'utf8');
    }
  }

  // Emit combined content-hashed bundles for single-shot immutable console delivery (#18),
  // splitting heavy non-boot auxiliary modules into deferred omerta-aux.{js,css} (~337 KB raw).
  const AUX_JS_FILES = [
    'eth-staking.js', 'ux-tools.js', 'ux-identity.js', 'ux-story.js', 'ux-quests.js',
    'ux-clues.js', 'ux-task-puzzles.js', 'ux-crime-minigame.js', 'ux-community.js',
    'ux-investigation.js', 'ux-coordination.js',
  ];
  const AUX_CSS_FILES = [
    'ux-tools.css', 'ux-identity.css', 'ux-story.css', 'ux-quests.css', 'ux-clues.css',
    'ux-task-puzzles.css', 'ux-crime-minigame.css', 'ux-community.css',
    'ux-investigation.css', 'ux-coordination.css',
  ];
  const bundleSpecs = {
    coreJs: {
      name: 'omerta-core',
      ext: '.js',
      loader: 'js',
      files: [
        'player-experience.js',
        'ux-feedback.js', 'ux-progression.js', 'ux-social.js', 'ux-navigation.js',
        'ux-workspace.js', 'ux-world.js', 'ux-feel.js', 'ux-session.js',
        'ux-flavor.js', 'ux-interconnect.js', 'ui-hubs.js', 'screens/start-helpers.js', 'noir-shell.js', 'retro-console.js',
        'strategy-command.js', 'strategy-atmosphere.js',
      ],
    },
    auxJs: {
      name: 'omerta-aux',
      ext: '.js',
      loader: 'js',
      files: AUX_JS_FILES,
    },
    corePreCss: {
      name: 'omerta-core-pre',
      ext: '.css',
      loader: 'css',
      files: [
        'game-core.css', 'omerta-ui.css', 'world-fieldwork.css',
        'ux-feedback.css', 'ux-progression.css', 'ux-social.css', 'ux-navigation.css',
        'ux-world.css', 'ux-feel.css', 'noir-ui.css',
      ],
    },
    auxCss: {
      name: 'omerta-aux',
      ext: '.css',
      loader: 'css',
      files: AUX_CSS_FILES,
    },
    corePostCss: {
      name: 'omerta-core-post',
      ext: '.css',
      loader: 'css',
      files: ['strategy-command.css', 'strategy-atmosphere.css', 'retro-console.css'],
    },
  };
  const bundles = {};
  for (const [key, spec] of Object.entries(bundleSpecs)) {
    const parts = [];
    for (const rel of spec.files) {
      const src = await readFile(path.join(publicDir, rel), 'utf8');
      parts.push(spec.loader === 'js' ? `/* ${rel} */\n${src};\n` : `/* ${rel} */\n${src}\n`);
    }
    const combined = parts.join('\n');
    const result = await transform(combined, {
      loader: spec.loader,
      minify: true,
      target: spec.loader === 'js' ? 'es2020' : ['chrome90', 'firefox90', 'safari15'],
      sourcefile: `${spec.name}${spec.ext}`,
    });
    const outCode = result.code;
    const hash = crypto.createHash('sha256').update(outCode).digest('hex').slice(0, 12);
    const outFile = `${spec.name}.${hash}${spec.ext}`;
    bundles[key] = {
      file: `dist/${outFile}`,
      url: `/dist/${outFile}`,
      sha256: hash,
      rawBytes: Buffer.byteLength(combined, 'utf8'),
      minBytes: Buffer.byteLength(outCode, 'utf8'),
      files: spec.files,
    };
    if (write) {
      writtenFiles.add(outFile);
      await writeFile(path.join(distDir, outFile), outCode, 'utf8');
    }
  }

  // Also extract and minify the canonical <style> block and inline game runtime from public/index.html
  // into content-hashed immutable bundles so returning consoles cache both in HTTP/SW across sessions.
  const indexHtml = (await readFile(path.join(publicDir, 'index.html'), 'utf8')).replaceAll('\r\n', '\n');
  const sourceRevision = crypto.createHash('sha256').update(indexHtml).digest('hex').slice(0, 16);
  const headEnd = indexHtml.indexOf('</head>');
  const styleMatch = (headEnd >= 0 ? indexHtml.slice(0, headEnd) : '').match(/<style>\n([\s\S]*?)\n<\/style>/);
  if (styleMatch) {
    const rawCss = styleMatch[1];
    const cssRes = await transform(rawCss, {
      loader: 'css',
      minify: true,
      target: ['chrome90', 'firefox90', 'safari15'],
      sourcefile: 'game-styles.css',
    });
    const outCss = cssRes.code;
    const cssHash = crypto.createHash('sha256').update(outCss).digest('hex').slice(0, 12);
    const outCssFile = `game-styles.${cssHash}.css`;
    bundles.gameStyles = {
      file: `dist/${outCssFile}`,
      url: `/dist/${outCssFile}`,
      sha256: cssHash,
      sourceRevision,
      rawBytes: Buffer.byteLength(rawCss, 'utf8'),
      minBytes: Buffer.byteLength(outCss, 'utf8'),
    };
    if (write) {
      writtenFiles.add(outCssFile);
      await writeFile(path.join(distDir, outCssFile), outCss, 'utf8');
    }
  }

  const runtimeMatch = indexHtml.match(/<script>\n(\(\(\) => \{[\s\S]*?)\n<\/script>\s*<\/body>/);
  if (runtimeMatch) {
    const rawRuntime = runtimeMatch[1];
    const jsRes = await transform(rawRuntime, {
      loader: 'js',
      minify: true,
      target: 'es2020',
      sourcefile: 'game-runtime.js',
    });
    const outJs = jsRes.code;
    const jsHash = crypto.createHash('sha256').update(outJs).digest('hex').slice(0, 12);
    const outJsFile = `game-runtime.${jsHash}.js`;
    bundles.gameRuntime = {
      file: `dist/${outJsFile}`,
      url: `/dist/${outJsFile}`,
      sha256: jsHash,
      sourceRevision,
      rawBytes: Buffer.byteLength(rawRuntime, 'utf8'),
      minBytes: Buffer.byteLength(outJs, 'utf8'),
    };
    if (write) {
      writtenFiles.add(outJsFile);
      await writeFile(path.join(distDir, outJsFile), outJs, 'utf8');
    }
  }

  if (write) {
    await writeFile(
      path.join(distDir, 'manifest.json'),
      JSON.stringify({ generatedAt: new Date().toISOString(), assets: manifest, bundles }, null, 2) + '\n',
      'utf8',
    );
    const existing = await readdir(distDir);
    for (const entry of existing) {
      if (!writtenFiles.has(entry) && (entry.endsWith('.js') || entry.endsWith('.css'))) {
        await unlink(path.join(distDir, entry));
      }
    }
  }

  const savedBytes = rawBytes - minBytes;
  const savedPct = rawBytes > 0 ? Math.round((savedBytes / rawBytes) * 1000) / 10 : 0;
  return { count: CLIENT_ASSETS.length, rawBytes, minBytes, savedBytes, savedPct, manifest, bundles };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const unknownArgs = process.argv.slice(2).filter(arg => arg !== '--check');
  if (unknownArgs.length) {
    console.error(`Unknown argument(s): ${unknownArgs.join(', ')}. Supported flags: --check`);
    process.exit(1);
  }
  const summary = await buildClientAssets({ write: !checkOnly });
  const mode = checkOnly ? 'Checked' : 'Built';
  console.log(
    `${mode} ${summary.count} client assets: ${summary.rawBytes} -> ${summary.minBytes} bytes (-${summary.savedPct}%, saved ${summary.savedBytes} bytes).`,
  );
}
