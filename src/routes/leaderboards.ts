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
    // Wave 35 (#46): Single-flight TTL cache across all global leaderboard endpoints (30s in prod / Postgres,
    // configurable via LEADERBOARD_CACHE_MS or STANDING_CACHE_MS).
    const cached = <T>(fn: () => Promise<T>) => memo(fn, Standing.leaderboardCacheMs);
    const tycoonsBoard = cached(() => E.tycoonLeaderboard(pool));
    const territoryBoard = cached(() => Territory.territoryLeaderboard(pool));
    const launderersBoard = cached(async () => ({ launderers: await Business.laundererLeaderboard(pool) }));
    const stableBoard = cached(() => Stable.stableLeaderboard(pool));
    const racesBoard = cached(() => Races.raceLeaderboard(pool));
    const portBoard = cached(() => Port.portLeaderboard(pool));
    const statesmenBoard = cached(() => Commission.statesmenLeaderboard(pool));
    const familyPortfolioBoard = cached(() => Portfolio.familyPortfolioLeaderboard(pool));
    const portfolioBoard = cached(() => Portfolio.portfolioLeaderboard(pool));
    const foundationBoard = cached(() => V.foundationLeaderboard(pool));
    const estatesBoard = cached(() => Estate.estateLeaderboard(pool));
    const collectorsBoard = cached(() => Estate.collectorLeaderboard(pool));
    const streetsBoard = cached(() => Deeds.greatStreetsLeaderboard(pool));
    const wireBoard = cached(() => Wire.wireLeaderboard(pool));
    const convoyBoard = cached(() => Convoy.convoyLeaderboard(pool));
    const heistsBoard = cached(() => Heists.heistLeaderboard(pool));
    const hitmenBoard = cached(() => S.hitmanLeaderboard(pool));
    const agentsBoard = cached(async () => ({ agents: await W.agentLeaderboard(pool) }));
    const feudsBoard = cached(() => S.feudLeaderboard(pool));
    const kingpinsBoard = cached(() => K.kingpinLeaderboard(pool));
    const tradesBoard = cached(() => Mastery.tradesLeaderboard(pool));
    const skillsBoard = cached(() => Mastery.skillsLeaderboard(pool));
    const sovBoard = cached(() => Sov.sovLeaderboard(pool));
    const bloodlineBoard = cached(() => Bloodline.bloodlineLeaderboard(pool));
    const honorBoard = cached(() => Honor.honorLeaderboard(pool));
    const commandersBoard = cached(() => Soldiers.commanderLeaderboard(pool));
    const collectionBoard = cached(() => Collection.collectionLeaderboard(pool));
    const underwritersBoard = cached(() => Bonds.underwriterLeaderboard(pool));
    const patronsBoard = cached(() => Store.benefactorLeaderboard(pool));
    const buildersBoard = cached(() => Mega.builderLeaderboard(pool));
    const familyBuildBoard = cached(() => Mega.familyBuildLeaderboard(pool));
    const duelsBoard = cached(() => Duels.duelLeaderboard(pool));
    const cluesBoard = cached(() => Clues.clueLeaderboard(pool));
    const worldBoard = cached(() => World.worldLeaderboard(pool));
    const bloodWarsBoard = cached(() => NpcWar.bloodWarLeaderboard(pool));
    const conquestBoard = cached(() => NpcWar.conquestLeaderboard(pool));
    const familyWarsBoard = cached(() => NpcWar.familyWarWinsLeaderboard(pool));
    const frontierBoard = cached(() => World.frontierLeaderboard(pool));

    app.get('/v1/leaderboard/tycoons', { preHandler: auth }, async () => tycoonsBoard());
    app.get('/v1/leaderboard/territory', { preHandler: auth }, async () => territoryBoard()); // THE EMPIRE board
    app.get('/v1/leaderboard/launderers', { preHandler: auth }, async () => launderersBoard());
    app.get('/v1/leaderboard/nightlife', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      return Speakeasy.nightlifeLeaderboard(pool, cid || '');
    });
    app.get('/v1/leaderboard/boxing', { preHandler: auth }, async (req: DomainValue) => {
      const cid = (await pool.query('SELECT id FROM characters WHERE account_id=$1 AND alive', [req.user.sub])).rows[0]?.id;
      return Boxing.boxingLeaderboard(pool, cid || '');
    });
    app.get('/v1/leaderboard/stable', { preHandler: auth }, async () => stableBoard());
    app.get('/v1/leaderboard/races', { preHandler: auth }, async () => racesBoard());
    app.get('/v1/leaderboard/port', { preHandler: auth }, async () => portBoard()); // THE SMUGGLER'S LEGEND board
    app.get('/v1/leaderboard/statesmen', { preHandler: auth }, async () => statesmenBoard()); // the survives-death political legend
    app.get('/v1/leaderboard/family-portfolio', { preHandler: auth }, async () => familyPortfolioBoard());
    app.get('/v1/leaderboard/portfolio', { preHandler: auth }, async () => portfolioBoard());
    app.get('/v1/leaderboard/foundation', { preHandler: auth }, async () => foundationBoard());
    app.get('/v1/leaderboard/estates', { preHandler: auth }, async () => estatesBoard());
    app.get('/v1/leaderboard/collectors', { preHandler: auth }, async () => collectorsBoard()); // the survives-death Collector legend + the Patron
    app.get('/v1/leaderboard/streets', { preHandler: auth }, async () => streetsBoard()); // THE GREAT STREETS — deeds ranked by their legend
    app.get('/v1/leaderboard/wire', { preHandler: auth }, async () => wireBoard());
    app.get('/v1/leaderboard/convoy', { preHandler: auth }, async () => convoyBoard());
    app.get('/v1/leaderboard/heists', { preHandler: auth }, async () => heistsBoard());
    app.get('/v1/leaderboard/hitmen', { preHandler: auth }, async () => hitmenBoard());
    app.get('/v1/leaderboard/city', { preHandler: auth }, async (req: DomainValue) => ({
      board: await Standing.cityStanding(pool),
      you: await Standing.myStanding(pool, req.user.sub),
      around: await Standing.standingAround(pool, req.user.sub),
      family: await Standing.familyStanding(pool, req.user.sub),
    }));
    const flagshipBoard = memo(async () => {
      const [city, hitmen, tycoons, agents, recruiters, familiesRes] = await Promise.all([
        Standing.cityStanding(pool, 10),
        hitmenBoard(),
        tycoonsBoard(),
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
    app.get('/v1/leaderboard/agents', { preHandler: auth }, async () => agentsBoard());
    app.get('/v1/capo', { preHandler: auth }, async (req: DomainValue) => W.capoBoard(pool, req.user.sub));
    app.get('/v1/leaderboard/feuds', { preHandler: auth }, async () => feudsBoard());
    app.get('/v1/leaderboard/kingpins', { preHandler: auth }, async () => kingpinsBoard());
    app.get('/v1/leaderboard/trades', { preHandler: auth }, async () => tradesBoard()); // THE TRADES lifetime legend
    app.get('/v1/leaderboard/skills', { preHandler: auth }, async () => skillsBoard()); // THE 27-SKILL TOTAL LEVEL board
    app.get('/v1/leaderboard/sov', { preHandler: auth }, async () => sovBoard());
    app.get('/v1/leaderboard/bloodline', { preHandler: auth }, async () => bloodlineBoard());
    app.get('/v1/leaderboard/honor', { preHandler: auth }, async () => honorBoard());
    app.get('/v1/leaderboard/commanders', { preHandler: auth }, async () => commandersBoard());
    app.get('/v1/leaderboard/collection', { preHandler: auth }, async () => collectionBoard());
    app.get('/v1/leaderboard/underwriters', { preHandler: auth }, async () => underwritersBoard());
    app.get('/v1/leaderboard/patrons', { preHandler: auth }, async () => patronsBoard());
    app.get('/v1/leaderboard/builders', { preHandler: auth }, async () => buildersBoard());
    app.get('/v1/leaderboard/family-build', { preHandler: auth }, async () => familyBuildBoard());
    app.get('/v1/leaderboard/duels', { preHandler: auth }, async () => duelsBoard());
    app.get('/v1/leaderboard/clues', { preHandler: auth }, async () => cluesBoard());
    app.get('/v1/leaderboard/world', { preHandler: auth }, async () => worldBoard()); // THE WAR EFFORT board
    app.get('/v1/leaderboard/blood-wars', { preHandler: auth }, async () => bloodWarsBoard()); // THE BLOOD WAR — family-killers
    app.get('/v1/leaderboard/conquest', { preHandler: auth }, async () => conquestBoard()); // THE CONQUEST — NPC vassals held
    app.get('/v1/leaderboard/family-wars', { preHandler: auth }, async () => familyWarsBoard()); // THE FAMILY WAR — campaign wins
    app.get('/v1/leaderboard/frontier', { preHandler: auth }, async () => frontierBoard()); // THE FRONTIER board
}
