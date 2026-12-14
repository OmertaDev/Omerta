#!/usr/bin/env node
// TypeScript strictness debt ratchet (Wave 35 #50).
// Forbids introducing ANY new DomainValue (= any) or DomainRow occurrences in src/.
// Lower these ceilings whenever legacy files are migrated to strict types.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');

// Hard ratchet ceilings — never raise; only lower as files are strictly typed.
export const MAX_DOMAIN_VALUE = 10575;
export const MAX_DOMAIN_ROW = 229;

function walkTs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

export function measureDomainAnyDebt(srcDir = SRC_DIR) {
  let domainValue = 0;
  let domainRow = 0;
  const files = walkTs(srcDir);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const dv = text.match(/\bDomainValue\b/g);
    const dr = text.match(/\bDomainRow\b/g);
    if (dv) domainValue += dv.length;
    if (dr) domainRow += dr.length;
  }
  return { files: files.length, domainValue, domainRow };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { files, domainValue, domainRow } = measureDomainAnyDebt();
  if (domainValue > MAX_DOMAIN_VALUE || domainRow > MAX_DOMAIN_ROW) {
    console.error(
      `❌ Type-strictness ratchet failed across ${files} src/*.ts files: `
      + `DomainValue=${domainValue} (max ${MAX_DOMAIN_VALUE}), DomainRow=${domainRow} (max ${MAX_DOMAIN_ROW}). `
      + 'Use concrete types or unknown instead of adding new DomainValue/DomainRow usages.',
    );
    process.exit(1);
  }
  console.log(
    `✅ Type-strictness ratchet ok (${files} files): DomainValue=${domainValue}/${MAX_DOMAIN_VALUE}, DomainRow=${domainRow}/${MAX_DOMAIN_ROW}`,
  );
}
