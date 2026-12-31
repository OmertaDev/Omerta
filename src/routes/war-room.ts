import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike } from '../types.ts';
import * as G from '../game.ts';
import { businessOf } from '../rules.ts';
import { CARTEL_PROXY_FACTIONS, CARTEL_WAR_COST, CARTEL_WAR_TARGET_OPS, WAR_ACTIONS, declareCartelWar, executeWarAction } from '../social/gangs.ts';

interface AuthRequest extends FastifyRequest {
  user: { sub: string };
}

interface ActiveWarGangRow {
  id: string;
  name: string;
  tag: string;
  war_with: string;
  war_until: string | Date;
  war_score_us: number | string;
  war_score_them: number | string;
}

interface WarOpRow {
  war_id: string;
  mode: string | null;
  pts_a: number | string;
  pts_b: number | string;
}

interface VulnerableFrontRow {
  id: string;
  kind: string;
  tier: number | string;
  district: string;
  owner_id: string;
  owner_name: string;
  gang_id: string;
}

interface ChronicleRow {
  at: string | Date;
  type: string;
  payload: string | Record<string, unknown> | null;
}

export interface WarRoomSnapshot {
  myGangId: string | null;
  warActionCdSeconds: number;
  warTipoffSeconds: number;
  cartelWarCdSeconds: number;
  cartelWarCost: number;
  cartelWarTargetOps: number;
  cartelFactions: readonly {
    readonly id: string;
    readonly name: string;
    readonly turf: string;
    readonly blurb: string;
  }[];
  cartelWar: {
    warId: string;
    cartelName: string;
    ops: number;
    targetOps: number;
    endsAt: string;
    remainingSeconds: number;
  } | null;
  warActions: readonly {
    readonly id: string;
    readonly name: string;
    readonly cost: number;
    readonly cdHours: number;
    readonly warOpsPoints: number;
    readonly desc: string;
  }[];
  activeWars: Array<{
    warId: string;
    isMine: boolean;
    mode: string;
    endsAt: string;
    remainingSeconds: number;
    us: { id: string; name: string; tag: string; score: number; killsScore: number; opsScore: number; heldDistricts: string[] };
    them: { id: string; name: string; tag: string; score: number; killsScore: number; opsScore: number; heldDistricts: string[] };
    vulnerableRivalFronts: Array<{ id: string; ownerId: string; ownerName: string; kind: string; name: string; tier: number; district: string }>;
  }>;
  recentChronicles: Array<{
    at: string;
    type: string;
    headline: string;
  }>;
  recentWars: Array<{
    id: string;
    winnerGang: string | null;
    loserGang: string | null;
    winnerName: string;
    loserName: string;
    winnerScore: number;
    loserScore: number;
    winnerOps: number;
    loserOps: number;
    spoils: number;
    garrisonStripped: number;
    districtPressured: string | null;
    mvpName: string | null;
    mvpPoints: number;
    truceSeconds: number;
    settledAt: string;
  }>;
}

function warPairId(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

export async function buildWarRoom(
  client: PoolClientLike,
  myGangId: string | null,
): Promise<WarRoomSnapshot> {
  const nowMs = Date.now();
  const [warRowsRes, distRes, chronicleRes] = await Promise.all([
    client.query(
      `SELECT id, name, tag, war_with, war_until, war_score_us, war_score_them
         FROM gangs
        WHERE war_with IS NOT NULL AND war_until IS NOT NULL AND war_until > now()
        ORDER BY id ASC`,
    ),
    client.query('SELECT id, holder_gang FROM districts WHERE holder_gang IS NOT NULL'),
    client.query(
      `SELECT created_at AS at, type, payload
         FROM notifications
        WHERE type IN ('war_won', 'war_lost', 'war_draw', 'war_truce')
        ORDER BY created_at DESC
        LIMIT 12`,
    ),
  ]);

  const warRows = (warRowsRes.rows || []) as ActiveWarGangRow[];
  const byId = new Map<string, ActiveWarGangRow>();
  for (const row of warRows) byId.set(String(row.id), row);

  const heldByGang = new Map<string, string[]>();
  for (const d of (distRes.rows || []) as Array<{ id: string; holder_gang: string }>) {
    const gid = String(d.holder_gang);
    const list = heldByGang.get(gid) || [];
    list.push(String(d.id));
    heldByGang.set(gid, list);
  }

  const seenPairs = new Set<string>();
  const pairs: Array<{ warId: string; a: ActiveWarGangRow; b: ActiveWarGangRow; isMine: boolean }> = [];
  for (const row of warRows) {
    const rival = byId.get(String(row.war_with));
    if (!rival) continue;
    const pid = warPairId(String(row.id), String(rival.id));
    if (seenPairs.has(pid)) continue;
    seenPairs.add(pid);
    const mySideA = myGangId && String(rival.id) === myGangId;
    const us = mySideA ? rival : row;
    const them = mySideA ? row : rival;
    const isMine = Boolean(myGangId && (String(us.id) === myGangId || String(them.id) === myGangId));
    pairs.push({ warId: pid, a: us, b: them, isMine });
  }
  pairs.sort((x, y) => Number(y.isMine) - Number(x.isMine) || x.warId.localeCompare(y.warId));

  const warIds = pairs.map((p) => p.warId);
  const opsByWar = new Map<string, { ptsA: number; ptsB: number; mode: string }>();
  if (warIds.length) {
    const opsRows = (await client.query(
      `SELECT war_id, mode, pts_a, pts_b
         FROM family_war_ops
        WHERE war_id = ANY($1::text[])`,
      [warIds],
    )).rows as WarOpRow[];
    for (const op of opsRows) {
      opsByWar.set(String(op.war_id), {
        ptsA: Number(op.pts_a || 0),
        ptsB: Number(op.pts_b || 0),
        mode: String(op.mode || 'skirmish'),
      });
    }
  }

  const rivalGangIds = [...new Set(pairs.map((p) => String(p.b.id)))];
  const frontsByGang = new Map<string, VulnerableFrontRow[]>();
  if (rivalGangIds.length) {
    const fRows = (await client.query(
      `SELECT b.id, b.kind, b.tier, COALESCE(b.district, 'docks') AS district,
              c.id AS owner_id, c.name AS owner_name, gm.gang_id
         FROM businesses b
         JOIN characters c ON c.id = b.character_id AND c.alive
         JOIN gang_members gm ON gm.character_id = c.id
        WHERE gm.gang_id = ANY($1::text[]) AND b.tier >= 2
        ORDER BY b.tier DESC, b.id ASC
        LIMIT 30`,
      [rivalGangIds],
    ).catch(() => ({ rows: [] }))).rows as VulnerableFrontRow[];
    for (const fr of fRows) {
      const gid = String(fr.gang_id);
      const list = frontsByGang.get(gid) || [];
      if (list.length < 6) list.push(fr);
      frontsByGang.set(gid, list);
    }
  }

  const activeWars = pairs.map(({ warId, a, b, isMine }) => {
    const op = opsByWar.get(warId);
    const aIsFirst = String(a.id) < String(b.id);
    const killsA = Number(a.war_score_us || 0);
    const killsB = Number(a.war_score_them || 0);
    const opsA = op ? (aIsFirst ? op.ptsA : op.ptsB) : 0;
    const opsB = op ? (aIsFirst ? op.ptsB : op.ptsA) : 0;
    const endsMs = new Date(a.war_until).getTime();
    return {
      warId,
      isMine,
      mode: op?.mode || 'skirmish',
      endsAt: new Date(endsMs).toISOString(),
      remainingSeconds: Math.max(0, Math.ceil((endsMs - nowMs) / 1000)),
      us: {
        id: String(a.id),
        name: String(a.name),
        tag: String(a.tag),
        score: killsA + opsA,
        killsScore: killsA,
        opsScore: opsA,
        heldDistricts: heldByGang.get(String(a.id)) || [],
      },
      them: {
        id: String(b.id),
        name: String(b.name),
        tag: String(b.tag),
        score: killsB + opsB,
        killsScore: killsB,
        opsScore: opsB,
        heldDistricts: heldByGang.get(String(b.id)) || [],
      },
      vulnerableRivalFronts: (frontsByGang.get(String(b.id)) || []).map((fr) => ({
        id: String(fr.id),
        ownerId: String(fr.owner_id),
        ownerName: String(fr.owner_name),
        kind: String(fr.kind),
        name: businessOf(fr.kind)?.name || String(fr.kind),
        tier: Number(fr.tier || 2),
        district: String(fr.district || 'docks'),
      })),
    };
  });

  const seenHeadlines = new Set<string>();
  const recentChronicles: Array<{ at: string; type: string; headline: string }> = [];
  for (const row of (chronicleRes.rows || []) as ChronicleRow[]) {
    const payload = typeof row.payload === 'string'
      ? (() => { try { return JSON.parse(row.payload) as Record<string, unknown>; } catch { return {}; } })()
      : (row.payload || {});
    const rivalName = String(payload.against || payload.rival || payload.them || 'a rival family');
    const scoreStr = payload.us != null && payload.them != null ? ` (${Number(payload.us)}–${Number(payload.them)})` : '';
    const verb = row.type === 'war_won' ? 'Victory over'
      : row.type === 'war_lost' ? 'Fell in war against'
      : row.type === 'war_truce' ? 'Signed truce with'
      : 'Stalemate with';
    const headline = `${verb} ${rivalName}${scoreStr}`;
    const key = `${row.type}:${headline}`;
    if (seenHeadlines.has(key)) continue;
    seenHeadlines.add(key);
    recentChronicles.push({
      at: new Date(row.at).toISOString(),
      type: String(row.type),
      headline,
    });
    if (recentChronicles.length >= 6) break;
  }

  let warActionCdSeconds = 0;
  let warTipoffSeconds = 0;
  let cartelWarCdSeconds = 0;
  let cartelWar: WarRoomSnapshot['cartelWar'] = null;
  if (myGangId) {
    const myTimers = (await client.query(
      `SELECT war_action_cd_until, war_tipoff_until,
              cartel_war_id, cartel_war_name, cartel_war_ops, cartel_war_target_ops,
              cartel_war_ends_at, cartel_war_cooldown_until
         FROM gangs WHERE id=$1`,
      [myGangId],
    ).catch(() => ({ rows: [] }))).rows[0] as {
      war_action_cd_until?: string | Date | null;
      war_tipoff_until?: string | Date | null;
      cartel_war_id?: string | null;
      cartel_war_name?: string | null;
      cartel_war_ops?: number | string;
      cartel_war_target_ops?: number | string;
      cartel_war_ends_at?: string | Date | null;
      cartel_war_cooldown_until?: string | Date | null;
    } | undefined;
    if (myTimers?.war_action_cd_until) {
      warActionCdSeconds = Math.max(0, Math.ceil((new Date(myTimers.war_action_cd_until).getTime() - nowMs) / 1000));
    }
    if (myTimers?.war_tipoff_until) {
      warTipoffSeconds = Math.max(0, Math.ceil((new Date(myTimers.war_tipoff_until).getTime() - nowMs) / 1000));
    }
    if (myTimers?.cartel_war_cooldown_until) {
      cartelWarCdSeconds = Math.max(0, Math.ceil((new Date(myTimers.cartel_war_cooldown_until).getTime() - nowMs) / 1000));
    }
    if (myTimers?.cartel_war_id && myTimers.cartel_war_ends_at) {
      const cEnd = new Date(myTimers.cartel_war_ends_at).getTime();
      if (cEnd > nowMs) {
        cartelWar = {
          warId: String(myTimers.cartel_war_id),
          cartelName: String(myTimers.cartel_war_name || 'Cartel Syndicate'),
          ops: Math.max(0, Math.floor(Number(myTimers.cartel_war_ops || 0))),
          targetOps: Math.max(1, Math.floor(Number(myTimers.cartel_war_target_ops || CARTEL_WAR_TARGET_OPS))),
          endsAt: new Date(cEnd).toISOString(),
          remainingSeconds: Math.max(0, Math.ceil((cEnd - nowMs) / 1000)),
        };
      }
    }
  }
  let recentWars: WarRoomSnapshot['recentWars'] = [];
  try {
    const histRows = (await client.query(
      `SELECT id, winner_gang, loser_gang, winner_name, loser_name,
              winner_score, loser_score, winner_ops, loser_ops, spoils,
              garrison_stripped, district_pressured, mvp_name, mvp_points, truce_until, settled_at
         FROM family_war_history
        ORDER BY settled_at DESC
        LIMIT 8`,
    )).rows as Array<Record<string, unknown>>;
    recentWars = histRows.map((r) => ({
      id: String(r.id),
      winnerGang: r.winner_gang ? String(r.winner_gang) : null,
      loserGang: r.loser_gang ? String(r.loser_gang) : null,
      winnerName: String(r.winner_name || ''),
      loserName: String(r.loser_name || ''),
      winnerScore: Number(r.winner_score || 0),
      loserScore: Number(r.loser_score || 0),
      winnerOps: Number(r.winner_ops || 0),
      loserOps: Number(r.loser_ops || 0),
      spoils: Number(r.spoils || 0),
      garrisonStripped: Number(r.garrison_stripped || 0),
      districtPressured: r.district_pressured ? String(r.district_pressured) : null,
      mvpName: r.mvp_name ? String(r.mvp_name) : null,
      mvpPoints: Number(r.mvp_points || 0),
      truceSeconds: r.truce_until ? Math.max(0, Math.ceil((new Date(String(r.truce_until)).getTime() - nowMs) / 1000)) : 0,
      settledAt: new Date(String(r.settled_at)).toISOString(),
    }));
  } catch {
    recentWars = [];
  }
  return {
    myGangId,
    warActionCdSeconds,
    warTipoffSeconds,
    cartelWarCdSeconds,
    cartelWarCost: CARTEL_WAR_COST,
    cartelWarTargetOps: CARTEL_WAR_TARGET_OPS,
    cartelFactions: CARTEL_PROXY_FACTIONS,
    cartelWar,
    warActions: WAR_ACTIONS,
    activeWars,
    recentChronicles,
    recentWars,
  };
}

export function register(
  app: FastifyInstance,
  { pool, auth }: { pool: DbPool; auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> },
): void {
  app.get('/v1/gangs/war-room', { preHandler: auth }, async (req: FastifyRequest) => {
    const accountId = (req as AuthRequest).user.sub;
    return G.readCharacter(pool, accountId, (_ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      buildWarRoom(client, h.owned?.gangId ? String(h.owned.gangId) : null));
  });
  app.post('/v1/gangs/war/cartel', { preHandler: auth }, async (req: DomainValue) => {
    const accountId = (req as AuthRequest).user.sub;
    const factionId = req.body?.factionId ?? req.body?.faction;
    return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      declareCartelWar(ch, { factionId }, client, h));
  });
  app.post('/v1/gangs/war/action', { preHandler: auth }, async (req: DomainValue) => {
    const accountId = (req as AuthRequest).user.sub;
    const actionId = req.body?.actionId ?? req.body?.action;
    const prelockedMvpChars = new Set<string>();
    const prelockedMvpAccounts = new Set<string>();
    const cartelMvpLocks = {
      beforeCharacterLock: async (client: PoolClientLike) => {
        prelockedMvpChars.clear();
        prelockedMvpAccounts.clear();
        const me = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0] as { id?: string } | undefined;
        if (!me?.id) return null;
        const gm = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [me.id])).rows[0] as { gang_id?: string } | undefined;
        if (!gm?.gang_id) return null;
        const gRow = (await client.query('SELECT cartel_war_id FROM gangs WHERE id=$1', [gm.gang_id])).rows[0] as { cartel_war_id?: string | null } | undefined;
        if (!gRow?.cartel_war_id) return null;
        const mvpRows = (await client.query(
          `SELECT fwc.character_id, c.account_id
             FROM family_war_contributions fwc
             JOIN characters c ON c.id = fwc.character_id AND c.alive
            WHERE fwc.war_id=$1 AND fwc.gang_id=$2`,
          [gRow.cartel_war_id, gm.gang_id],
        )).rows as Array<{ character_id?: string; account_id?: string }>;
        const charIds = [...new Set([String(me.id), ...mvpRows.map((r) => String(r.character_id || '')).filter(Boolean)])].sort();
        const acctIds = [...new Set([String(accountId), ...mvpRows.map((r) => String(r.account_id || '')).filter(Boolean)])].sort();
        for (const cid of charIds) {
          await client.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [cid]);
          prelockedMvpChars.add(cid);
        }
        for (const aid of acctIds) {
          await client.query('SELECT account_id FROM account_persistent WHERE account_id=$1 FOR UPDATE', [aid]);
          prelockedMvpAccounts.add(aid);
        }
        return null;
      },
    };
    const useLocker = req.body?.useLocker === true;
    return G.withCharacter(pool, accountId, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      executeWarAction(ch, actionId, client, h, {
        useLocker,
        prelockedCartelMvpChars: prelockedMvpChars,
        prelockedCartelMvpAccounts: prelockedMvpAccounts,
      }), cartelMvpLocks);
  });
}
