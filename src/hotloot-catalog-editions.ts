import type { DomainValue } from './types.ts';

interface EditionSpec {
  slug: string;
  label: string;
  lvlDelta: number;
  statDelta: number;
  loudDelta?: number;
  heatMultFactor?: number;
  jailMultFactor?: number;
  repMultFactor?: number;
  crateMultFactor?: number;
}

// Authentic real-world provenance, finish & auction editions by category (3 editions per base item -> ~5,200+ unique items).
const CATEGORY_EDITIONS: Record<string, readonly EditionSpec[]> = {
  watch: [
    { slug: 'boxpapers', label: 'Full Box & Papers', lvlDelta: 2, statDelta: 1, repMultFactor: 1.03 },
    { slug: 'tropical',  label: 'Tropical Patina Dial', lvlDelta: 5, statDelta: 1, heatMultFactor: 0.96 },
    { slug: 'tiffany',   label: 'Tiffany-Stamped Dial', lvlDelta: 8, statDelta: 2, loudDelta: 0.01, repMultFactor: 1.04 },
  ],
  vehicle: [
    { slug: 'matching',  label: 'Matching-Numbers', lvlDelta: 2, statDelta: 1, jailMultFactor: 0.96 },
    { slug: 'black',     label: 'Factory Triple-Black', lvlDelta: 5, statDelta: 1, heatMultFactor: 0.95 },
    { slug: 'concours',  label: 'Concours Lightweight', lvlDelta: 8, statDelta: 2, loudDelta: 0.01, jailMultFactor: 0.95 },
  ],
  weapon: [
    { slug: 'nickel',    label: 'Factory Nickel Finish', lvlDelta: 2, statDelta: 1, loudDelta: 0.01 },
    { slug: 'engraved',  label: 'Master-Engraved', lvlDelta: 5, statDelta: 1, repMultFactor: 1.04 },
    { slug: 'match',     label: 'Match-Grade Custom', lvlDelta: 8, statDelta: 2, loudDelta: 0.02 },
  ],
  tailoring: [
    { slug: 'midnight',  label: 'Midnight Archive', lvlDelta: 2, statDelta: 1, heatMultFactor: 0.96 },
    { slug: 'cashmere',  label: 'Cashmere-Lined', lvlDelta: 5, statDelta: 1, repMultFactor: 1.04 },
    { slug: 'bespoke',   label: 'Private Bespoke', lvlDelta: 8, statDelta: 2, heatMultFactor: 0.95, repMultFactor: 1.04 },
  ],
  spirit: [
    { slug: 'singlecask', label: 'Single Cask Release', lvlDelta: 2, statDelta: 1, loudDelta: 0.01 },
    { slug: 'cellar',     label: 'Private Cellar Reserve', lvlDelta: 5, statDelta: 1, repMultFactor: 1.04 },
    { slug: 'magnum',     label: 'Numbered Magnum', lvlDelta: 8, statDelta: 2, repMultFactor: 1.05 },
  ],
  cigar: [
    { slug: 'aged10',    label: 'Aged 10-Year Cabinet', lvlDelta: 2, statDelta: 1, heatMultFactor: 0.95 },
    { slug: 'reserva',   label: 'Reserva Privada', lvlDelta: 5, statDelta: 1, repMultFactor: 1.04 },
    { slug: 'granres',   label: 'Gran Reserva Box', lvlDelta: 8, statDelta: 2, repMultFactor: 1.05 },
  ],
  tech: [
    { slug: 'blackpaint', label: 'Black-Paint Brassing', lvlDelta: 2, statDelta: 1, heatMultFactor: 0.96 },
    { slug: 'reporter',   label: 'Press-Pool Spec', lvlDelta: 5, statDelta: 1, crateMultFactor: 1.04 },
    { slug: 'prototype',  label: 'Factory Prototype', lvlDelta: 8, statDelta: 2, crateMultFactor: 1.05, heatMultFactor: 0.95 },
  ],
  document: [
    { slug: 'countersigned', label: 'Countersigned Original', lvlDelta: 2, statDelta: 1, repMultFactor: 1.03 },
    { slug: 'vaultsealed',   label: 'Vault-Sealed Copy', lvlDelta: 5, statDelta: 1, heatMultFactor: 0.95 },
    { slug: 'embossed',      label: 'Gold-Embossed Charter', lvlDelta: 8, statDelta: 2, crateMultFactor: 1.04 },
  ],
  tool: [
    { slug: 'forged',     label: 'Hand-Forged Spec', lvlDelta: 2, statDelta: 1, crateMultFactor: 1.04 },
    { slug: 'hardened',   label: 'Case-Hardened', lvlDelta: 5, statDelta: 1, loudDelta: 0.01 },
    { slug: 'masterwork', label: 'Master Safecracker Spec', lvlDelta: 8, statDelta: 2, crateMultFactor: 1.05 },
  ],
  heirloom: [
    { slug: 'estate',     label: 'Estate Vault Lot', lvlDelta: 2, statDelta: 1, repMultFactor: 1.04 },
    { slug: 'provenance', label: 'Sotheby Provenance', lvlDelta: 5, statDelta: 1, crateMultFactor: 1.04 },
    { slug: 'museum',     label: 'Museum-Grade Mint', lvlDelta: 8, statDelta: 2, repMultFactor: 1.05, heatMultFactor: 0.95 },
  ],
};

const TIER_STAT_CAPS: Record<string, number> = {
  common: 7,
  uncommon: 11,
  rare: 17,
  epic: 26,
  immortal: 32,
};

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

export function buildRealWorldEditions(baseItems: readonly DomainValue[]): readonly DomainValue[] {
  const seenIds = new Set<string>(baseItems.map((x) => String(x.id)));
  const seenNames = new Set<string>(baseItems.map((x) => String(x.name)));
  const out: DomainValue[] = [];

  for (const base of baseItems) {
    const cat = String(base.category || 'heirloom');
    const editions = CATEGORY_EDITIONS[cat] || CATEGORY_EDITIONS.heirloom;
    const cap = TIER_STAT_CAPS[String(base.tier)] || 26;

    for (const ed of editions) {
      const id = `${base.id}__${ed.slug}`;
      const name = `${base.name} — ${ed.label}`;
      if (seenIds.has(id) || seenNames.has(name)) continue;
      seenIds.add(id);
      seenNames.add(name);

      const minLvl = Math.min(100, Math.max(1, Number(base.minLvl || 1) + ed.lvlDelta));
      const nextFx: Record<string, number> = { ...(base.fx || {}) };
      for (const s of ['muscle', 'cunning', 'speed']) {
        if (nextFx[s]) nextFx[s] = Math.min(cap, Number(nextFx[s]) + ed.statDelta);
      }
      if (ed.loudDelta && (nextFx.loudSuccessBonus || base.kind === 'gear')) {
        nextFx.loudSuccessBonus = Math.min(0.16, round2((Number(nextFx.loudSuccessBonus) || 0) + ed.loudDelta));
      }
      if (ed.heatMultFactor && nextFx.heatMult) {
        nextFx.heatMult = Math.max(0.55, round2(Number(nextFx.heatMult) * ed.heatMultFactor));
      }
      if (ed.jailMultFactor && nextFx.jailMult) {
        nextFx.jailMult = Math.max(0.55, round2(Number(nextFx.jailMult) * ed.jailMultFactor));
      }
      if (ed.repMultFactor && nextFx.repMult) {
        nextFx.repMult = Math.min(1.28, round2(Number(nextFx.repMult) * ed.repMultFactor));
      }
      if (ed.crateMultFactor && nextFx.crateMult) {
        nextFx.crateMult = Math.min(1.32, round2(Number(nextFx.crateMult) * ed.crateMultFactor));
      }

      const cloned: Record<string, DomainValue> = {
        ...base,
        id,
        name,
        minLvl,
        edition: ed.label,
        fx: Object.freeze(nextFx),
        desc: `${ed.label} edition · ${base.desc}`,
      };
      out.push(Object.freeze(cloned));
    }
  }

  return Object.freeze(out);
}
