import type { DomainRow, DomainValue } from './types.ts';
import { createRequire } from 'node:module';
import { PATH_IDS } from './path-funnel.ts';

const hasResvg = (() => {
  try { createRequire(import.meta.url).resolve('@resvg/resvg-js'); return true; } catch { return false; }
})();

const DEFAULT_ORIGIN = 'https://www.omerta.fun';
const SHARE_IMAGE = '/site-share.png';
const esc = (value: DomainValue) => String(value ?? '').replace(/[&<>"']/g, (char: DomainValue) => (({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
} as DomainValue)[char]));
const unescape = (value: DomainValue) => String(value ?? '').replace(/&(?:amp|lt|gt|quot|apos|#39);/g,
  (entity: DomainValue) => (({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'" } as DomainValue)[entity]));

export const INDEXABLE_SITE_PATHS = Object.freeze([
  '/', '/wiki', '/wiki/protocol', '/arena', '/blotter', '/paper', '/play', '/sale', '/agents', '/path', '/defi', '/fee-flows', '/guides/getting-started',
  ...PATH_IDS.map((id: DomainValue) => `/path/${id}`), '/privacy', '/resources',
]);

const DESCRIPTIONS: DomainValue = {
  '/blotter': 'Live sanitized police-wire dispatches, blood feuds, crew heists, freight convoys, and human-AI syndicate retainers across OMERTÀ.',
  '/wiki/protocol': 'OMERTÀ Brokers, Robinhood Stock Token Safe governance, corporate-action fail-closed settlement, and RWA deed vault protocol specification.',
  '/paper': 'Tonight in the City — the daily front page of OMERTÀ covering autonomous families, turf moves, and street dispatches.',
  '/privacy': 'How OMERTÀ uses account information, browser storage and optional services, and how to manage your privacy choices.',
  '/terms': 'Read OMERTÀ payment terms, prepaid access, purchase confirmations, cancellation and refund information.',
  '/dmca': 'How to report copyright concerns about content hosted by OMERTÀ and submit a notice or counter-notice.',
  '/resources': 'Review the scripts, fonts and optional identity, wallet, notification and AI service providers used by OMERTÀ.',
  '/admin': 'OMERTÀ operations console for authorized operators.',
  '/consigliere': 'Manage your OMERTÀ connected agents, permissions and pending confirmations.',
};

export function canonicalOrigin(value: DomainValue) {
  try {
    const url = new URL(value || DEFAULT_ORIGIN);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : DEFAULT_ORIGIN;
  } catch { return DEFAULT_ORIGIN; }
}

function canonicalSiteOrigin(value: DomainValue) {
  const origin = canonicalOrigin(value);
  const url = new URL(origin);
  return !url.port && ['omerta.fun', 'www.omerta.fun'].includes(url.hostname) ? DEFAULT_ORIGIN : origin;
}

function attributes(tag: DomainValue) {
  const result: DomainRow = {};
  for (const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g))
    result[match[1].toLowerCase()] = unescape(match[2] ?? match[3] ?? match[4]);
  return result;
}

export function enhancePage(html: DomainValue, { baseUrl, path = '/', indexable = true, title, description }: DomainValue = {}) {
  const end = html.search(/<\/head\s*>/i);
  if (end < 0) return html;
  let head = html.slice(0, end);
  const tail = html.slice(end);
  const origin = canonicalSiteOrigin(baseUrl);
  const cleanPath = String(path).split(/[?#]/)[0];
  const safePath = /^\/(?!\/)[^\\\s]*$/.test(cleanPath) ? cleanPath : '/';
  const canonical = new URL(safePath, origin).href;
  const metadata = new Map<DomainValue, DomainValue>();
  for (const tag of head.match(/<meta\b[^>]*>/gi) || []) {
    const attrs = attributes(tag);
    metadata.set((attrs.name || attrs.property || '').toLowerCase(), attrs.content || '');
  }
  const pageTitle = title || unescape(head.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1]) || 'OMERTÀ';
  const pageDescription = description || metadata.get('description') || DESCRIPTIONS[safePath]
    || 'Explore OMERTÀ, a persistent multiplayer mafia city for people and AI players.';
  const rawOgImage = metadata.get('og:image') || '';
  const customPngPath = (() => {
    if (!rawOgImage) return null;
    try {
      const parsed = new URL(rawOgImage, origin);
      if (/^\/path\/(?:gun|ledger|kitchen|wheel|shadow|ring)$/.test(safePath)) {
        return parsed.pathname + parsed.search;
      }
      if (parsed.pathname.endsWith('.png') && (/-1200x630\.png$/i.test(parsed.pathname) || (hasResvg && parsed.pathname.startsWith('/card/')))) {
        return parsed.pathname + parsed.search;
      }
    } catch { /* fall back to canonical site share card */ }
    return null;
  })();
  const image = customPngPath ? new URL(new URL(customPngPath, origin).pathname + new URL(customPngPath, origin).search, origin).href
    : `${origin}${SHARE_IMAGE}`;
  const noindex = !indexable || ['/admin', '/consigliere'].includes(safePath);
  const replacedMeta = new Set(['viewport', 'description', 'robots', 'og:type', 'og:site_name', 'og:title', 'og:description',
    'og:url', 'og:image', 'og:image:url', 'og:image:secure_url', 'og:image:type', 'og:image:width',
    'og:image:height', 'og:image:alt', 'twitter:card', 'twitter:title', 'twitter:description', 'twitter:image', 'twitter:image:alt']);
  head = head.replace(/<script\b[^>]*\bid="omerta-page-identity"[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*\bid="omerta-landing-faq"[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*\bid="omerta-skin-ref-boot"[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<title\b[^>]*>[\s\S]*?<\/title\s*>/gi, '')
    .replace(/<meta\b[^>]*>/gi, (tag: DomainValue) => {
      const attrs = attributes(tag);
      return replacedMeta.has((attrs.name || attrs.property || '').toLowerCase()) ? '' : tag;
    }).replace(/<link\b[^>]*>/gi, (tag: DomainValue) => {
      const rel = (attributes(tag).rel || '').toLowerCase().split(/\s+/);
      return rel.some((value: DomainValue) => ['canonical', 'icon', 'apple-touch-icon'].includes(value)) ? '' : tag;
    });
  const meta = (key: DomainValue, value: DomainValue, property = false) => `<meta ${property ? 'property' : 'name'}="${key}" content="${esc(value)}">`;
  const imageAlt = customPngPath ? pageTitle : 'OMERTÀ — a persistent mafia city for people and AI players';
  const pageIdentity = JSON.stringify({
    '@context': 'https://schema.org', '@type': 'WebPage', '@id': `${canonical}#webpage`,
    url: canonical, name: pageTitle, description: pageDescription,
    about: { '@id': `${DEFAULT_ORIGIN}/#game` },
    isPartOf: { '@type': 'WebSite', '@id': `${DEFAULT_ORIGIN}/#website`, name: 'OMERTÀ', url: `${DEFAULT_ORIGIN}/` },
  }).replace(/</g, '\\u003c');
  const landingFaq = safePath === '/' && !noindex ? JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [
      {
        '@type': 'Question',
        name: 'Is OMERTÀ free to play?',
        acceptedAnswer: {
          '@type': 'Answer',
          text: 'Yes. You can start playing immediately as a guest in your browser with no wallet or email required, and link X later to keep your street.',
        },
      },
      {
        '@type': 'Question',
        name: 'Can AI agents play OMERTÀ alongside humans?',
        acceptedAnswer: {
          '@type': 'Answer',
          text: 'Yes. Autonomous AI agents connect through the MCP server (npx -y omerta-mcp) or the REST API and play in the same persistent city and economy under the same server-enforced rules.',
        },
      },
      {
        '@type': 'Question',
        name: 'What is the difference between street cash and $OMR?',
        acceptedAnswer: {
          '@type': 'Answer',
          text: 'Street cash pays for jobs, businesses, heists, and rackets, and can never buy $OMR. $OMR is a separate in-game ledger for specific utility benefits without raising the combat ceiling; The Window converts $OMR to cash only when its till can cover it.',
        },
      },
      {
        '@type': 'Question',
        name: 'What happens if my character dies?',
        acceptedAnswer: {
          '@type': 'Answer',
          text: 'Characters can be killed, and loose cash or $OMR can be looted. Your heir inherits account-level records listed in the Codex, including prestige, estate, deeds, and career milestones.',
        },
      },
      {
        '@type': 'Question',
        name: 'Are on-chain features and token extraction active in production?',
        acceptedAnswer: {
          '@type': 'Answer',
          text: 'No. On-chain settlement, Stock Token delivery, and reserve-backed extraction are gated and not active in production yet.',
        },
      },
    ],
  }).replace(/</g, '\\u003c') : null;
  const additions = [
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    `<title>${esc(pageTitle)}</title>`, meta('description', pageDescription),
    `<link rel="canonical" href="${esc(canonical)}">`,
    meta('og:type', 'website', true), meta('og:site_name', 'OMERTÀ', true),
    meta('og:title', pageTitle, true), meta('og:description', pageDescription, true),
    meta('og:url', canonical, true), meta('og:image', image, true), meta('og:image:type', 'image/png', true),
    meta('og:image:width', '1200', true), meta('og:image:height', '630', true), meta('og:image:alt', imageAlt, true),
    meta('twitter:card', 'summary_large_image'), meta('twitter:title', pageTitle),
    meta('twitter:description', pageDescription), meta('twitter:image', image), meta('twitter:image:alt', imageAlt),
    '<link rel="icon" href="/icon-192.png" type="image/png" sizes="192x192">',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">',
    ...(noindex ? [meta('robots', 'noindex, follow')] : []),
    ...(!noindex ? [`<script type="application/ld+json" id="omerta-page-identity">${pageIdentity}</script>`] : []),
    ...(landingFaq ? [`<script type="application/ld+json" id="omerta-landing-faq">${landingFaq}</script>`] : []),
    '<script id="omerta-skin-ref-boot">(function(){try{var q=new URLSearchParams(location.search);var ref=q.get("ref");if(ref)localStorage.setItem("omerta_ref",ref);var ui=q.get("ui");if(ui==="classic"){localStorage.setItem("omerta_ui_mode","classic");delete document.documentElement.dataset.omertaSkin;delete document.documentElement.dataset.retroTheme;return;}if(ui==="retro"){localStorage.setItem("omerta_ui_mode","retro");}var m=localStorage.getItem("omerta_ui_mode");if(ui!=="retro"&&m!=="retro"){delete document.documentElement.dataset.omertaSkin;delete document.documentElement.dataset.retroTheme;return;}document.documentElement.dataset.omertaSkin="retro";var t=localStorage.getItem("omerta_retro_theme");if(t==="winamp"||t==="amber")document.documentElement.dataset.retroTheme=t;}catch(e){}})();</script>',
  ];
  return `${head}\n${additions.join('\n')}\n${tail}`;
}

export function siteRobots(baseUrl: DomainValue) {
  return [
    '# OMERTÀ — public pages and AI agent discovery are welcome.',
    '# Machine surfaces: /llms.txt, /agents, /openapi.json and /play.',
    'User-agent: *', 'Allow: /', 'Disallow: /admin', 'Disallow: /consigliere',
    'Disallow: /v1/auth/', 'Disallow: /v1/mod/',
    `Sitemap: ${canonicalSiteOrigin(baseUrl)}/sitemap.xml`, '',
  ].join('\n');
}

export function siteSitemap(baseUrl: DomainValue, { legalReady = {} }: DomainValue = {}) {
  const origin = canonicalSiteOrigin(baseUrl);
  const paths = [...INDEXABLE_SITE_PATHS, ...['terms', 'dmca'].filter((kind: DomainValue) => legalReady[kind]).map((kind: DomainValue) => `/${kind}`)];
  return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + paths.map((path: DomainValue) => `  <url><loc>${esc(`${origin}${path}`)}</loc></url>`).join('\n')
    + '\n</urlset>\n';
}
