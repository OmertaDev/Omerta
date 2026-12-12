// Regenerate src/rules.generated.ts from the current rule tables:
//   node tools/extract-rules.js
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TABLES = ['CRIMES', 'MISSIONS', 'RACKETS', 'CITY_EVENTS', 'CARS', 'TRIMS', 'GUNS', 'VESTS',
  'CONSUMABLES', 'GOODS', 'ASSETS', 'MARKET', 'DAILY_POOL', 'FAMILY_TASKS', 'DRUGS', 'KITCHENS',
  'TRADE_RANKS', 'PATHS', 'RANKS', 'DISTRICTS', 'ONBOARD_TASKS', 'RECRUIT_MILESTONES', 'CALLBACKS', 'SECRET_COMBOS'];

const header = `import type { DomainValue } from './types.ts';
// AUTO-GENERATED — do not hand-edit. Regenerate with:
//   node tools/extract-rules.js
`;

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const sourcePath = process.argv[2] || fileURLToPath(new URL('../data/rules.js', import.meta.url));
  const source = fs.readFileSync(sourcePath, 'utf8').replaceAll('\r\n', '\n');
  const grab = (n) => {
    const m = source.match(new RegExp('^export const ' + n + ' = (\\[[\\s\\S]*?\\n\\]);?$', 'm'));
    if (!m) throw new Error(`table not found in rule source: ${n}`);
    return m[1].replace(/check:\s*\(pl\)\s*=>/g, 'check: (pl: DomainValue) =>');
  };
  const out = header + TABLES.map((t) => `export const ${t} = ${grab(t)}\n`).join('\n');
  fs.writeFileSync(new URL('../src/rules.generated.ts', import.meta.url), out);
  console.log(`src/rules.generated.ts regenerated from ${sourcePath} — ${TABLES.length} tables, `
    + `${out.split('\n').length} lines. rules.tail.ts was not touched.`);
}
