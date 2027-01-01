import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// Business Empire routes — personal fronts, back-room production, B2B orders, shakedowns & takeovers.
import * as G from '../game.ts';
import * as Business from '../business.ts';

interface BusinessRouteDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

type RouteReq = FastifyRequest<{ Params: Record<string, string>; Body?: Record<string, unknown> }>;
interface TypedRouteApp {
  get(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
  delete(path: string, opts: object, handler: (req: RouteReq) => unknown): unknown;
}

const subOf = (req: FastifyRequest): string => String((req.user as { sub?: string } | undefined)?.sub || '');

function createBusinessCollectLockHooks() {
  const prelocked = new Set<string>();
  return {
    prelocked,
    beforeCharacterLock: async (client: PoolClientLike, accountId: string) => {
      prelocked.clear();
      const me = (await client.query(
        'SELECT id, welsher_debt, welsher_lender FROM characters WHERE account_id=$1 AND alive LIMIT 1',
        [accountId],
      )).rows[0] as { id?: string; welsher_debt?: number; welsher_lender?: string | null } | undefined;
      if (!me?.id) return null;
      const charIds: string[] = [String(me.id)];
      if (Number(me.welsher_debt || 0) > 0) {
        const wdRows = (await client.query(
          "SELECT DISTINCT lender_id FROM welsher_debts WHERE borrower_id=$1 AND amount > 0 AND lender_id <> 'HOUSE'",
          [me.id],
        )).rows as Array<{ lender_id?: string | null }>;
        for (const r of wdRows) if (r.lender_id) charIds.push(String(r.lender_id));
        if (me.welsher_lender && me.welsher_lender !== 'HOUSE') charIds.push(String(me.welsher_lender));
      }
      const bizRows = (await client.query(
        'SELECT DISTINCT district FROM businesses WHERE character_id=$1',
        [me.id],
      )).rows as Array<{ district?: string | null }>;
      const dists = bizRows.map((r) => String(r.district || 'docks'));
      const gangIds = new Set<string>();
      if (dists.length) {
        const dRows = (await client.query(
          'SELECT DISTINCT holder_gang FROM districts WHERE id = ANY($1::text[]) AND holder_gang IS NOT NULL',
          [dists],
        )).rows as Array<{ holder_gang?: string | null }>;
        for (const d of dRows) if (d.holder_gang) gangIds.add(String(d.holder_gang));
      }
      if (gangIds.size) {
        const bonds = (await client.query(
          "SELECT holder_character, holder_account FROM gang_war_bonds WHERE gang_id = ANY($1::text[]) AND status='active'",
          [[...gangIds]],
        )).rows as Array<{ holder_character?: string | null; holder_account?: string | null }>;
        for (const b of bonds) {
          if (b.holder_character) {
            charIds.push(String(b.holder_character));
          } else if (b.holder_account) {
            const row = (await client.query(
              'SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1',
              [b.holder_account],
            )).rows[0] as { id?: string } | undefined;
            if (row?.id) charIds.push(String(row.id));
          }
        }
      }
      const uniqueIds = [...new Set(charIds.filter(Boolean))].sort();
      for (const cid of uniqueIds) {
        await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
        prelocked.add(cid);
      }
      return null;
    },
  };
}

export function register(rawApp: FastifyInstance, { pool, auth }: BusinessRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;
  app.post('/v1/business/:kind/buy', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Business.buyBusiness(ch, req.params.kind, client, h)));
  app.post('/v1/business/collect', { preHandler: auth }, async (req) => {
    const lockHooks = createBusinessCollectLockHooks();
    return G.withCharacter(
      pool,
      subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Business.collectBusiness(ch, client, h, lockHooks.prelocked),
      { beforeCharacterLock: lockHooks.beforeCharacterLock },
    );
  });
  app.post('/v1/business/sweep', { preHandler: auth }, async (req) => {
    const lockHooks = createBusinessCollectLockHooks();
    return G.withCharacter(
      pool,
      subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Business.sweepSafeBusinesses(ch, client, h, { prelockedCharIds: lockHooks.prelocked }),
      { beforeCharacterLock: lockHooks.beforeCharacterLock },
    );
  });
  app.post('/v1/business/upkeep', { preHandler: auth }, async (req) => {
    let limits: { maxCash: number; minimumReserve: number } | null = null;
    if (req.body?.maxCash !== undefined && req.body?.maxCash !== null) {
      const raw = req.body.maxCash;
      const parsed = typeof raw === 'number'
        ? (Number.isSafeInteger(raw) ? raw : NaN)
        : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new G.GameError('business_budget', 'maxCash must be a non-negative integer.');
      }
      limits = { maxCash: parsed, minimumReserve: 0 };
    }
    return G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Business.payBusinessUpkeep(ch, client, h, limits));
  });
  app.post('/v1/business/:id/upgrade', { preHandler: auth }, async (req) => {
    const lockHooks = createBusinessCollectLockHooks();
    return G.withCharacter(
      pool,
      subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Business.upgradeBusiness(ch, req.params.id, client, h, lockHooks.prelocked),
      { beforeCharacterLock: lockHooks.beforeCharacterLock },
    );
  });
  app.delete('/v1/business/:id', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Business.shutterBusiness(ch, req.params.id, client, h)));
  app.post('/v1/business/:id/launder', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Business.launderAtBusiness(ch, req.params.id, req.body?.amount, client, h)));
  app.post('/v1/business/:id/shakedown', { preHandler: auth }, async (req) => {
    const owner = (await pool.query('SELECT character_id FROM businesses WHERE id=$1', [req.params.id])).rows[0];
    if (!owner) throw new G.GameError('bad_business', 'No such front.');
    return G.withTwoCharacters(pool, subOf(req), owner.character_id, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Business.shakedownBusiness(ch, victim, req.params.id, client, h), { requireKnown: true });
  });
  app.post('/v1/business/:id/rob', { preHandler: auth }, async (req) => {
    const owner = (await pool.query('SELECT character_id FROM businesses WHERE id=$1', [req.params.id])).rows[0];
    if (!owner) throw new G.GameError('bad_business', 'No such front.');
    return G.withTwoCharacters(pool, subOf(req), owner.character_id, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Business.robBusiness(ch, victim, req.params.id, client, h), { requireKnown: true });
  });
  app.post('/v1/business/:id/torch', { preHandler: auth }, async (req) => {
    const owner = (await pool.query('SELECT character_id, district FROM businesses WHERE id=$1', [req.params.id])).rows[0];
    if (!owner) throw new G.GameError('bad_business', 'No such front.');
    const meRow = (await pool.query('SELECT loc FROM characters WHERE account_id=$1 AND alive LIMIT 1', [subOf(req)])).rows[0];
    const openSab = (await pool.query(
      "SELECT 1 FROM sabotage_contracts WHERE target_kind='front' AND target_id=$1 AND status='open' AND expires_at > now() LIMIT 1",
      [req.params.id],
    )).rows.length > 0;
    const requireKnown = !(openSab || (meRow && owner.district && meRow.loc === owner.district));
    return G.withTwoCharacters(pool, subOf(req), owner.character_id, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Business.torchBusiness(ch, victim, req.params.id, client, h), { requireKnown });
  });
  app.post('/v1/business/:id/repair', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Business.repairTorchedBusiness(ch, req.params.id, client, h)));
  app.post('/v1/business/:id/stock', { preHandler: auth }, async (req) => {
    const lockHooks = createBusinessCollectLockHooks();
    return G.withCharacter(
      pool,
      subOf(req),
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
        Business.stockBusiness(ch, req.params.id, { goodId: req.body?.goodId, drugId: req.body?.drugId }, client, h, lockHooks.prelocked),
      { beforeCharacterLock: lockHooks.beforeCharacterLock },
    );
  });
  app.post('/v1/business/:id/stock-ally', { preHandler: auth }, async (req) => {
    const owner = (await pool.query('SELECT character_id FROM businesses WHERE id=$1', [req.params.id])).rows[0];
    if (!owner) throw new G.GameError('bad_business', 'No such front.');
    return G.withTwoCharacters(pool, subOf(req), owner.character_id, (ch: CharacterRecord, ally: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Business.stockAlliedBusiness(ch, ally, req.params.id, { goodId: req.body?.goodId, drugId: req.body?.drugId }, client, h), { meet: false });
  });
  app.post('/v1/business/:id/produce', { preHandler: auth }, async (req) =>
    Business.produceAtFront(pool, subOf(req), req.params.id, { recipe: req.body?.recipe, product: req.body?.product, goodId: req.body?.goodId }, req.headers['idempotency-key']));
  app.get('/v1/business/b2b', { preHandler: auth }, async (req) =>
    Business.b2bBoard(pool, subOf(req)));
  app.post('/v1/business/b2b', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Business.postB2bOrder(ch, {
        district: req.body?.district,
        itemKind: req.body?.itemKind,
        goodId: req.body?.goodId,
        qty: req.body?.qty,
        price: req.body?.price,
      }, client, h)));
  app.post('/v1/business/b2b/:id/fill', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const prelocked = new Set<string>();
    return G.withCharacter(
      pool,
      sub,
      (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Business.fillB2bOrder(ch, req.params.id, client, h, prelocked),
      {
        beforeCharacterLock: async (client: PoolClientLike) => {
          prelocked.clear();
          const meRow = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [sub])).rows[0];
          const ordRow = (await client.query('SELECT buyer_account FROM business_b2b_orders WHERE id=$1', [req.params.id])).rows[0];
          const buyerRow = ordRow?.buyer_account
            ? (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive ORDER BY id LIMIT 1', [ordRow.buyer_account])).rows[0]
            : null;
          const ids = [...new Set([meRow?.id, buyerRow?.id].filter(Boolean).map(String))].sort();
          for (const cid of ids) {
            await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
            prelocked.add(cid);
          }
        },
      },
    );
  });
  app.post('/v1/business/b2b/:id/cancel', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Business.cancelB2bOrder(ch, req.params.id, client, h)));
  app.post('/v1/business/:id/specialize', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Business.specializeBusiness(ch, req.params.id, req.body?.spec, client, h)));
  app.post('/v1/business/:id/relocate', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Business.relocateBusiness(ch, req.params.id, req.body?.district, client, h)));
  app.post('/v1/business/:id/defiance', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Business.setBusinessDefiance(ch, req.params.id, req.body?.refuse, client, h)));
  app.post('/v1/business/:id/takeover', { preHandler: auth }, async (req) => {
    const owner = (await pool.query('SELECT character_id FROM businesses WHERE id=$1', [req.params.id])).rows[0];
    if (!owner) throw new G.GameError('bad_business', 'No such front.');
    return G.withTwoCharacters(pool, subOf(req), owner.character_id, (ch: CharacterRecord, victim: CharacterRecord, client: PoolClientLike, h: ActionContext) =>
      Business.takeoverBusiness(ch, victim, req.params.id, client, h), { requireKnown: true });
  });
  app.get('/v1/business/directory', { preHandler: auth }, async (req) => {
    const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [subOf(req)])).rows[0]?.id || null;
    return Business.businessDirectory(pool, cid);
  });
  app.get('/v1/business', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [sub])).rows[0]?.id;
    const businesses = cid ? await Business.businessesOf(pool, cid) : [];
    const empireRollup = cid ? await Business.empireRollupOf(pool, cid, sub, businesses) : null;
    return { businesses, empireRollup };
  });
}
