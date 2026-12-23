// Canonical domain types, discriminated unions, and exhaustive pattern-matching helpers.
/* eslint-disable @typescript-eslint/no-explicit-any */

export type Result<T, E extends string = string> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E; readonly message: string };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E extends string>(error: E, message: string): Result<never, E> {
  return { ok: false, error, message };
}

export function assertNever(value: never, msg = 'Unexpected discriminated union variant'): never {
  throw new Error(`${msg}: ${JSON.stringify(value)}`);
}

// Boundary row/payload record for untyped SQL projections and JSONB blobs.
export type DomainValue = any;
export type DomainRow = Record<string, any>;

export interface QueryResult<R = DomainRow> {
  readonly rows: R[];
  readonly rowCount: number;
}

export interface QueryConfig {
  readonly text: string;
  readonly values?: unknown[];
}

export interface Queryable {
  query<R = DomainRow>(sql: string | QueryConfig, params?: unknown[]): Promise<QueryResult<R>>;
}

export interface PoolClientLike extends Queryable {
  release(err?: boolean | Error): void;
  on?(event: string, listener: (...args: DomainValue[]) => void): DomainValue;
  once?(event: string, listener: (...args: DomainValue[]) => void): DomainValue;
  removeListener?(event: string, listener: (...args: DomainValue[]) => void): DomainValue;
  connection?: DomainRow;
}

export interface DbPool extends Queryable {
  readonly isPglite?: boolean;
  connect(): Promise<PoolClientLike>;
  end(): Promise<void>;
  on(event: string, listener: (...args: DomainValue[]) => void): DomainValue;
}

export type DatabaseEngine =
  | { readonly kind: 'postgres'; readonly pool: DbPool; readonly statementTimeoutMs: number; readonly lockTimeoutMs: number }
  | { readonly kind: 'pglite'; readonly pool: DbPool };

export interface CharacterRecord extends DomainRow {
  id: string;
  account_id: string;
  name: string;
  generation: number;
  alive: boolean;
  is_npc?: boolean;
  respect: DomainValue;
  energy: DomainValue;
  nerve: DomainValue;
  health: DomainValue;
  cash: DomainValue;
  bank: DomainValue;
  muscle: number;
  cunning: number;
  speed: number;
  loc: string;
  path?: string | null;
  gun?: string | null;
  lab?: string | null;
  ammo?: number;
  heat?: DomainValue;
  heat_exposure?: DomainValue;
}

export interface AccountPersistentRecord extends DomainRow {
  account_id?: string;
  prestige?: number;
  omr?: DomainValue;
  staked?: DomainValue;
  rewards?: DomainValue;
  unbonding?: DomainValue;
  wallet_address?: string | null;
  agent_flag?: boolean;
  npc_flag?: boolean;
  minted?: boolean;
  mint_credits?: number;
  rat?: boolean;
}

export interface OwnedState extends DomainRow {
  rackets: string[];
  racketLevels: Record<string, number>;
  businesses: DomainRow[];
  assets: string[];
  cargo: Record<string, number>;
  items: Record<string, number>;
  gear: string[];
  gearOnchain: string[];
  guns: string[];
  cars: DomainRow[];
  skills: DomainValue;
  gangId?: string | null;
  gangRole?: string | null;
  estate?: DomainRow | null;
  deed?: DomainRow | null;
  speakeasy?: DomainRow | null;
  fighters: DomainRow[];
  mastery: Record<string, number>;
  work: DomainRow;
}

export interface ActionContext extends DomainRow {
  accountId: string;
  acct: AccountPersistentRecord;
  owned: OwnedState;
  pool?: DbPool;
  readOnly?: boolean;
  ledger: (client: Queryable, entry: DomainRow, opts?: DomainRow) => Promise<DomainValue>;
  rngLog: (client: Queryable, characterId: string, action: string, roll: DomainValue, outcome: DomainValue) => Promise<DomainValue>;
  notify: (client: Queryable, characterId: string, type: string, payload?: DomainRow) => Promise<DomainValue>;
  track: (client: Queryable, accountId: string, event: string, props?: DomainRow) => Promise<DomainValue>;
  bumpDaily: (client: Queryable, characterId: string, kind: string, amount?: number) => Promise<DomainValue>;
}

export type OwnerRef =
  | { readonly scope: 'account'; readonly id: string }
  | { readonly scope: 'character'; readonly id: string }
  | { readonly scope: 'operation'; readonly id: string };

export type ItemInstanceState = 'active' | 'escrowed' | 'consumed' | 'stored';

export interface ItemStackView {
  readonly templateId: string;
  readonly quality: string;
  readonly qty: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ItemInstanceView {
  readonly id: string;
  readonly templateId: string;
  readonly state: ItemInstanceState;
  readonly escrowed: boolean;
  readonly durabilityRemaining?: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface InventoryBoardView {
  readonly stacks: ItemStackView[];
  readonly items: ItemInstanceView[];
}

export type MarketListingSpec =
  | { readonly kind: 'car'; readonly carId: string; readonly district: string; readonly price: number; readonly reserve?: number }
  | { readonly kind: 'good'; readonly goodId: string; readonly qty: number; readonly district: string; readonly price: number }
  | { readonly kind: 'order'; readonly goodId: string; readonly qty: number; readonly district: string; readonly price: number };

export type TaskPuzzleAnswer =
  | { readonly kind: 'patrol'; readonly start: number }
  | { readonly kind: 'route'; readonly path: readonly string[] }
  | { readonly kind: 'matching'; readonly pairs: readonly { readonly left: string; readonly right: string }[] }
  | { readonly kind: 'evidence'; readonly suspect: string };

export type GatewayPreparedAction =
  | { readonly kind: 'trade_buy'; readonly goodId: string; readonly qty: number }
  | { readonly kind: 'trade_sell'; readonly goodId: string; readonly qty: number }
  | { readonly kind: 'trade_fill'; readonly orderId: string; readonly qty: number }
  | { readonly kind: 'bank_deposit'; readonly amount: number }
  | { readonly kind: 'loan_repay'; readonly loanId: string }
  | { readonly kind: 'business_collect' }
  | { readonly kind: 'business_upkeep' }
  | { readonly kind: 'syndicate_rounds' }
  | { readonly kind: 'heal' }
  | { readonly kind: 'law_bribe' }
  | { readonly kind: 'post_retainer'; readonly duty: string; readonly amount: number; readonly district?: string; readonly batches?: number }
  | { readonly kind: 'safehouse' }
  | { readonly kind: 'travel'; readonly district: string }
  | { readonly kind: 'business_buy'; readonly businessKind: string }
  | { readonly kind: 'business_upgrade'; readonly businessId: string }
  | { readonly kind: 'heist_plan'; readonly jobId: string; readonly role?: string }
  | { readonly kind: 'heist_join'; readonly heistId: string; readonly role: string }
  | { readonly kind: 'craft'; readonly recipeId: string }
  | { readonly kind: 'salvage'; readonly recipeId: string; readonly carId: string }
  | { readonly kind: 'mystery_start'; readonly graphId: string }
  | { readonly kind: 'mystery_complete'; readonly graphId: string; readonly nodeId: string; readonly interactionId?: string }
  | { readonly kind: 'mystery_cancel'; readonly graphId: string; readonly instanceId: string };

export type AgentDispatchCommand =
  | { readonly kind: 'crime'; readonly crimeId: string; readonly approach?: string; readonly puzzle?: DomainValue; readonly minigame?: DomainValue }
  | { readonly kind: 'travel'; readonly district: string }
  | { readonly kind: 'gym_train'; readonly stat: string }
  | { readonly kind: 'hospital_heal' }
  | { readonly kind: 'goods_buy'; readonly goodId: string; readonly qty: number }
  | { readonly kind: 'goods_sell'; readonly goodId: string; readonly qty: number }
  | { readonly kind: 'market_fill'; readonly listingId: string; readonly qty: number }
  | { readonly kind: 'shop_buy_asset'; readonly assetId: string }
  | { readonly kind: 'shop_buy_gun'; readonly gunId: string }
  | { readonly kind: 'shop_buy_ammo' }
  | { readonly kind: 'garage_getaway'; readonly carId: string }
  | { readonly kind: 'garage_boost' }
  | { readonly kind: 'garage_melt'; readonly carId: string }
  | { readonly kind: 'garage_fence'; readonly carId: string }
  | { readonly kind: 'garage_repair'; readonly carId: string }
  | { readonly kind: 'kitchen_lab_upgrade' }
  | { readonly kind: 'kitchen_buy_makings'; readonly drugId: string; readonly qty: number }
  | { readonly kind: 'kitchen_cook'; readonly drugId: string; readonly qty: number }
  | { readonly kind: 'kitchen_collect' }
  | { readonly kind: 'kitchen_deal'; readonly drugId: string; readonly qty: number }
  | { readonly kind: 'racket_buy'; readonly racketId: string }
  | { readonly kind: 'racket_upgrade'; readonly racketId: string }
  | { readonly kind: 'business_buy'; readonly businessKind: string }
  | { readonly kind: 'business_upkeep'; readonly maxCash: number; readonly minimumReserve: number }
  | { readonly kind: 'business_upgrade'; readonly businessId: string }
  | { readonly kind: 'business_collect' }
  | { readonly kind: 'convoy_open'; readonly to: string; readonly goodId: string; readonly qty: number }
  | { readonly kind: 'convoy_load'; readonly goodId: string; readonly qty: number }
  | { readonly kind: 'convoy_depart'; readonly guards: string | number; readonly insure: boolean }
  | { readonly kind: 'convoy_collect'; readonly convoyId: string }
  | { readonly kind: 'choose_path'; readonly pathId: string }
  | { readonly kind: 'learn_skill'; readonly skillId: string }
  | { readonly kind: 'do_mission'; readonly missionId: string; readonly puzzle?: DomainValue }
  | { readonly kind: 'manhunt_evade' }
  | { readonly kind: 'manhunt_decoy' }
  | { readonly kind: 'rico_clear'; readonly mode: string }
  | { readonly kind: 'safehouse_enter' }
  | { readonly kind: 'solo_heist' }
  | { readonly kind: 'territory_upkeep' }
  | { readonly kind: 'armory_equip_gun'; readonly gunId: string }
  | { readonly kind: 'armory_buy_vest'; readonly vestId: string }
  | { readonly kind: 'law_bribe' }
  | { readonly kind: 'law_retainer' }
  | { readonly kind: 'law_plea' }
  | { readonly kind: 'port_buy_boat'; readonly boatKind: string }
  | { readonly kind: 'port_launch_run'; readonly boatId: string; readonly route: string; readonly escort: boolean }
  | { readonly kind: 'port_collect_run'; readonly runId: string; readonly warehouseOrOpts: boolean | { readonly precursors: true } }
  | { readonly kind: 'port_fence' }
  | { readonly kind: 'flashpoint_claim' }
  | { readonly kind: 'flashpoint_coop_join'; readonly roleId: string }
  | { readonly kind: 'heist_join'; readonly heistId: string; readonly role: string }
  | { readonly kind: 'heist_commit'; readonly heistId: string }
  | { readonly kind: 'cellblock_work' }
  | { readonly kind: 'syndicate_claim' }
  | { readonly kind: 'syndicate_rounds'; readonly opts: DomainRow }
  | { readonly kind: 'retainer_fulfill'; readonly retainerId: string }
  | { readonly kind: 'bank_deposit'; readonly amount: number }
  | { readonly kind: 'crew_create'; readonly name: string }
  | { readonly kind: 'crew_recruiting'; readonly on: boolean }
  | { readonly kind: 'crew_accept'; readonly requestId: string }
  | { readonly kind: 'territory_collect' }
  | { readonly kind: 'onboard_claim'; readonly taskId: string }
  | { readonly kind: 'daily_claim'; readonly jobId: string }
  | { readonly kind: 'career_claim'; readonly milestoneId: string }
  | { readonly kind: 'house_loan_repay' }
  | { readonly kind: 'player_loan_repay'; readonly loanId: string }
  | { readonly kind: 'loan_offer'; readonly opts: DomainRow }
  | { readonly kind: 'syndicate_will'; readonly willKind: string }
  | { readonly kind: 'syndicate_city_intel' }
  | { readonly kind: 'b2b_fill'; readonly orderId: string }
  | { readonly kind: 'convoy_escort'; readonly convoyId: string }
  | { readonly kind: 'concession_bid'; readonly concessionId: string; readonly amount: number }
  | { readonly kind: 'concession_refund' }
  | { readonly kind: 'race_npc'; readonly carId: string; readonly tier: string; readonly nos: boolean }
  | { readonly kind: 'favor_run'; readonly favorId: string }
  | { readonly kind: 'ally_rescue'; readonly targetId: string }
  | { readonly kind: 'hotloot_milestone'; readonly levelReq: number }
  | { readonly kind: 'hotloot_equip'; readonly lootId: string }
  | { readonly kind: 'hotloot_activate'; readonly lootId: string }
  | { readonly kind: 'hotloot_salvage'; readonly lootId: string }
  | { readonly kind: 'hustle_advance' }
  | { readonly kind: 'primetime_siege_join' }
  | { readonly kind: 'duel_challenge'; readonly targetId: string; readonly amount: number };
