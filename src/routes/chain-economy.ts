import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionContext, CharacterRecord, DbPool, PoolClientLike } from '../types.ts';
// On-Chain Economy, Inventory Bonds, Wallet SIWE, Withdrawals, NFTs, Deeds, Fees, Forge, Plex, Store & Pass routes.
import * as G from '../game.ts';
import * as Bonds from '../bonds.ts';
import * as Chain from '../chain.ts';
import * as DeedUpgrades from '../deed-upgrades.ts';
import * as Fees from '../fees.ts';
import * as Forge from '../walletforge.ts';
import * as Vig from '../vig.ts';
import * as Store from '../store.ts';
import * as Pass from '../pass.ts';
import { nftBoard, upgradeRarity } from '../nft.ts';
import { characterCheckout, characterClaim, characterReadiness } from '../identity-checkout.ts';
import { loadInventoryBondCheckout, inventoryBondTransaction } from '../inventorybond.ts';

interface ChainEconomyRouteDeps {
  pool: DbPool;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

type RouteReq = FastifyRequest<{ Params: Record<string, string>; Body?: Record<string, unknown> }>;

interface TypedRouteApp {
  get(path: string, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  get(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
  post(path: string, opts: object, handler: (req: RouteReq, reply: FastifyReply) => unknown): unknown;
}

const subOf = (req: FastifyRequest): string => String((req.user as { sub?: string } | undefined)?.sub || '');

const safeJsonParse = (raw: unknown, fallback: unknown) => {
  if (raw == null || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return fallback; }
};

export function register(rawApp: FastifyInstance, { pool, auth }: ChainEconomyRouteDeps) {
  const app = rawApp as unknown as TypedRouteApp;

  app.post('/v1/wallet', { preHandler: auth }, async () => {
    throw new G.GameError('use_siwe', 'Wallet linking moved to sign-in-with-Ethereum: call POST /v1/wallet/challenge, sign it, then POST /v1/wallet/verify.');
  });

  // ── Inventory Bonds ──
  const inventoryCheckout = loadInventoryBondCheckout();
  app.get('/v1/bonds', { preHandler: auth }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const { yours, isBacker, yourStanding, catalogs, oracle, reserve } = await Bonds.bondBoard(pool, subOf(req));
    return {
      yours, isBacker, yourStanding, catalogs, accounting: { oracle, reserve },
      purchase: { verificationAvailable: Boolean(inventoryCheckout), deployment: inventoryCheckout?.manifest.contracts.bond ?? null },
      note: 'Account records are historical. Request current purchase terms from POST /v1/bond/quote.',
    };
  });
  app.post('/v1/bonds/:id/claim', { preHandler: auth }, async (req) => Bonds.claimBond(pool, subOf(req), req.params.id));
  app.post('/v1/bonds/pledge', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Bonds.pledgeTreasury(ch, req.body?.omr, client, h)));
  app.post('/v1/bonds/charter', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Bonds.commissionCharter(ch, client, h)));
  const bondPurchase = async (req: RouteReq, reply: FastifyReply, prepare: boolean) => {
    reply.header('cache-control', 'no-store');
    if (!inventoryCheckout) {
      return reply.code(503).send({
        error: 'bond_unavailable',
        message: 'Inventory bond purchases are awaiting verified deployment, activation and funding.',
      });
    }
    if (typeof req.body?.principalEth !== 'string') throw new G.GameError('bond_input', 'Enter the ETH amount as an exact decimal string.');
    const wallet = (await pool.query('SELECT wallet_address FROM account_persistent WHERE account_id=$1',
      [subOf(req)])).rows[0]?.wallet_address;
    return inventoryBondTransaction(inventoryCheckout, wallet, req.body, { prepare });
  };
  app.post('/v1/bond/quote', { preHandler: auth }, async (req, reply) => bondPurchase(req, reply, false));
  app.post('/v1/bond/calldata', { preHandler: auth }, async (req, reply) => bondPurchase(req, reply, true));

  // ── M6-B: Chain Service (§11, EVM) — withdrawals, gear mint, SIWE wallet link ──
  app.post('/v1/wallet/challenge', { preHandler: auth }, async (req) => Chain.walletChallenge(pool, subOf(req)));
  app.post('/v1/wallet/verify', { preHandler: auth }, async (req) =>
    Chain.walletVerify(pool, subOf(req), req.body?.address, req.body?.signature));
  app.post('/v1/withdraw', { preHandler: auth }, async (req) =>
    Chain.requestWithdraw(pool, subOf(req), req.body?.amount, req.body?.address));
  app.post('/v1/withdraw/:id/cancel', { preHandler: auth }, async (req) =>
    Chain.cancelQueuedWithdraw(pool, subOf(req), req.params.id));
  app.post('/v1/gear/:id/withdraw', { preHandler: auth }, async (req) =>
    Chain.requestGearWithdraw(pool, subOf(req), req.params.id, req.body?.address));
  app.get('/v1/nft', { preHandler: auth }, async (req) => G.readCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => nftBoard(ch, client, h)));
  app.post('/v1/nft/:kind/:id/upgrade', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => upgradeRarity(ch, req.params.kind, req.params.id, client, h)));
  app.post('/v1/nft/:kind/:id/withdraw', { preHandler: auth }, async (req) =>
    Chain.requestItemWithdraw(pool, subOf(req), req.params.kind, req.params.id, req.body?.address));
  app.post('/v1/deeds/upgrade', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => DeedUpgrades.upgradeDeed(ch, req.body, client, h)));
  app.post('/v1/deeds/extract', { preHandler: auth }, async (req) =>
    Chain.requestDeedWithdraw(pool, subOf(req), req.body?.address, { attest: req.body?.attest === true }));
  const wrapIdentity = async (reply: FastifyReply, work: () => Promise<unknown>) => {
    try {
      return await work();
    } catch (err) {
      if (err instanceof G.GameError) {
        if (err.code === 'unavailable' && (err.data as { rpcError?: boolean } | undefined)?.rpcError) {
          return reply.code(503).send({ error: err.code, message: err.message });
        }
        throw err;
      }
      return reply.code(503).send({ error: 'unavailable', message: 'Character chain verification is temporarily unavailable; try again shortly.' });
    }
  };
  app.post('/v1/identity/mint', { preHandler: auth }, async (req) =>
    Chain.requestDynastyMint(pool, subOf(req), req.body?.address));
  app.post('/v1/identity/checkout', { preHandler: auth }, async (req, reply) =>
    wrapIdentity(reply, () => characterCheckout(pool, subOf(req), undefined, String(req.body?.purpose ?? 'creation'))));
  app.get('/v1/identity/readiness', { preHandler: auth }, async (req, reply) =>
    wrapIdentity(reply, () => characterReadiness(pool, subOf(req))));
  app.post('/v1/identity/claim/calldata', { preHandler: auth }, async (req, reply) =>
    wrapIdentity(reply, () => characterClaim(pool, subOf(req))));
  app.get('/v1/withdraw/status', { preHandler: auth }, async (req) => {
    const mine = (await pool.query(
      'SELECT id, kind, amount, gear_id, nonce, status, claimed_onchain, signed_payload FROM vouchers WHERE account_id=$1 ORDER BY created_at DESC LIMIT 50',
      [subOf(req)])).rows;
    return {
      reserve: await Chain.reserveStatus(pool),
      vouchers: mine.map((v) => ({
        id: v.id, kind: v.kind, amount: Number(v.amount), gearId: v.gear_id,
        nonce: Number(v.nonce), status: v.status, claimed: v.claimed_onchain,
        payload: safeJsonParse(v.signed_payload, null),
      })),
    };
  });

  // ── §11 entry/revive fees & Wallet Forge ──
  app.post('/v1/character/mint', { preHandler: auth }, async (req) => Fees.mintCharacter(pool, subOf(req)));
  app.post('/v1/character/reroll', { preHandler: auth }, async (req) => Fees.rerollCharacter(pool, subOf(req)));
  app.post('/v1/character/death-ack', { preHandler: auth }, async (req) => {
    await pool.query('UPDATE account_persistent SET unseen_death_report=NULL WHERE account_id=$1', [subOf(req)]);
    return { ok: true };
  });
  app.get('/v1/fees/status', { preHandler: auth }, async (req) => Fees.feeStatus(pool, subOf(req)));
  app.get('/v1/forge', { preHandler: auth }, async (req) => Forge.forgeBoard(pool, subOf(req)));
  app.post('/v1/character/forge', { preHandler: auth }, async (req) => Forge.forgeCharacter(pool, subOf(req)));

  // ── THE PLEX BRIDGE, STORE & SEASON PASS ──
  app.post('/v1/plex/mint', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Vig.payPlex(ch, 'mint', client, h)));
  app.post('/v1/plex/respawn', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Vig.payPlex(ch, 'respawn', client, h)));
  app.get('/v1/plex/price', async () => ({
    mint: null, mintEthOnly: true, respawn: await Vig.plexQuote(pool, 'respawn'),
  }));
  app.get('/v1/store', { preHandler: auth }, async (req) => Store.storeBoard(pool, subOf(req)));
  app.post('/v1/store/plex/:sku', { preHandler: auth }, async (req) =>
    G.withCharacter(pool, subOf(req), (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Store.payPackagePlex(ch, req.params.sku, client, h)));
  app.get('/v1/pass', { preHandler: auth }, async (req) => Pass.passBoard(pool, subOf(req)));
  app.post('/v1/pass/claim', { preHandler: auth }, async (req) => {
    const sub = subOf(req);
    const res = await G.withCharacter(pool, sub, (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => Pass.claimPass(ch, client, h));
    if (res?.owed > 0) {
      try {
        const s = await Pass.settlePassStipend(pool, sub);
        res.stipendPaid = s.paid;
        res.owed = s.owed;
        if (s.paid > 0 && res.character && typeof res.character === 'object') {
          res.character.omr = Math.round((Number(res.character.omr || 0) + s.paid) * 1e6) / 1e6;
        }
      }
      catch { /* leave it owed — sweepPassStipends will pay it when the pool funds. Never fail the claim. */ }
    }
    return res;
  });
}
