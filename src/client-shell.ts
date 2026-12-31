import type { DomainValue } from './types.ts';
import { createHash } from 'node:crypto';
import { landingLoader } from '../public/landing-loader.js';

const version = (value: DomainValue) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const tagged = (url: DomainValue, revision: DomainValue) => `${url}${url.includes('?') ? '&' : '?'}client=${revision}`;

export const AUX_SCRIPT_PATHS = new Set([
  '/eth-staking.js', '/ux-tools.js', '/ux-identity.js', '/ux-story.js', '/ux-quests.js',
  '/ux-clues.js', '/ux-task-puzzles.js', '/ux-crime-minigame.js', '/ux-community.js',
  '/ux-investigation.js', '/ux-coordination.js',
]);
export const AUX_STYLE_PATHS = new Set([
  '/ux-tools.css', '/ux-identity.css', '/ux-story.css', '/ux-quests.css', '/ux-clues.css',
  '/ux-task-puzzles.css', '/ux-crime-minigame.css', '/ux-community.css',
  '/ux-investigation.css', '/ux-coordination.css',
]);

const LANDING_CRITICAL_CSS = [
  "@font-face { font-family: 'Oswald'; font-style: normal; font-weight: 600; font-display: swap; src: url(/art/display.woff2) format('woff2'); }",
  ":root { --bg: #0a0a0e; --panel: #121218; --line: #26262f; --line2: #34343f; --sat: env(safe-area-inset-top, 0px); --ink: #dbd7c8; --dim: #9e9a87; --faint: #969386; --neon: #e8b34b; --gold: #e8b34b; --fg: #dbd7c8; --mono: ui-monospace, 'Cascadia Code', Menlo, Consolas, 'Courier New', monospace; --serif: Georgia, 'Palatino Linotype', 'Times New Roman', serif; --display: 'Oswald', 'Arial Narrow', 'Helvetica Neue', 'Segoe UI', sans-serif; font-size: 16px; }",
  '* { box-sizing: border-box; }',
  'html { scroll-behavior: auto; }',
  'body { margin: 0; background: var(--bg); color: var(--ink); font-family: var(--serif); line-height: 1.5; -webkit-font-smoothing: antialiased; -webkit-tap-highlight-color: transparent; }',
  'code, .mono, textarea, input, select, button { font-family: var(--mono); }',
  'a { color: var(--neon); text-decoration-thickness: 1px; text-underline-offset: 2px; }',
  'select, input, textarea { max-width: 100%; }',
  '.hidden, [hidden] { display: none !important; }',
  '.d { color: var(--dim); font-size: 12.5px; }',
  '.sub { color: var(--faint); font-size: 12.5px; }',
  '.center { max-width: 560px; margin: 10vh auto; padding: 20px; text-align: center; }',
  '.act { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 13px; border: 1px solid var(--line2); border-radius: 6px; background: #181a1d; color: var(--ink); font: 600 12.5px/1.3 var(--mono); cursor: pointer; text-decoration: none; }',
  '.act:disabled { opacity: 0.55; cursor: not-allowed; }',
  'html.omerta-returning-boot #screen-auth { display: none !important; }',
  'html.omerta-returning-boot::after { content: "OMERTÀ · Reconnecting to the city…"; position: fixed; inset: 0; z-index: 9999; display: grid; place-items: center; background: #0a0a0e; color: #e8b34b; font: 600 14px/1.4 ui-monospace, monospace; letter-spacing: .12em; text-transform: uppercase; }',
].join('\n');

const RETURNING_BOOT_SCRIPT = '<script id="omerta-returning-boot">(function(){try{var h=new URLSearchParams(location.hash.slice(1));if(localStorage.getItem("omerta_token")||h.has("token")||h.has("claimed")){document.documentElement.classList.add("omerta-returning-boot");}}catch(e){}})();</script>';

export function prepareClientShell(
  source: DomainValue,
  readAsset: DomainValue = () => null,
  { bundle = false }: { bundle?: boolean } = {},
) {
  const html = source.replaceAll('\r\n', '\n');
  const runtime = html.match(/<script>\n(\(\(\) => \{[\s\S]*?)\n<\/script>\s*<\/body>/)?.[1];
  if (!runtime) throw new Error('The canonical game runtime is missing.');
  const headEnd = html.indexOf('</head>');
  const headHtml = headEnd >= 0 ? html.slice(0, headEnd) : '';
  const styleMatch = headHtml.match(/<style>\n([\s\S]*?)\n<\/style>/);
  if (!styleMatch) throw new Error('The canonical game stylesheet is missing.');
  const gameStyles = styleMatch[1];
  const revision = version(html);
  const scripts = [...html.matchAll(/<script src="([^"]+)"[^>]*><\/script>/g)].map((match: DomainValue) => match[1]);
  const allLinks = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"[^>]*>/g)].map((match: DomainValue) => match[1]);
  const landingIndex = allLinks.findIndex((url: DomainValue) => url.split('?')[0] === '/noir-landing.css');
  const styles = allLinks.filter((url: DomainValue) => url.split('?')[0] !== '/noir-landing.css');
  const preLinks = (landingIndex >= 0 ? allLinks.slice(0, landingIndex) : styles).filter((url: DomainValue) => url.split('?')[0] !== '/noir-landing.css');
  const postLinks = landingIndex >= 0 ? allLinks.slice(landingIndex + 1) : [];
  if (!scripts.length || [...scripts, ...styles].some((url: DomainValue) => !/^\/[a-z0-9][a-z0-9_./?=&-]*$/i.test(url) || url.split(/[/?]/).includes('..')))
    throw new Error('Game dependencies must remain explicit local assets.');
  const languageStart = runtime.indexOf('  const I18N = {');
  const languageEnd = runtime.indexOf('  const LANG = ', languageStart);
  if (languageStart < 0 || languageEnd < 0) throw new Error('The canonical language packs are missing.');
  const scenes = runtime.match(/const LINES = (\[[\s\S]*?\]);/)?.[1];
  if (!scenes) throw new Error('The canonical editorial scenes are missing.');
  const navigation = readAsset('/ux-navigation.js')?.toString().replaceAll('\r\n', '\n');
  const publicLanding = navigation?.match(/    (function landing\(\) \{[\s\S]*?\n    \})\n    function interestHint/)?.[1];
  if (navigation && !publicLanding) throw new Error('The canonical public practice initializer is missing.');
  const publicStyles = readAsset('/ux-navigation.css')?.toString().split(/\r?\n/)
    .filter((line: DomainValue) => /\.ux-(?:practice|landing-details)\b|^\.ux-kicker\b/.test(line)).join('\n') || '';
  const dependency = (url: DomainValue) => tagged(url, version(readAsset(url.split('?')[0]) || html));
  const virtualBundles = new Map<string, { content: string; contentType: string }>();

  let configScripts: string[] = scripts.map(dependency);
  let preStyles: string[] = [`/game-styles.css?v=${revision}`, ...preLinks.map(dependency)];
  let postStyles: string[] = postLinks.map(dependency);
  let auxScripts: string[] = [];
  let auxStyles: string[] = [];
  let runtimeUrl = `/game-runtime.js?v=${revision}`;
  let distBundlesReady = false;

  if (bundle) {
    let distManifest: DomainValue = null;
    try {
      const rawManifest = readAsset('/dist/manifest.json');
      if (rawManifest) distManifest = JSON.parse(rawManifest.toString('utf8'));
    } catch { distManifest = null; }

    const buildVirtual = (name: string, ext: string, urls: string[], contentType: string, isJs: boolean) => {
      const parts: string[] = [];
      for (const u of urls) {
        const clean = u.split('?')[0];
        const raw = readAsset(clean);
        if (!raw) return null;
        parts.push(isJs ? `/* ${clean} */\n${raw.toString('utf8')};\n` : `/* ${clean} */\n${raw.toString('utf8')}\n`);
      }
      if (!parts.length) return null;
      const content = parts.join('\n');
      const hash = version(content).slice(0, 12);
      const file = `${name}.${hash}${ext}`;
      virtualBundles.set(file, { content, contentType });
      return `/dist/${file}`;
    };

    const isAuxScript = (url: string) => AUX_SCRIPT_PATHS.has(url.split('?')[0]);
    const isAuxStyle = (url: string) => AUX_STYLE_PATHS.has(url.split('?')[0]);
    const coreScripts = scripts.filter((u: string) => !isAuxScript(u));
    const deferredScripts = scripts.filter((u: string) => isAuxScript(u));
    const corePreLinks = preLinks.filter((u: string) => !isAuxStyle(u));
    const deferredStyles = preLinks.filter((u: string) => isAuxStyle(u));

    const hasDistCoreJs = Boolean(distManifest?.bundles?.coreJs?.url && readAsset(distManifest.bundles.coreJs.url));
    const distCoreJs = hasDistCoreJs
      ? String(distManifest.bundles.coreJs.url)
      : buildVirtual('omerta-core', '.js', coreScripts, 'application/javascript; charset=utf-8', true);
    if (distCoreJs) configScripts = [distCoreJs];

    const hasDistAuxJs = Boolean(distManifest?.bundles?.auxJs?.url && readAsset(distManifest.bundles.auxJs.url));
    const distAuxJs = hasDistAuxJs
      ? String(distManifest.bundles.auxJs.url)
      : buildVirtual('omerta-aux', '.js', deferredScripts, 'application/javascript; charset=utf-8', true);
    if (distAuxJs) auxScripts = [distAuxJs];
    else if (deferredScripts.length) auxScripts = deferredScripts.map(dependency);

    const hasDistGameStyles = Boolean(
      distManifest?.bundles?.gameStyles?.url
      && distManifest.bundles.gameStyles.sourceRevision === revision
      && readAsset(distManifest.bundles.gameStyles.url),
    );
    const distGameStyles = hasDistGameStyles
      ? String(distManifest.bundles.gameStyles.url)
      : `/game-styles.css?v=${revision}`;

    const hasDistPreCss = Boolean(distManifest?.bundles?.corePreCss?.url && readAsset(distManifest.bundles.corePreCss.url));
    const distPreCss = hasDistPreCss
      ? String(distManifest.bundles.corePreCss.url)
      : buildVirtual('omerta-core-pre', '.css', corePreLinks, 'text/css; charset=utf-8', false);
    if (distPreCss) preStyles = [distGameStyles, distPreCss];
    else preStyles = [distGameStyles, ...corePreLinks.map(dependency)];

    const hasDistAuxCss = Boolean(distManifest?.bundles?.auxCss?.url && readAsset(distManifest.bundles.auxCss.url));
    const distAuxCss = hasDistAuxCss
      ? String(distManifest.bundles.auxCss.url)
      : buildVirtual('omerta-aux', '.css', deferredStyles, 'text/css; charset=utf-8', false);
    if (distAuxCss) auxStyles = [distAuxCss];
    else if (deferredStyles.length) auxStyles = deferredStyles.map(dependency);

    const hasDistPostCss = Boolean(distManifest?.bundles?.corePostCss?.url && readAsset(distManifest.bundles.corePostCss.url));
    const distPostCss = hasDistPostCss
      ? String(distManifest.bundles.corePostCss.url)
      : buildVirtual('omerta-core-post', '.css', postLinks, 'text/css; charset=utf-8', false);
    if (distPostCss) postStyles = [distPostCss];

    const hasDistGameRuntime = Boolean(
      distManifest?.bundles?.gameRuntime?.url
      && distManifest.bundles.gameRuntime.sourceRevision === revision
      && readAsset(distManifest.bundles.gameRuntime.url),
    );
    if (hasDistGameRuntime) runtimeUrl = String(distManifest.bundles.gameRuntime.url);

    distBundlesReady = hasDistCoreJs && hasDistAuxJs && hasDistGameStyles && hasDistGameRuntime && hasDistPreCss && hasDistAuxCss && hasDistPostCss;
  }

  const config = {
    runtime: runtimeUrl,
    scripts: configScripts,
    styles: [...preStyles, ...postStyles],
    preStyleCount: preStyles.length,
    auxScripts,
    auxStyles,
  };
  const loader = `(${landingLoader.toString().replaceAll('\r\n', '\n')})();`
    .replace('/* OMERTA_LANDING_CONFIG */', () => `const CONFIG = ${JSON.stringify(config)};`)
    .replace('/* OMERTA_LANDING_LANGUAGES */', () => runtime.slice(languageStart, languageEnd))
    .replace('/* OMERTA_LANDING_SCENES */', () => `const scenes = ${scenes};`)
    .replace('/* OMERTA_PUBLIC_LANDING */', () => publicLanding || 'function landing() {}');
  let landing = html.replace(styleMatch[0], () => `<style id="omerta-landing-base">\n${LANDING_CRITICAL_CSS}\n</style>\n${RETURNING_BOOT_SCRIPT}`)
    .replace(/<style id="district-refresh-style">[\s\S]*?<\/style>\n?/g, '')
    .replace(`<script>\n${runtime}\n</script>`, '')
    .replace(/<script src="[^"]+"[^>]*><\/script>/g, '')
    .replace(/<link rel="stylesheet" href="([^"]+)"[^>]*>/g, (tag: DomainValue, url: DomainValue) => styles.includes(url) ? '' : tag)
    .replace('id="screen-auth" class="landing hidden"', 'id="screen-auth" class="landing"');
  if (publicStyles) landing = landing.replace('</head>', () => `<style id="omerta-public-navigation">${publicStyles}</style>\n</head>`);
  landing = landing.replace(/(<p id="guest-status"[^>]*><\/p>)/,
    '$1<p id="client-load-failure" class="ctahint" role="alert" hidden>The city could not load. Check your connection, then <button id="client-load-reload" class="act" type="button">reload the page</button>.</p>');
  const transport = '<script>(()=>{const failure=document.getElementById("client-load-failure");const reloadBtn=document.getElementById("client-load-reload");if(reloadBtn)reloadBtn.addEventListener("click",()=>{location.reload()});const timer=setTimeout(()=>{document.documentElement.classList.remove("omerta-returning-boot");if(failure)failure.hidden=false},15000);const api={failed(){clearTimeout(timer);document.documentElement.classList.remove("omerta-returning-boot");if(failure)failure.hidden=false},loaded(){clearTimeout(timer);if(failure)failure.hidden=window.OmertaLandingReady===true}};window.OmertaLandingTransport=api;const loader=document.getElementById("omerta-landing-loader");if(window.OmertaLandingReady===true)api.loaded();else if(loader){loader.addEventListener("load",api.loaded,{once:true});loader.addEventListener("error",api.failed,{once:true})}})();</script>';
  landing = landing.replace('</body>', '<noscript><p class="center">JavaScript is needed to enter the city. You can still read the <a href="/wiki">Codex</a> or the <a href="/play">agent setup guide</a>.</p></noscript>'
    + `<script src="/landing-loader.js?v=${version(loader)}" defer id="omerta-landing-loader"></script>` + transport + '\n</body>');
  return Object.freeze({ html: landing, runtime, gameStyles, loader, revision, loaderRevision: version(loader), scripts: Object.freeze(scripts), styles: Object.freeze(styles), virtualBundles, distBundlesReady });
}
