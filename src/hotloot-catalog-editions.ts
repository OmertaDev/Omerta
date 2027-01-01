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

const TIER_GEAR_DUR: Record<string, string> = {
  common: '6h',
  uncommon: '12h',
  rare: '24h',
  epic: '48h',
};

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

function joinParts(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] || '';
  if (parts.length === 2) return `${parts[0]} & ${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')} & ${parts[parts.length - 1]}`;
}

function formatEditionDesc(base: DomainValue, edLabel: string, minLvl: number, fx: Record<string, number>): string {
  const parts: string[] = [];
  if (fx.cool) parts.push(`-${Math.round(Number(fx.cool))} heat`);
  if (fx.nerve) parts.push(`+${Math.round(Number(fx.nerve))} nerve`);
  if (fx.muscle) parts.push(`+${Math.round(Number(fx.muscle))} Muscle`);
  if (fx.cunning) parts.push(`+${Math.round(Number(fx.cunning))} Cunning`);
  if (fx.speed) parts.push(`+${Math.round(Number(fx.speed))} Speed`);
  if (fx.crimeSuccessBonus) parts.push(`+${Math.round(Number(fx.crimeSuccessBonus) * 100)}% crime odds`);
  if (fx.loudSuccessBonus) parts.push(`+${Math.round(Number(fx.loudSuccessBonus) * 100)}% Go Loud odds`);
  if (fx.heatMult && Number(fx.heatMult) < 1) parts.push(`-${Math.round((1 - Number(fx.heatMult)) * 100)}% heat`);
  if (fx.jailMult && Number(fx.jailMult) < 1) parts.push(`-${Math.round((1 - Number(fx.jailMult)) * 100)}% jail`);
  if (fx.crateMult && Number(fx.crateMult) > 1) parts.push(`+${Math.round((Number(fx.crateMult) - 1) * 100)}% crate odds`);
  if (fx.repMult && Number(fx.repMult) > 1) parts.push(`+${Math.round((Number(fx.repMult) - 1) * 100)}% respect`);

  const fxText = joinParts(parts);
  if (!fxText) return `${edLabel} edition · ${base.desc}`;

  if (base.kind === 'burner') {
    const durMs = Number(base.durationMs || 0);
    if (durMs <= 0) {
      return `${edLabel} edition · Instant burner: ${fxText}.`;
    }
    const mins = Math.max(1, Math.round(durMs / 60000));
    if (base.crew) {
      const prefix = base.tier === 'epic' ? 'Elite Crew' : 'Crew';
      return `${edLabel} edition · ${prefix} burner (${mins}m): ${fxText} for your family/crew.`;
    }
    if (base.jobs) {
      return `${edLabel} edition · Next ${base.jobs} jobs (${mins}m): ${fxText}.`;
    }
    return `${edLabel} edition · ${mins}m burner: ${fxText}.`;
  }

  if (base.tier === 'immortal') {
    return `${edLabel} edition · PERMANENT Immortal Relic (L${minLvl}+): ${fxText}.`;
  }
  const dur = TIER_GEAR_DUR[String(base.tier)] || '6h';
  return `${edLabel} edition · ${fxText} for ${dur}.`;
}

function fxEquals(a: Record<string, number>, b: Record<string, number>): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (Number(a[k]) !== Number(b[k])) return false;
  }
  return true;
}

export function buildRealWorldEditions(baseItems: readonly DomainValue[]): readonly DomainValue[] {
  const seenIds = new Set<string>(baseItems.map((x) => String(x.id)));
  const seenNames = new Set<string>(baseItems.map((x) => String(x.name)));
  const out: DomainValue[] = [];

  for (const base of baseItems) {
    const cat = String(base.category || 'heirloom');
    const editions = CATEGORY_EDITIONS[cat] || CATEGORY_EDITIONS.heirloom;
    const cap = TIER_STAT_CAPS[String(base.tier)] || 26;
    const baseFx: Record<string, number> = { ...(base.fx || {}) };

    for (const ed of editions) {
      const id = `${base.id}__${ed.slug}`;
      const name = `${base.name} — ${ed.label}`;
      if (seenIds.has(id) || seenNames.has(name)) continue;
      seenIds.add(id);
      seenNames.add(name);

      const nextFx: Record<string, number> = { ...baseFx };
      for (const s of ['muscle', 'cunning', 'speed']) {
        if (nextFx[s]) nextFx[s] = Math.min(cap, Number(nextFx[s]) + ed.statDelta);
      }
      if (nextFx.cool) {
        const coolDelta = Math.max(2, Math.round(ed.lvlDelta * 0.75));
        nextFx.cool = Math.min(55, Number(nextFx.cool) + coolDelta);
      }
      if (nextFx.nerve) {
        const nerveDelta = ed.lvlDelta >= 8 ? 2 : 1;
        nextFx.nerve = Math.min(8, Number(nextFx.nerve) + nerveDelta);
      }
      if (nextFx.crimeSuccessBonus) {
        const crimeDelta = ed.lvlDelta >= 8 ? 0.02 : 0.01;
        nextFx.crimeSuccessBonus = Math.min(0.22, round2(Number(nextFx.crimeSuccessBonus) + crimeDelta));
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

      // If no fx key was upgraded yet on a multiplier-only burner (e.g., smoke bomb heatMult),
      // scale its primary multiplier so editions are never strictly worse than their base item.
      if (fxEquals(baseFx, nextFx)) {
        if (nextFx.heatMult) {
          nextFx.heatMult = Math.max(0.55, round2(Number(nextFx.heatMult) * (ed.lvlDelta >= 8 ? 0.94 : 0.96)));
        } else if (nextFx.jailMult) {
          nextFx.jailMult = Math.max(0.55, round2(Number(nextFx.jailMult) * (ed.lvlDelta >= 8 ? 0.94 : 0.96)));
        } else if (nextFx.repMult) {
          nextFx.repMult = Math.min(1.28, round2(Number(nextFx.repMult) * (ed.lvlDelta >= 8 ? 1.04 : 1.02)));
        } else if (nextFx.crateMult) {
          nextFx.crateMult = Math.min(1.32, round2(Number(nextFx.crateMult) * (ed.lvlDelta >= 8 ? 1.04 : 1.02)));
        }
      }

      const upgraded = !fxEquals(baseFx, nextFx);
      const minLvl = upgraded
        ? Math.min(100, Math.max(1, Number(base.minLvl || 1) + ed.lvlDelta))
        : Math.max(1, Number(base.minLvl || 1));

      const cloned: Record<string, DomainValue> = {
        ...base,
        id,
        name,
        minLvl,
        edition: ed.label,
        fx: Object.freeze(nextFx),
        desc: formatEditionDesc(base, ed.label, minLvl, nextFx),
      };
      out.push(Object.freeze(cloned));
    }
  }

  return Object.freeze(out);
}
