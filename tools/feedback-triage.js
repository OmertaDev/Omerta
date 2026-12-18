#!/usr/bin/env node
// ── COMMUNITY FEEDBACK-TO-ROADMAP TRIAGE (Studio Polish Stage 5 / Prompt 6) ────────────────────
// Pulls in-game player feedback from GET /v1/mod/feedback and/or local Discord/X/playtest note
// files, clusters recurring pain points by screen & theme, separates mobile vs desktop reports,
// and emits a Prompt-6-ready markdown triage packet for weekly 5-fix polish waves.
//
// Usage:
//   node tools/feedback-triage.js --url https://www.omerta.fun --mod-key "$MOD_KEY" --days 14
//   node tools/feedback-triage.js --dir ./feedback/wave-01 --out ./feedback/wave-01-triage.md
//   node tools/feedback-triage.js --self-test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'when', 'what', 'your', 'just',
  'into', 'about', 'after', 'before', 'there', 'their', 'they', 'them', 'then', 'than', 'only',
  'still', 'very', 'more', 'some', 'cant', 'cannot', 'doesnt', 'dont', 'didnt', 'wont', 'should',
  'could', 'would', 'really', 'feels', 'feel', 'like', 'game', 'omerta', 'screen', 'page', 'button',
]);

function argValue(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

function parseViewportWidth(vp) {
  if (!vp || typeof vp !== 'string') return null;
  const w = Number(vp.split('x')[0]);
  return Number.isFinite(w) && w > 0 ? w : null;
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w));
}

export function loadLocalNotes(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const entries = fs.readdirSync(dirPath).sort();
  const out = [];
  for (const name of entries) {
    const full = path.join(dirPath, name);
    if (!fs.statSync(full).isFile()) continue;
    const ext = path.extname(name).toLowerCase();
    const raw = fs.readFileSync(full, 'utf8');
    if (ext === '.json') {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : [];
      for (const item of list) {
        if (!item?.message) continue;
        out.push({
          source: name,
          category: String(item.category || 'friction'),
          screen: item.screen ? String(item.screen) : 'unknown',
          skin: item.skin ? String(item.skin) : 'unknown',
          viewport: item.viewport ? String(item.viewport) : null,
          lastError: item.lastError ? String(item.lastError) : null,
          message: String(item.message).trim(),
          createdAt: item.createdAt ? String(item.createdAt) : '',
        });
      }
    } else if (ext === '.md' || ext === '.txt') {
      for (const line of raw.split(/\r?\n/)) {
        const cleaned = line.replace(/^\s*[-*•\d.)]+\s*/, '').trim();
        if (cleaned.length < 8 || cleaned.startsWith('#')) continue;
        out.push({
          source: name,
          category: /crash|broken|bug|error|stuck/i.test(cleaned) ? 'bug'
            : /sound|audio|crackle|phone|mobile|tap|font|layout|overlap/i.test(cleaned) ? 'audio_visual'
            : 'friction',
          screen: 'external-note',
          skin: 'unknown',
          viewport: /phone|mobile|ios|safari|iphone|android/i.test(cleaned) ? '375x667' : null,
          lastError: null,
          message: cleaned,
          createdAt: '',
        });
      }
    }
  }
  return out;
}

export function clusterFeedback(items) {
  const byCluster = new Map();
  const keywordCounts = new Map();
  let mobileCount = 0;
  let positivePulseCount = 0;

  for (const item of items) {
    const width = parseViewportWidth(item.viewport);
    const isMobile = width != null && width <= 500;
    if (isMobile) mobileCount++;

    if (/^\[pulse:crisp\]/i.test(String(item.message || '').trim())) {
      positivePulseCount++;
      continue;
    }

    const screen = String(item.screen || 'unknown');
    const category = String(item.category || 'friction');
    const key = `${screen}::${category}`;
    if (!byCluster.has(key)) {
      byCluster.set(key, { screen, category, count: 0, mobileCount: 0, errors: new Set(), samples: [] });
    }
    const bucket = byCluster.get(key);
    bucket.count++;
    if (isMobile) bucket.mobileCount++;
    if (item.lastError) bucket.errors.add(item.lastError);
    if (bucket.samples.length < 5) bucket.samples.push(item.message);

    for (const tok of new Set(tokenize(item.message))) {
      keywordCounts.set(tok, (keywordCounts.get(tok) || 0) + 1);
    }
  }

  const clusters = [...byCluster.values()]
    .map((c) => ({ ...c, errors: [...c.errors] }))
    .sort((a, b) => b.count - a.count || b.mobileCount - a.mobileCount || a.screen.localeCompare(b.screen));

  const recurringKeywords = [...keywordCounts.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 15);

  return { total: items.length, mobileCount, positivePulseCount, clusters, recurringKeywords };
}

export function renderTriageMarkdown(report, { sourceLabel = 'player feedback' } = {}) {
  const lines = [
    '# OMERTÀ — Feedback-to-Roadmap Triage Packet',
    '',
    `- **Source:** ${sourceLabel}`,
    `- **Total notes:** ${report.total}`,
    `- **Mobile-width reports (≤500px):** ${report.mobileCount}`,
    `- **Positive first-session pulse checks:** ${report.positivePulseCount || 0}`,
    `- **Distinct screen/category clusters:** ${report.clusters.length}`,
    '',
    '## Ranked Pain-Point Clusters',
    '',
  ];
  if (!report.clusters.length) {
    lines.push('_No player notes in this window._', '');
  } else {
    for (const [i, c] of report.clusters.slice(0, 12).entries()) {
      lines.push(`### ${i + 1}. \`${c.screen}\` · ${c.category} (${c.count} notes, ${c.mobileCount} mobile)`);
      if (c.errors.length) lines.push(`- **Observed API errors:** ${c.errors.map((e) => `\`${e}\``).join(', ')}`);
      for (const s of c.samples) lines.push(`- "${s}"`);
      lines.push('');
    }
  }
  if (report.recurringKeywords.length) {
    lines.push('## Recurring Signal Keywords', '');
    lines.push(report.recurringKeywords.map(([k, n]) => `\`${k}\` (${n})`).join(' · '), '');
  }
  lines.push(
    '## Prompt 6 — Agent Polish-Wave Brief',
    '',
    '```text',
    'Read all clustered player notes above from our latest Omertà drop.',
    'Group repeated bugs and friction by what players actually saw. Split the 90% pure gold from stray ~10% noise that fights Omertà’s noir, server-authoritative, permadeath vision.',
    'Rank the top 5 fixes that help the widest group of players (especially minute-1 clarity, mobile ergonomics, audio/motion feel, and zero broken states).',
    'For each fix, give: (1) what players felt, (2) the smallest clean change, (3) how we verify it on phone (375x667) and desktop (1440x900), and (4) one regression check proving nothing else broke.',
    '```',
    '',
  );
  return lines.join('\n');
}

async function fetchRemoteFeedback(baseUrl, modKey, days, status) {
  const url = new URL('/v1/mod/feedback', baseUrl);
  url.searchParams.set('days', String(days));
  url.searchParams.set('limit', '500');
  if (status) url.searchParams.set('status', status);
  const res = await fetch(url, { headers: { 'x-mod-key': modKey } });
  if (!res.ok) throw new Error(`GET ${url} failed with ${res.status}`);
  const body = await res.json();
  return Array.isArray(body?.items) ? body.items : [];
}

if (process.argv.includes('--self-test')) {
  const sample = [
    { screen: 'streets', category: 'audio_visual', viewport: '375x667', message: 'Audio crackled on iPhone during crime click and ambient music was too loud.' },
    { screen: 'streets', category: 'audio_visual', viewport: '390x844', message: 'Ambient music blasts on mobile Safari when switching tabs.' },
    { screen: 'start', category: 'friction', viewport: '375x667', message: 'Daily Caper panel was collapsed at the bottom and hard to spot.' },
    { screen: 'city', category: 'bug', viewport: '1440x900', lastError: '400 cold @ /v1/world/raid', message: 'War Chiefs leaderboard popped up an ugly browser alert box.' },
  ];
  const report = clusterFeedback(sample);
  assert.equal(report.total, 4);
  assert.equal(report.mobileCount, 3);
  assert.equal(report.clusters[0].screen, 'streets');
  assert.equal(report.clusters[0].count, 2);
  const md = renderTriageMarkdown(report, { sourceLabel: 'self-test' });
  assert.ok(md.includes('Prompt 6 — Agent Polish-Wave Brief'));
  assert.ok(md.includes('`streets` · audio_visual (2 notes, 2 mobile)'));
  console.log('feedback-triage self-test: PASS');
  process.exit(0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const baseUrl = argValue('--url');
  const modKey = argValue('--mod-key', process.env.MOD_KEY || '');
  const dir = argValue('--dir');
  const out = argValue('--out');
  const days = Number(argValue('--days', '14')) || 14;
  const status = argValue('--status', 'new');

  if (!baseUrl && !dir) {
    console.error('Usage: node tools/feedback-triage.js [--url <origin> --mod-key <key>] [--dir <notes-dir>] [--out <file.md>] [--self-test]');
    process.exit(1);
  }

  const items = [];
  const sources = [];
  if (baseUrl) {
    if (!modKey) { console.error('--mod-key or MOD_KEY env is required with --url'); process.exit(1); }
    items.push(...await fetchRemoteFeedback(baseUrl, modKey, days, status));
    sources.push(`${baseUrl} (${days}d, status=${status})`);
  }
  if (dir) {
    items.push(...loadLocalNotes(dir));
    sources.push(`dir:${dir}`);
  }

  const report = clusterFeedback(items);
  const md = renderTriageMarkdown(report, { sourceLabel: sources.join(' + ') });
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, md, 'utf8');
    console.log(`Wrote triage packet (${report.total} notes) to ${out}`);
  } else {
    process.stdout.write(md);
  }
}
