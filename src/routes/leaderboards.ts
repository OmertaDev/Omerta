import type { DomainValue } from '../types.ts';
// The status boards — every survives-death legend ranked
import * as Bloodline from '../bloodline.ts';
import { memo } from '../memo.ts';
import * as Bonds from '../bonds.ts';
import * as Boxing from '../boxing.ts';
import * as Business from '../business.ts';
import * as Clues from '../clues.ts';
import * as Collection from '../collection.ts';
import * as Commission from '../commission.ts';
import * as Convoy from '../convoy.ts';
import * as Duels from '../duels.ts';
import * as E from '../economy.ts';
import * as Estate from '../estate.ts';
import * as Deeds from '../deeds.ts';
import * as G from '../game.ts';
import * as Heists from '../heists.ts';
import * as Honor from '../honor.ts';
import * as K from '../kitchen.ts';
import * as Mega from '../megaproject.ts';
import * as Mastery from '../mastery.ts';
import * as Port from '../port.ts';
import * as Portfolio from '../portfolio.ts';
import * as Races from '../races.ts';
import * as S from '../social.ts';
import * as Soldiers from '../soldiers.ts';
import * as Sov from '../sov.ts';
import * as Speakeasy from '../speakeasy.ts';
import * as Stable from '../stable.ts';
import * as Standing from '../standing.ts';
import * as Store from '../store.ts';
import * as Territory from '../territory.ts';
import * as V from '../vanity.ts';
import * as W from '../growth.ts';
import * as Wire from '../wire.ts';
import * as World from '../world.ts';
import * as NpcWar from '../npcwar.ts';

export function register(app: DomainValue, { pool, auth, modAuth }: DomainValue) {
    app.get('/v1/leaderboard/tycoons', { preHandler: auth }, async () => E.tycoonLeaderboard(pool));
    app.get('/v1/leaderboard/territory', { preHandler: auth }, async () => Territory.territoryLeaderboard(pool)); // THE EMPIRE board
    app.get('/v1/leaderboard/launderers', { preHandler: auth }, async () => ({ launderers: await Business.laundererLeaderboard(pool) }));
    app.get('/v1/leaderboard/nightlife', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      return Speakeasy.nightlifeLeaderboard(pool, cid || '');
    });
    app.get('/v1/leaderboard/boxing', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      return Boxing.boxingLeaderboard(pool, cid || '');
    });
    app.get('/v1/leaderboard/stable', { preHandler: auth }, async () => Stable.stableLeaderboard(pool));
    app.get('/v1/leaderboard/races', { preHandler: auth }, async () => Races.raceLeaderboard(pool));
    app.get('/v1/leaderboard/port', { preHandler: auth }, async () => Port.portLeaderboard(pool)); // THE SMUGGLER'S LEGEND board
    app.get('/v1/leaderboard/statesmen', { preHandler: auth }, async () => Commission.statesmenLeaderboard(pool)); // the survives-death political legend
    app.get('/v1/leaderboard/family-portfolio', { preHandler: auth }, async () => Portfolio.familyPortfolioLeaderboard(pool));
    app.get('/v1/leaderboard/portfolio', { preHandler: auth }, async () => Portfolio.portfolioLeaderboard(pool));
    app.get('/v1/leaderboard/foundation', { preHandler: auth }, async () => V.foundationLeaderboard(pool));
    app.get('/v1/leaderboard/estates', { preHandler: auth }, async () => Estate.estateLeaderboard(pool));
    app.get('/v1/leaderboard/collectors', { preHandler: auth }, async () => Estate.collectorLeaderboard(pool)); // the survives-death Collector legend + the Patron
    app.get('/v1/leaderboard/streets', { preHandler: auth }, async () => Deeds.greatStreetsLeaderboard(pool)); // THE GREAT STREETS — deeds ranked by their legend
    app.get('/v1/leaderboard/wire', { preHandler: auth }, async () => Wire.wireLeaderboard(pool));
    app.get('/v1/leaderboard/convoy', { preHandler: auth }, async () => Convoy.convoyLeaderboard(pool));
    app.get('/v1/leaderboard/heists', { preHandler: auth }, async () => Heists.heistLeaderboard(pool));
    app.get('/v1/leaderboard/hitmen', { preHandler: auth }, async () => S.hitmanLeaderboard(pool));
    app.get('/v1/leaderboard/city', { preHandler: auth }, async (req: DomainValue) => ({
      board: await Standing.cityStanding(pool),
      you: await Standing.myStanding(pool, req.user.sub),
      around: await Standing.standingAround(pool, req.user.sub),
      family: await Standing.familyStanding(pool, req.user.sub),
    }));
    const flagshipBoard = memo(async () => {
      const [city, hitmen, tycoons, agents, recruiters, familiesRes] = await Promise.all([
        Standing.cityStanding(pool, 10),
        S.hitmanLeaderboard(pool),
        E.tycoonLeaderboard(pool),
        W.agentLeaderboard(pool),
        W.recruiterLeaderboard(pool),
        pool.query(
          `SELECT g.id, g.name, g.tag, g.season_tribute, g.season_wars, g.season_crowns,
                  COUNT(d.id)::int AS districts
             FROM gangs g
             LEFT JOIN districts d ON d.holder_gang = g.id
            WHERE NOT COALESCE(g.npc_flag, false)
            GROUP BY g.id
            ORDER BY COUNT(d.id) DESC, (COALESCE(g.season_tribute,0) + 10000 * COALESCE(g.season_wars,0)) DESC, g.id ASC
            LIMIT 10`,
        ),
      ]);
      const families = familiesRes.rows.map((g: DomainValue, i: number) => ({
        rank: i + 1,
        id: g.id,
        name: g.name,
        tag: g.tag,
        districts: Number(g.districts || 0),
        seasonCrowns: Number(g.season_crowns || 0),
        standing: Number(g.season_tribute || 0) + 10000 * Number(g.season_wars || 0),
      }));
      return {
        pillars: [
          { id: 'city', title: 'City Standing', route: '/v1/leaderboard/city', top: (city || []).slice(0, 10) },
          { id: 'families', title: 'Top Families', route: '/v1/gangs', top: families },
          { id: 'hitmen', title: 'Top Hitmen', route: '/v1/leaderboard/hitmen', top: (hitmen?.legend || []).slice(0, 10) },
          { id: 'tycoons', title: 'Empire Tycoons', route: '/v1/leaderboard/tycoons', top: (tycoons?.tycoons || []).slice(0, 10) },
          { id: 'agents', title: 'AI Syndicate Arena', route: '/v1/leaderboard/agents', top: (agents || []).slice(0, 10) },
          { id: 'recruiters', title: 'Top Recruiters', route: '/v1/leaderboard/recruiters', top: (recruiters || []).slice(0, 10) },
        ],
      };
    }, Standing.standingCacheMs);
    app.get('/v1/leaderboard/flagship', { preHandler: auth }, async (req: DomainValue) => ({
      ...(await flagshipBoard()),
      you: await Standing.myStanding(pool, req.user.sub),
    }));
    const recruitersBoard = memo(async () => ({
      recruiters: await W.recruiterLeaderboard(pool), families: await W.recruitingFamilyLeaderboard(pool),
      push: await G.referralPushStatus(pool) }), Standing.standingCacheMs);
    app.get('/v1/leaderboard/recruiters', { preHandler: auth }, async () => recruitersBoard()); // the active recruitment DRIVE (2×… payouts), publicly visible
    app.get('/v1/leaderboard/agents', { preHandler: auth }, async () => ({ agents: await W.agentLeaderboard(pool) }));
    app.get('/v1/capo', { preHandler: auth }, async (req: DomainValue) => W.capoBoard(pool, req.user.sub));
    app.get('/v1/leaderboard/feuds', { preHandler: auth }, async () => S.feudLeaderboard(pool));
    app.get('/v1/leaderboard/kingpins', { preHandler: auth }, async () => K.kingpinLeaderboard(pool));
    app.get('/v1/leaderboard/trades', { preHandler: auth }, async () => Mastery.tradesLeaderboard(pool)); // THE TRADES lifetime legend
    app.get('/v1/leaderboard/sov', { preHandler: auth }, async () => Sov.sovLeaderboard(pool));
    app.get('/v1/leaderboard/bloodline', { preHandler: auth }, async () => Bloodline.bloodlineLeaderboard(pool));
    app.get('/v1/leaderboard/honor', { preHandler: auth }, async () => Honor.honorLeaderboard(pool));
    app.get('/v1/leaderboard/commanders', { preHandler: auth }, async () => Soldiers.commanderLeaderboard(pool));
    app.get('/v1/leaderboard/collection', { preHandler: auth }, async () => Collection.collectionLeaderboard(pool));
    app.get('/v1/leaderboard/underwriters', { preHandler: auth }, async () => Bonds.underwriterLeaderboard(pool));
    app.get('/v1/leaderboard/patrons', { preHandler: auth }, async () => Store.benefactorLeaderboard(pool));
    app.get('/v1/leaderboard/builders', { preHandler: auth }, async () => Mega.builderLeaderboard(pool));
    app.get('/v1/leaderboard/family-build', { preHandler: auth }, async () => Mega.familyBuildLeaderboard(pool));
    app.get('/v1/leaderboard/duels', { preHandler: auth }, async () => Duels.duelLeaderboard(pool));
    app.get('/v1/leaderboard/clues', { preHandler: auth }, async () => Clues.clueLeaderboard(pool));
    app.get('/v1/leaderboard/world', { preHandler: auth }, async () => World.worldLeaderboard(pool)); // THE WAR EFFORT board
    app.get('/v1/leaderboard/blood-wars', { preHandler: auth }, async () => NpcWar.bloodWarLeaderboard(pool)); // THE BLOOD WAR — family-killers
    app.get('/v1/leaderboard/conquest', { preHandler: auth }, async () => NpcWar.conquestLeaderboard(pool)); // THE CONQUEST — NPC vassals held
    app.get('/v1/leaderboard/family-wars', { preHandler: auth }, async () => NpcWar.familyWarWinsLeaderboard(pool)); // THE FAMILY WAR — campaign wins
    app.get('/v1/leaderboard/frontier', { preHandler: auth }, async () => World.frontierLeaderboard(pool)); // THE FRONTIER board
}
