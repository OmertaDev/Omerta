import type { DomainValue } from './types.ts';
import { createHash } from 'node:crypto';
import { landingLoader } from '../public/landing-loader.js';

const version = (value: DomainValue) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const tagged = (url: DomainValue, revision: DomainValue) => `${url}${url.includes('?') ? '&' : '?'}client=${revision}`;

const LANDING_CRITICAL_CSS = [
  "@font-face { font-family: 'Oswald'; font-style: normal; font-weight: 600; font-display: swap; src: url(/art/display.woff2) format('woff2'); }",
  ":root { --bg: #0a0a0e; --panel: #121218; --line: #26262f; --line2: #34343f; --sat: env(safe-area-inset-top, 0px); --ink: #dbd7c8; --dim: #85826f; --faint: #858276; --neon: #e8b34b; --gold: #e8b34b; --fg: #dbd7c8; --mono: ui-monospace, 'Cascadia Code', Menlo, Consolas, 'Courier New', monospace; --serif: Georgia, 'Palatino Linotype', 'Times New Roman', serif; --display: 'Oswald', 'Arial Narrow', 'Helvetica Neue', 'Segoe UI', sans-serif; font-size: 16px; }",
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
].join('\n');

export function prepareClientShell(source: DomainValue, readAsset: DomainValue = () => null) {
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
  const preStyles = [`/game-styles.css?v=${revision}`, ...preLinks.map(dependency)];
  const postStyles = postLinks.map(dependency);
  const config = {
    runtime: `/game-runtime.js?v=${revision}`,
    scripts: scripts.map(dependency),
    styles: [...preStyles, ...postStyles],
    preStyleCount: preStyles.length,
  };
  const loader = `(${landingLoader.toString().replaceAll('\r\n', '\n')})();`
    .replace('/* OMERTA_LANDING_CONFIG */', () => `const CONFIG = ${JSON.stringify(config)};`)
    .replace('/* OMERTA_LANDING_LANGUAGES */', () => runtime.slice(languageStart, languageEnd))
    .replace('/* OMERTA_LANDING_SCENES */', () => `const scenes = ${scenes};`)
    .replace('/* OMERTA_PUBLIC_LANDING */', () => publicLanding || 'function landing() {}');
  let landing = html.replace(styleMatch[0], () => `<style id="omerta-landing-base">\n${LANDING_CRITICAL_CSS}\n</style>`)
    .replace(/<style id="district-refresh-style">[\s\S]*?<\/style>\n?/g, '')
    .replace(`<script>\n${runtime}\n</script>`, '')
    .replace(/<script src="[^"]+"[^>]*><\/script>/g, '')
    .replace(/<link rel="stylesheet" href="([^"]+)"[^>]*>/g, (tag: DomainValue, url: DomainValue) => styles.includes(url) ? '' : tag)
    .replace('id="screen-auth" class="landing hidden"', 'id="screen-auth" class="landing"');
  if (publicStyles) landing = landing.replace('</head>', () => `<style id="omerta-public-navigation">${publicStyles}</style>\n</head>`);
  landing = landing.replace(/(<p id="guest-status"[^>]*><\/p>)/,
    '$1<p id="client-load-failure" class="ctahint" role="alert" hidden>The city could not load. Check your connection, then <button class="act" type="button" onclick="location.reload()">reload the page</button>.</p>');
  const transport = '<script>(()=>{const failure=document.getElementById("client-load-failure");const timer=setTimeout(()=>{if(failure)failure.hidden=false},15000);window.OmertaLandingTransport={failed(){clearTimeout(timer);if(failure)failure.hidden=false},loaded(){clearTimeout(timer);if(failure)failure.hidden=window.OmertaLandingReady===true}}})();</script>';
  landing = landing.replace('</body>', '<noscript><p class="center">JavaScript is needed to enter the city. You can still read the <a href="/wiki">Codex</a> or the <a href="/play">agent setup guide</a>.</p></noscript>'
    + transport + `<script src="/landing-loader.js?v=${version(loader)}" defer onload="window.OmertaLandingTransport.loaded()" onerror="window.OmertaLandingTransport.failed()"></script>\n</body>`);
  return Object.freeze({ html: landing, runtime, gameStyles, loader, revision, loaderRevision: version(loader), scripts: Object.freeze(scripts), styles: Object.freeze(styles) });
}
