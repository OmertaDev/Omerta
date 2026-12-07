// Exact task-puzzle586 source and catalog delta. Historical585 admission stays separate.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { questingCatalogSource, QUESTING_CATALOG_SOURCE } from './questing-enterprise-catalog.js';
const root=fileURLToPath(new URL('../',import.meta.url));
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const blob=value=>crypto.createHash('sha1').update(`blob ${Buffer.byteLength(value)}\0`).update(value).digest('hex');
const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
const fields=['relations','columns','constraints','indexes'];
const shape=(value,keys)=>assert.deepEqual(Object.keys(value).sort(),[...keys].sort(),'Closed complete catalog shape');
export const TASK_PUZZLE_CATALOG_SOURCE=freeze({file:'schema.sql',mode:'100755',blob:'1f57463cfbc6a92664b2fd4bafc86e83d459c13a',sha256:'2e1edbc1c3fdf7ac0a403660247fe1168786b0c41ccbef65f7f36809175e92a1'});
const counterDdl=`-- A durable crime occurrence, including failed attempts. Direct SQL prevents a
-- stale character snapshot from clobbering it; prepared answers never bind to clocks.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS crime_puzzle_revision BIGINT NOT NULL DEFAULT 0;

`;
const puzzleDdl=`
-- Durable gameplay task puzzles. Private payloads and consumed receipts are retained;
-- trusted adapters bind occurrences and consume under the job's character transaction.
-- Issuance history survives estate cleanup under its original character ID, never as heir authority.
CREATE TABLE IF NOT EXISTS task_puzzles (
  id TEXT PRIMARY KEY,
  issue_order BIGSERIAL NOT NULL,
  character_id TEXT NOT NULL REFERENCES characters(id),
  scope TEXT NOT NULL,
  target_id TEXT NOT NULL,
  context_key TEXT NOT NULL,
  version INT NOT NULL CHECK (version >= 1),
  kind TEXT NOT NULL,
  structural_signature TEXT NOT NULL,
  puzzle JSONB NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  consumed_at TIMESTAMPTZ,
  UNIQUE (character_id, scope, target_id, context_key)
);
CREATE INDEX IF NOT EXISTS ix_task_puzzles_recent ON task_puzzles(character_id, issue_order DESC);
`;
const pacingDdl=`
-- Anti-speedrun pacing: rolling-24h stimulant cap and per-attacker jump cooldown
-- (direct-SQL columns outside persistCharacter's positional UPDATE).
ALTER TABLE characters ADD COLUMN IF NOT EXISTS stim_used NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS stim_at TIMESTAMPTZ;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS jump_at TIMESTAMPTZ;
`;
const overhaulDdl=`
-- Overhaul additions: syndicate bloodline codes, builder attribution, tribute & warrants,
-- intra-block goods liquidity timestamp, family join gating/invites, inbound OMR deposits,
-- and async heist readiness commitments.
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS pass_owed NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS ref_code TEXT;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS builder_name TEXT;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS builder_url TEXT;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS agent_framework TEXT;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS agent_policy TEXT NOT NULL DEFAULT 'conservative_earner';
CREATE UNIQUE INDEX IF NOT EXISTS ux_account_persistent_ref_code ON account_persistent(ref_code);

ALTER TABLE goods_market_liquidity ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE gangs ADD COLUMN IF NOT EXISTS open_join BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE crew_heist_members ADD COLUMN IF NOT EXISTS committed_until TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS gang_invites (
  gang_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  invited_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (gang_id, character_id)
);

CREATE TABLE IF NOT EXISTS omr_deposits (
  id TEXT PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  sender_address TEXT NOT NULL,
  amount NUMERIC NOT NULL DEFAULT 0,
  tx_hash TEXT,
  real BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS syndicate_tribute (
  recruiter_account TEXT PRIMARY KEY,
  pending_cash INT NOT NULL DEFAULT 0,
  lifetime_cash INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS syndicate_warrants (
  id TEXT PRIMARY KEY,
  creator_account TEXT NOT NULL,
  creator_name TEXT NOT NULL,
  ref_code TEXT NOT NULL,
  kind TEXT NOT NULL,
  headline TEXT NOT NULL,
  target_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_syndicate_warrants_creator ON syndicate_warrants(creator_account);
`;
const wave2Ddl=`
-- Core Loops Wave 2: crime synergy chains (getaway cars + inside tips), front arson & wills,
-- manhunt counterplay, PvE drill combat edge, agent cash retainers, Commission ordinances, and RICO sweep.
ALTER TABLE characters ADD COLUMN IF NOT EXISTS getaway_car_id TEXT;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS inside_tip_district TEXT;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS inside_tip_until TIMESTAMPTZ;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS will_business_kind TEXT;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS drill_sharp_until TIMESTAMPTZ;

ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS rico_seals INT NOT NULL DEFAULT 0;
ALTER TABLE account_persistent ADD COLUMN IF NOT EXISTS rico_cleared_season INT NOT NULL DEFAULT -1;

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS torched_until TIMESTAMPTZ;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS torch_shield_until TIMESTAMPTZ;

ALTER TABLE searches ADD COLUMN IF NOT EXISTS evaded BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE searches ADD COLUMN IF NOT EXISTS decoy_armed BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS agent_retainers (
  id TEXT PRIMARY KEY,
  employer_account TEXT NOT NULL,
  employer_name TEXT NOT NULL,
  gang_id TEXT,
  duty TEXT NOT NULL,
  district TEXT NOT NULL,
  reward INT NOT NULL,
  vig INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  agent_account TEXT,
  agent_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ix_agent_retainers_status ON agent_retainers(status, created_at);

CREATE TABLE IF NOT EXISTS commission_ordinance_votes (
  week INT NOT NULL,
  gang_id TEXT NOT NULL,
  ordinance TEXT NOT NULL,
  standing NUMERIC NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (week, gang_id)
);
`;
const wave3Ddl=`
-- Wave 3: guest recovery codes, public agent heist flag, cellblock micro-play, and district flashpoint surge.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS recovery_code_hash TEXT;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS recovery_code_issued_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS ux_accounts_recovery_code_hash ON accounts(recovery_code_hash);

ALTER TABLE crew_heists ADD COLUMN IF NOT EXISTS open_to_agents BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE characters ADD COLUMN IF NOT EXISTS cellblock_until TIMESTAMPTZ;
ALTER TABLE characters ADD COLUMN IF NOT EXISTS flashpoint_claimed_slot BIGINT NOT NULL DEFAULT 0;
`;
const wave6Ddl=`
-- Wave 6: autonomous agent wakeup events, HMAC webhooks, and City 1.5 street-intel claims.
CREATE TABLE IF NOT EXISTS agent_webhooks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  url TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  topics_json TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_agent_webhooks_account ON agent_webhooks(account_id, active);

CREATE TABLE IF NOT EXISTS agent_wakeup_events (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_agent_wakeup_events_at ON agent_wakeup_events(created_at, id);

CREATE TABLE IF NOT EXISTS city_intel_claims (
  account_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, source_id)
);
`;
const wave7Ddl=`
-- Wave 7: City 1.5 B2B front supply, cash municipal concessions, PvP wounds/truces, campaign wars, dynasty heirlooms, cartel supply escrows, async heists, and collateralized loan requests.
CREATE TABLE IF NOT EXISTS business_b2b_orders (
  id TEXT PRIMARY KEY,
  buyer_account TEXT NOT NULL,
  buyer_name TEXT NOT NULL,
  district TEXT NOT NULL,
  item_kind TEXT NOT NULL,
  qty INTEGER NOT NULL,
  price BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  seller_account TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cash_auction_bids (
  concession_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  amount BIGINT NOT NULL,
  bidder_name TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (concession_id, account_id)
);

CREATE TABLE IF NOT EXISTS character_tactical_state (
  actor_id TEXT PRIMARY KEY,
  crippled_until TIMESTAMPTZ,
  rattled_until TIMESTAMPTZ,
  cloak_until TIMESTAMPTZ,
  cloak_cd_until TIMESTAMPTZ,
  wire_rig_until TIMESTAMPTZ,
  ancestor_peak_stats INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS collateral_loan_requests (
  id TEXT PRIMARY KEY,
  borrower_id TEXT NOT NULL,
  borrower_account TEXT NOT NULL,
  borrower_name TEXT NOT NULL,
  district TEXT NOT NULL,
  principal BIGINT NOT NULL,
  max_vig_bps INTEGER NOT NULL,
  due_hours INTEGER NOT NULL DEFAULT 72,
  collateral_car_id TEXT,
  collateral_omr BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS convoy_contracts (
  convoy_id TEXT PRIMARY KEY,
  shipper_id TEXT NOT NULL,
  cargo_kind TEXT NOT NULL DEFAULT 'goods',
  drug_id TEXT,
  drug_qty INTEGER NOT NULL DEFAULT 0,
  drug_quality INTEGER NOT NULL DEFAULT 0,
  lead_car_id TEXT,
  escort_reward BIGINT NOT NULL DEFAULT 0,
  escort_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dynasty_heirlooms (
  account_id TEXT PRIMARY KEY,
  cash_vault_annex BOOLEAN NOT NULL DEFAULT false,
  heirloom_gun TEXT,
  heirloom_car_id TEXT
);

CREATE TABLE IF NOT EXISTS family_policies (
  gang_id TEXT PRIMARY KEY,
  probation_join BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS family_war_ops (
  war_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'skirmish',
  pts_a INTEGER NOT NULL DEFAULT 0,
  pts_b INTEGER NOT NULL DEFAULT 0,
  truce_by TEXT,
  truce_bps INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS feud_tribute_escrow (
  from_account TEXT NOT NULL,
  target_account TEXT NOT NULL,
  tribute_cash BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (from_account, target_account)
);

CREATE TABLE IF NOT EXISTS heist_automation (
  heist_id TEXT PRIMARY KEY,
  auto_go BOOLEAN NOT NULL DEFAULT false,
  ready_since TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS municipal_concessions (
  id TEXT PRIMARY KEY,
  week INTEGER NOT NULL,
  district TEXT NOT NULL,
  kind TEXT NOT NULL,
  holder_account TEXT,
  holder_name TEXT,
  winning_bid BIGINT NOT NULL DEFAULT 0,
  closes_at TIMESTAMPTZ NOT NULL,
  settled_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS port_rendezvous_offers (
  boat_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  fee BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public_favors (
  favor_id TEXT PRIMARY KEY,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS soldier_guard_duties (
  actor_id TEXT PRIMARY KEY,
  soldier_id TEXT NOT NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;
export const TASK_PUZZLE_ACTUAL_TABLES=609;
export function taskPuzzleCatalogSource(input){
  assert.equal(arguments.length,1);assert.equal(typeof input,'string');const current=input.replaceAll('\r\n','\n');
  assert(!current.includes('\r')&&(input===current||input===current.replaceAll('\n','\r\n')),'Whole uniform LF/CRLF only');
  assert.equal(sha(current),TASK_PUZZLE_CATALOG_SOURCE.sha256,'Exact complete current task-puzzle592 schema');assert.equal(blob(current),TASK_PUZZLE_CATALOG_SOURCE.blob);
  const predecessor=execFileSync('git',['--no-replace-objects','cat-file','blob',QUESTING_CATALOG_SOURCE.blob],{cwd:root,encoding:'utf8',windowsHide:true,maxBuffer:32e6});
  const quest=questingCatalogSource(predecessor);
  const anchor='-- ── Indexes & integrity (audit hardening) — after all tables exist ──\n';assert.equal(predecessor.split(anchor).length,2);
  assert.equal(current,predecessor.replace(anchor,counterDdl+anchor)+puzzleDdl+pacingDdl+overhaulDdl+wave2Ddl+wave3Ddl+wave6Ddl+wave7Ddl,'Only the reviewed complete source hunks');
  assert.equal((current.match(/^CREATE TABLE IF NOT EXISTS /gm)||[]).length,TASK_PUZZLE_ACTUAL_TABLES);
  return freeze({current,predecessor,quest,actualTables:TASK_PUZZLE_ACTUAL_TABLES,baselineTables:585,sourceOnly:true,nativeAdmission:false,priorResultsTransferred:false});
}
const initial='id account_id name generation alive respect energy nerve health cash bank muscle cunning speed jail_until hosp_until loc path title streak checkin_day lc_crime ammo cb heat trade_rep gta_at gun vest shoot_cd_until busts lab crew crew_paid_at heist_at season minted season_kills honor npchit_at safe_until guard_price fade_limit poker_limit wash_used wash_at safehouse_used safehouse_at bust_used bust_at refill_used refill_at rwa_used rwa_at respec_at guarded_by guarded_until racket_credit_ms bank_credit_ms bank_intransit bank_intransit_at heat_exposure indicted_at retainer_until jury_bought witpro_until world_raid_at pen_safe_until hole_until pen_faction shank_at train_at mission_at street_action_at crew_sale_credit_ms welsher wanted_until envelope_until wire_until wire_tier disinfo_until active_at race_at port_used port_at contraband berths is_npc npc_seed last_accrued_at created_at'.split(' ');
const trailing='shipment duel_elo duel_limit duel_at clue_at duel_style family_raid_at heist_loot lab_purity lab_yield lab_stealth path_at statuse_used statuse_at car_stolen_at trunk_robbed_at sabotaged_at paper_at lfg lfg_at seeking_mentor seeking_mentor_at bio aha_stage aha_rival aha_rival_name forged'.split(' ');
const legacyInitial=initial.filter(name=>!['street_action_at','crew_sale_credit_ms'].includes(name));
const pacingCols=['stim_used','stim_at','jump_at'];
const wave2CharCols=['getaway_car_id','inside_tip_district','inside_tip_until','will_business_kind','drill_sharp_until'];
const wave3CharCols=['cellblock_until','flashpoint_claimed_slot'];
const legacy=[...legacyInitial,...trailing,'crime_puzzle_revision',...pacingCols,...wave2CharCols,...wave3CharCols,'street_action_at','crew_sale_credit_ms'];
export const TASK_PUZZLE_CHARACTER_PROFILES=freeze({fresh:[...initial,'crime_puzzle_revision',...trailing,...pacingCols,...wave2CharCols,...wave3CharCols],upgrade585:[...initial,...trailing,'crime_puzzle_revision',...pacingCols,...wave2CharCols,...wave3CharCols],phase2:[...legacy],director:[...legacy]});
const specs=freeze([
  ['id','text',true,null],['issue_order','bigint',true,"nextval('task_puzzles_issue_order_seq'::regclass)"],
  ['character_id','text',true,null],['scope','text',true,null],['target_id','text',true,null],['context_key','text',true,null],
  ['version','integer',true,null],['kind','text',true,null],['structural_signature','text',true,null],['puzzle','jsonb',true,null],
  ['issued_at','timestamp with time zone',true,'now()'],['consumed_at','timestamp with time zone',false,null],
]);
const column=(table_name,column_name,ordinal,type,not_null,default_expression)=>({table_name,column_name,ordinal,type,typmod:-1,default_expression,not_null,identity:'',generated:'',collation_schema:type==='text'?'pg_catalog':null,collation_name:type==='text'?'default':null});
const constraint=(table_name,name,type,definition,columns,flags)=>({table_name,name,type,validated:true,deferrable:false,deferred:false,definition,match_type:' ',update_action:' ',delete_action:' ',referenced_schema:null,referenced_table:null,columns,referenced_columns:[],...(flags?{no_inherit:['p','u','f'].includes(type),is_local:true,inheritance_count:0}:{})});
const order=(a,b)=>a.table_name<b.table_name?-1:a.table_name>b.table_name?1:a.name<b.name?-1:a.name>b.name?1:0;
const colOrder=(a,b)=>a.table_name<b.table_name?-1:a.table_name>b.table_name?1:a.ordinal-b.ordinal;
const extraCharCols=new Set(['crime_puzzle_revision','stim_used','stim_at','jump_at',...wave2CharCols,...wave3CharCols]);
const overhaulTables=new Set(['agent_retainers','agent_wakeup_events','agent_webhooks','business_b2b_orders','cash_auction_bids','character_tactical_state','city_intel_claims','collateral_loan_requests','commission_ordinance_votes','convoy_contracts','dynasty_heirlooms','family_policies','family_war_ops','feud_tribute_escrow','gang_invites','heist_automation','municipal_concessions','omr_deposits','port_rendezvous_offers','public_favors','soldier_guard_duties','syndicate_tribute','syndicate_warrants']);
const extraTableCols={
  account_persistent:new Set(['ref_code','builder_name','builder_url','agent_framework','agent_policy','rico_seals','rico_cleared_season']),
  accounts:new Set(['recovery_code_hash','recovery_code_issued_at']),
  businesses:new Set(['torched_until','torch_shield_until']),
  crew_heist_members:new Set(['committed_until']),
  crew_heists:new Set(['open_to_agents']),
  gangs:new Set(['open_join']),
  goods_market_liquidity:new Set(['updated_at']),
  searches:new Set(['evaded','decoy_armed']),
};
export const TASK_PUZZLE_DELTA_RELATIONS=freeze(['characters','task_puzzles','task_puzzles_issue_order_seq',...Object.keys(extraTableCols),...overhaulTables]);
const extraNotNullNames=new Set([
  'account_persistent_agent_policy_not_null',
  'account_persistent_rico_seals_not_null',
  'account_persistent_rico_cleared_season_not_null',
  'crew_heists_open_to_agents_not_null',
  'gangs_open_join_not_null',
  'goods_market_liquidity_updated_at_not_null',
  'searches_evaded_not_null',
  'searches_decoy_armed_not_null',
]);
const isCounter=row=>row.table_name==='characters'&&(extraCharCols.has(row.column_name)||['characters_crime_puzzle_revision_not_null','characters_stim_used_not_null','characters_flashpoint_claimed_slot_not_null'].includes(row.name)||row.columns?.some(col=>extraCharCols.has(col)));
const isOverhaulExisting=(field,row)=>{
  if(field==='columns')return !!extraTableCols[row.table_name]?.has(row.column_name);
  if(field==='constraints')return extraNotNullNames.has(row.name)||Boolean(extraTableCols[row.table_name]&&row.columns?.some(col=>extraTableCols[row.table_name].has(col)));
  if(field==='indexes')return (row.table_name==='account_persistent'&&row.name==='ux_account_persistent_ref_code')||(row.table_name==='accounts'&&row.name==='ux_accounts_recovery_code_hash');
  return false;
};
const isPuzzle=(field,row)=>field==='relations'
  ?(['task_puzzles','task_puzzles_issue_order_seq'].includes(row.name)||overhaulTables.has(row.name))
  :(['task_puzzles','task_puzzles_issue_order_seq'].includes(row.table_name)||overhaulTables.has(row.table_name)||isCounter(row)||isOverhaulExisting(field,row));
const overhaulSpecs={
  agent_retainers:[
    ['id','text',true,null],['employer_account','text',true,null],['employer_name','text',true,null],
    ['gang_id','text',false,null],['duty','text',true,null],['district','text',true,null],
    ['reward','integer',true,null],['vig','integer',true,null],['status','text',true,"'open'::text"],
    ['agent_account','text',false,null],['agent_name','text',false,null],
    ['created_at','timestamp with time zone',true,'now()'],['completed_at','timestamp with time zone',false,null],
  ],
  agent_wakeup_events:[
    ['id','text',true,null],['account_id','text',false,null],['topic','text',true,null],
    ['payload_json','text',true,null],['created_at','timestamp with time zone',true,'now()'],
  ],
  agent_webhooks:[
    ['id','text',true,null],['account_id','text',true,null],['url','text',true,null],
    ['secret_hash','text',true,null],['signing_secret','text',true,null],['topics_json','text',true,null],
    ['active','boolean',true,'true'],['created_at','timestamp with time zone',true,'now()'],
  ],
  business_b2b_orders:[
    ['id','text',true,null],['buyer_account','text',true,null],['buyer_name','text',true,null],
    ['district','text',true,null],['item_kind','text',true,null],['qty','integer',true,null],
    ['price','bigint',true,null],['status','text',true,"'open'::text"],['seller_account','text',false,null],
    ['created_at','timestamp with time zone',true,'now()'],
  ],
  cash_auction_bids:[
    ['concession_id','text',true,null],['account_id','text',true,null],['amount','bigint',true,null],
    ['bidder_name','text',true,null],['updated_at','timestamp with time zone',true,'now()'],
  ],
  character_tactical_state:[
    ['actor_id','text',true,null],['crippled_until','timestamp with time zone',false,null],
    ['rattled_until','timestamp with time zone',false,null],['cloak_until','timestamp with time zone',false,null],
    ['cloak_cd_until','timestamp with time zone',false,null],['wire_rig_until','timestamp with time zone',false,null],
    ['ancestor_peak_stats','integer',true,'0'],
  ],
  city_intel_claims:[
    ['account_id','text',true,null],['source_id','text',true,null],['claimed_at','timestamp with time zone',true,'now()'],
  ],
  collateral_loan_requests:[
    ['id','text',true,null],['borrower_id','text',true,null],['borrower_account','text',true,null],
    ['borrower_name','text',true,null],['district','text',true,null],['principal','bigint',true,null],
    ['max_vig_bps','integer',true,null],['due_hours','integer',true,'72'],['collateral_car_id','text',false,null],
    ['collateral_omr','bigint',true,'0'],['status','text',true,"'open'::text"],
    ['created_at','timestamp with time zone',true,'now()'],['expires_at','timestamp with time zone',true,null],
  ],
  commission_ordinance_votes:[
    ['week','integer',true,null],['gang_id','text',true,null],['ordinance','text',true,null],
    ['standing','numeric',true,'0'],['updated_at','timestamp with time zone',true,'now()'],
  ],
  convoy_contracts:[
    ['convoy_id','text',true,null],['shipper_id','text',true,null],['cargo_kind','text',true,"'goods'::text"],
    ['drug_id','text',false,null],['drug_qty','integer',true,'0'],['drug_quality','integer',true,'0'],
    ['lead_car_id','text',false,null],['escort_reward','bigint',true,'0'],['escort_id','text',false,null],
    ['created_at','timestamp with time zone',true,'now()'],
  ],
  dynasty_heirlooms:[
    ['account_id','text',true,null],['cash_vault_annex','boolean',true,'false'],
    ['heirloom_gun','text',false,null],['heirloom_car_id','text',false,null],
  ],
  family_policies:[
    ['gang_id','text',true,null],['probation_join','boolean',true,'false'],
    ['updated_at','timestamp with time zone',true,'now()'],
  ],
  family_war_ops:[
    ['war_id','text',true,null],['mode','text',true,"'skirmish'::text"],
    ['pts_a','integer',true,'0'],['pts_b','integer',true,'0'],
    ['truce_by','text',false,null],['truce_bps','integer',false,null],
    ['updated_at','timestamp with time zone',true,'now()'],
  ],
  feud_tribute_escrow:[
    ['from_account','text',true,null],['target_account','text',true,null],
    ['tribute_cash','bigint',true,null],['created_at','timestamp with time zone',true,'now()'],
  ],
  gang_invites:[['gang_id','text',true,null],['character_id','text',true,null],['invited_at','timestamp with time zone',true,'now()']],
  heist_automation:[
    ['heist_id','text',true,null],['auto_go','boolean',true,'false'],
    ['ready_since','timestamp with time zone',false,null],
  ],
  municipal_concessions:[
    ['id','text',true,null],['week','integer',true,null],['district','text',true,null],
    ['kind','text',true,null],['holder_account','text',false,null],['holder_name','text',false,null],
    ['winning_bid','bigint',true,'0'],['closes_at','timestamp with time zone',true,null],
    ['settled_at','timestamp with time zone',false,null],
  ],
  omr_deposits:[['id','text',true,null],['ref','text',true,null],['account_id','text',true,null],['sender_address','text',true,null],['amount','numeric',true,'0'],['tx_hash','text',false,null],['real','boolean',true,'false'],['created_at','timestamp with time zone',true,'now()']],
  port_rendezvous_offers:[
    ['boat_id','text',true,null],['owner_id','text',true,null],['fee','bigint',true,'0'],
    ['created_at','timestamp with time zone',true,'now()'],
  ],
  public_favors:[
    ['favor_id','text',true,null],['posted_at','timestamp with time zone',true,'now()'],
  ],
  soldier_guard_duties:[
    ['actor_id','text',true,null],['soldier_id','text',true,null],
    ['assigned_at','timestamp with time zone',true,'now()'],
  ],
  syndicate_tribute:[['recruiter_account','text',true,null],['pending_cash','integer',true,'0'],['lifetime_cash','integer',true,'0'],['updated_at','timestamp with time zone',true,'now()']],
  syndicate_warrants:[['id','text',true,null],['creator_account','text',true,null],['creator_name','text',true,null],['ref_code','text',true,null],['kind','text',true,null],['headline','text',true,null],['target_name','text',false,null],['created_at','timestamp with time zone',true,'now()']],
};
function expected(version,profile,flags){
  assert(version===16||version===18);assert(Object.hasOwn(TASK_PUZZLE_CHARACTER_PROFILES,profile));assert.equal(typeof flags,'boolean');
  const colAt=name=>TASK_PUZZLE_CHARACTER_PROFILES[profile].indexOf(name)+1;
  const acctBase=['fresh','upgrade585'].includes(profile)?89:88;
  const accountsBase=['fresh','upgrade585'].includes(profile)?14:13;
  const bizBase=['fresh','upgrade585'].includes(profile)?19:18;
  const columns=[
    column('account_persistent','ref_code',acctBase,'text',false,null),
    column('account_persistent','builder_name',acctBase+1,'text',false,null),
    column('account_persistent','builder_url',acctBase+2,'text',false,null),
    column('account_persistent','agent_framework',acctBase+3,'text',false,null),
    column('account_persistent','agent_policy',acctBase+4,'text',true,"'conservative_earner'::text"),
    column('account_persistent','rico_seals',acctBase+5,'integer',true,'0'),
    column('account_persistent','rico_cleared_season',acctBase+6,'integer',true,"'-1'::integer"),
    column('accounts','recovery_code_hash',accountsBase,'text',false,null),
    column('accounts','recovery_code_issued_at',accountsBase+1,'timestamp with time zone',false,null),
    ...overhaulSpecs.agent_retainers.map(([n,t,r,v],i)=>column('agent_retainers',n,i+1,t,r,v)),
    ...overhaulSpecs.agent_wakeup_events.map(([n,t,r,v],i)=>column('agent_wakeup_events',n,i+1,t,r,v)),
    ...overhaulSpecs.agent_webhooks.map(([n,t,r,v],i)=>column('agent_webhooks',n,i+1,t,r,v)),
    ...overhaulSpecs.business_b2b_orders.map(([n,t,r,v],i)=>column('business_b2b_orders',n,i+1,t,r,v)),
    ...overhaulSpecs.cash_auction_bids.map(([n,t,r,v],i)=>column('cash_auction_bids',n,i+1,t,r,v)),
    ...overhaulSpecs.character_tactical_state.map(([n,t,r,v],i)=>column('character_tactical_state',n,i+1,t,r,v)),
    ...overhaulSpecs.city_intel_claims.map(([n,t,r,v],i)=>column('city_intel_claims',n,i+1,t,r,v)),
    ...overhaulSpecs.collateral_loan_requests.map(([n,t,r,v],i)=>column('collateral_loan_requests',n,i+1,t,r,v)),
    ...overhaulSpecs.convoy_contracts.map(([n,t,r,v],i)=>column('convoy_contracts',n,i+1,t,r,v)),
    ...overhaulSpecs.dynasty_heirlooms.map(([n,t,r,v],i)=>column('dynasty_heirlooms',n,i+1,t,r,v)),
    ...overhaulSpecs.family_policies.map(([n,t,r,v],i)=>column('family_policies',n,i+1,t,r,v)),
    ...overhaulSpecs.family_war_ops.map(([n,t,r,v],i)=>column('family_war_ops',n,i+1,t,r,v)),
    ...overhaulSpecs.feud_tribute_escrow.map(([n,t,r,v],i)=>column('feud_tribute_escrow',n,i+1,t,r,v)),
    ...overhaulSpecs.heist_automation.map(([n,t,r,v],i)=>column('heist_automation',n,i+1,t,r,v)),
    ...overhaulSpecs.municipal_concessions.map(([n,t,r,v],i)=>column('municipal_concessions',n,i+1,t,r,v)),
    ...overhaulSpecs.port_rendezvous_offers.map(([n,t,r,v],i)=>column('port_rendezvous_offers',n,i+1,t,r,v)),
    ...overhaulSpecs.public_favors.map(([n,t,r,v],i)=>column('public_favors',n,i+1,t,r,v)),
    ...overhaulSpecs.soldier_guard_duties.map(([n,t,r,v],i)=>column('soldier_guard_duties',n,i+1,t,r,v)),
    column('businesses','torched_until',bizBase,'timestamp with time zone',false,null),
    column('businesses','torch_shield_until',bizBase+1,'timestamp with time zone',false,null),
    column('characters','crime_puzzle_revision',colAt('crime_puzzle_revision'),'bigint',true,'0'),
    column('characters','stim_used',colAt('stim_used'),'numeric',true,'0'),
    column('characters','stim_at',colAt('stim_at'),'timestamp with time zone',false,null),
    column('characters','jump_at',colAt('jump_at'),'timestamp with time zone',false,null),
    column('characters','getaway_car_id',colAt('getaway_car_id'),'text',false,null),
    column('characters','inside_tip_district',colAt('inside_tip_district'),'text',false,null),
    column('characters','inside_tip_until',colAt('inside_tip_until'),'timestamp with time zone',false,null),
    column('characters','will_business_kind',colAt('will_business_kind'),'text',false,null),
    column('characters','drill_sharp_until',colAt('drill_sharp_until'),'timestamp with time zone',false,null),
    column('characters','cellblock_until',colAt('cellblock_until'),'timestamp with time zone',false,null),
    column('characters','flashpoint_claimed_slot',colAt('flashpoint_claimed_slot'),'bigint',true,'0'),
    ...overhaulSpecs.commission_ordinance_votes.map(([n,t,r,v],i)=>column('commission_ordinance_votes',n,i+1,t,r,v)),
    column('crew_heist_members','committed_until',7,'timestamp with time zone',false,null),
    column('crew_heists','open_to_agents',8,'boolean',true,'false'),
    ...overhaulSpecs.gang_invites.map(([n,t,r,v],i)=>column('gang_invites',n,i+1,t,r,v)),
    column('gangs','open_join',39,'boolean',true,'true'),
    column('goods_market_liquidity','updated_at',6,'timestamp with time zone',true,'now()'),
    ...overhaulSpecs.omr_deposits.map(([n,t,r,v],i)=>column('omr_deposits',n,i+1,t,r,v)),
    column('searches','evaded',4,'boolean',true,'false'),
    column('searches','decoy_armed',5,'boolean',true,'false'),
    ...overhaulSpecs.syndicate_tribute.map(([n,t,r,v],i)=>column('syndicate_tribute',n,i+1,t,r,v)),
    ...overhaulSpecs.syndicate_warrants.map(([n,t,r,v],i)=>column('syndicate_warrants',n,i+1,t,r,v)),
    ...specs.map(([name,type,required,value],i)=>column('task_puzzles',name,i+1,type,required,value)),
  ].sort(colOrder);
  const constraints=[
    constraint('agent_retainers','agent_retainers_pkey','p','PRIMARY KEY (id)',['id'],flags),
    constraint('agent_wakeup_events','agent_wakeup_events_pkey','p','PRIMARY KEY (id)',['id'],flags),
    constraint('agent_webhooks','agent_webhooks_pkey','p','PRIMARY KEY (id)',['id'],flags),
    constraint('business_b2b_orders','business_b2b_orders_pkey','p','PRIMARY KEY (id)',['id'],flags),
    constraint('cash_auction_bids','cash_auction_bids_pkey','p','PRIMARY KEY (concession_id, account_id)',['concession_id','account_id'],flags),
    constraint('character_tactical_state','character_tactical_state_pkey','p','PRIMARY KEY (actor_id)',['actor_id'],flags),
    constraint('city_intel_claims','city_intel_claims_pkey','p','PRIMARY KEY (account_id, source_id)',['account_id','source_id'],flags),
    constraint('collateral_loan_requests','collateral_loan_requests_pkey','p','PRIMARY KEY (id)',['id'],flags),
    constraint('commission_ordinance_votes','commission_ordinance_votes_pkey','p','PRIMARY KEY (week, gang_id)',['week','gang_id'],flags),
    constraint('convoy_contracts','convoy_contracts_pkey','p','PRIMARY KEY (convoy_id)',['convoy_id'],flags),
    constraint('dynasty_heirlooms','dynasty_heirlooms_pkey','p','PRIMARY KEY (account_id)',['account_id'],flags),
    constraint('family_policies','family_policies_pkey','p','PRIMARY KEY (gang_id)',['gang_id'],flags),
    constraint('family_war_ops','family_war_ops_pkey','p','PRIMARY KEY (war_id)',['war_id'],flags),
    constraint('feud_tribute_escrow','feud_tribute_escrow_pkey','p','PRIMARY KEY (from_account, target_account)',['from_account','target_account'],flags),
    constraint('gang_invites','gang_invites_pkey','p','PRIMARY KEY (gang_id, character_id)',['gang_id','character_id'],flags),
    constraint('heist_automation','heist_automation_pkey','p','PRIMARY KEY (heist_id)',['heist_id'],flags),
    constraint('municipal_concessions','municipal_concessions_pkey','p','PRIMARY KEY (id)',['id'],flags),
    constraint('omr_deposits','omr_deposits_pkey','p','PRIMARY KEY (id)',['id'],flags),
    constraint('omr_deposits','omr_deposits_ref_key','u','UNIQUE (ref)',['ref'],flags),
    constraint('port_rendezvous_offers','port_rendezvous_offers_pkey','p','PRIMARY KEY (boat_id)',['boat_id'],flags),
    constraint('public_favors','public_favors_pkey','p','PRIMARY KEY (favor_id)',['favor_id'],flags),
    constraint('soldier_guard_duties','soldier_guard_duties_pkey','p','PRIMARY KEY (actor_id)',['actor_id'],flags),
    constraint('syndicate_tribute','syndicate_tribute_pkey','p','PRIMARY KEY (recruiter_account)',['recruiter_account'],flags),
    constraint('syndicate_warrants','syndicate_warrants_pkey','p','PRIMARY KEY (id)',['id'],flags),
    constraint('task_puzzles','task_puzzles_pkey','p','PRIMARY KEY (id)',['id'],flags),
    {...constraint('task_puzzles','task_puzzles_character_id_fkey','f','FOREIGN KEY (character_id) REFERENCES characters(id)',['character_id'],flags),match_type:'s',update_action:'a',delete_action:'a',referenced_schema:'$self',referenced_table:'characters',referenced_columns:['id']},
    constraint('task_puzzles','task_puzzles_version_check','c','CHECK (version >= 1)',['version'],flags),
    constraint('task_puzzles','task_puzzles_character_id_scope_target_id_context_key_key','u','UNIQUE (character_id, scope, target_id, context_key)',['character_id','scope','target_id','context_key'],flags)];
  if(version===18)for(const row of columns)if(row.not_null)constraints.push(constraint(row.table_name,`${row.table_name}_${row.column_name}_not_null`,'n',`NOT NULL ${row.column_name==='real'?'"real"':row.column_name}`,[row.column_name],flags));
  const idx=(table_name,name,keys,unique,primary)=>({table_name,name,definition:`CREATE ${unique?'UNIQUE ':''}INDEX ${name} ON $self.${table_name} USING btree (${keys})`,unique,primary,valid:true,ready:true,live:true,nulls_not_distinct:false,predicate:null});
  const indexes=[
    idx('account_persistent','ux_account_persistent_ref_code','ref_code',true,false),
    idx('accounts','ux_accounts_recovery_code_hash','recovery_code_hash',true,false),
    idx('agent_retainers','agent_retainers_pkey','id',true,true),
    idx('agent_retainers','ix_agent_retainers_status','status, created_at',false,false),
    idx('agent_wakeup_events','agent_wakeup_events_pkey','id',true,true),
    idx('agent_wakeup_events','ix_agent_wakeup_events_at','created_at, id',false,false),
    idx('agent_webhooks','agent_webhooks_pkey','id',true,true),
    idx('agent_webhooks','ix_agent_webhooks_account','account_id, active',false,false),
    idx('business_b2b_orders','business_b2b_orders_pkey','id',true,true),
    idx('cash_auction_bids','cash_auction_bids_pkey','concession_id, account_id',true,true),
    idx('character_tactical_state','character_tactical_state_pkey','actor_id',true,true),
    idx('city_intel_claims','city_intel_claims_pkey','account_id, source_id',true,true),
    idx('collateral_loan_requests','collateral_loan_requests_pkey','id',true,true),
    idx('commission_ordinance_votes','commission_ordinance_votes_pkey','week, gang_id',true,true),
    idx('convoy_contracts','convoy_contracts_pkey','convoy_id',true,true),
    idx('dynasty_heirlooms','dynasty_heirlooms_pkey','account_id',true,true),
    idx('family_policies','family_policies_pkey','gang_id',true,true),
    idx('family_war_ops','family_war_ops_pkey','war_id',true,true),
    idx('feud_tribute_escrow','feud_tribute_escrow_pkey','from_account, target_account',true,true),
    idx('gang_invites','gang_invites_pkey','gang_id, character_id',true,true),
    idx('heist_automation','heist_automation_pkey','heist_id',true,true),
    idx('municipal_concessions','municipal_concessions_pkey','id',true,true),
    idx('omr_deposits','omr_deposits_pkey','id',true,true),
    idx('omr_deposits','omr_deposits_ref_key','ref',true,false),
    idx('port_rendezvous_offers','port_rendezvous_offers_pkey','boat_id',true,true),
    idx('public_favors','public_favors_pkey','favor_id',true,true),
    idx('soldier_guard_duties','soldier_guard_duties_pkey','actor_id',true,true),
    idx('syndicate_tribute','syndicate_tribute_pkey','recruiter_account',true,true),
    idx('syndicate_warrants','ix_syndicate_warrants_creator','creator_account',false,false),
    idx('syndicate_warrants','syndicate_warrants_pkey','id',true,true),
    idx('task_puzzles','task_puzzles_pkey','id',true,true),
    idx('task_puzzles','task_puzzles_character_id_scope_target_id_context_key_key','character_id, scope, target_id, context_key',true,false),
    idx('task_puzzles','ix_task_puzzles_recent','character_id, issue_order DESC',false,false),
  ].sort(order);
  const relations=[
    {name:'agent_retainers',kind:'r',persistence:'p'},
    {name:'agent_wakeup_events',kind:'r',persistence:'p'},
    {name:'agent_webhooks',kind:'r',persistence:'p'},
    {name:'business_b2b_orders',kind:'r',persistence:'p'},
    {name:'cash_auction_bids',kind:'r',persistence:'p'},
    {name:'character_tactical_state',kind:'r',persistence:'p'},
    {name:'city_intel_claims',kind:'r',persistence:'p'},
    {name:'collateral_loan_requests',kind:'r',persistence:'p'},
    {name:'commission_ordinance_votes',kind:'r',persistence:'p'},
    {name:'convoy_contracts',kind:'r',persistence:'p'},
    {name:'dynasty_heirlooms',kind:'r',persistence:'p'},
    {name:'family_policies',kind:'r',persistence:'p'},
    {name:'family_war_ops',kind:'r',persistence:'p'},
    {name:'feud_tribute_escrow',kind:'r',persistence:'p'},
    {name:'gang_invites',kind:'r',persistence:'p'},
    {name:'heist_automation',kind:'r',persistence:'p'},
    {name:'municipal_concessions',kind:'r',persistence:'p'},
    {name:'omr_deposits',kind:'r',persistence:'p'},
    {name:'port_rendezvous_offers',kind:'r',persistence:'p'},
    {name:'public_favors',kind:'r',persistence:'p'},
    {name:'soldier_guard_duties',kind:'r',persistence:'p'},
    {name:'syndicate_tribute',kind:'r',persistence:'p'},
    {name:'syndicate_warrants',kind:'r',persistence:'p'},
    {name:'task_puzzles',kind:'r',persistence:'p'},
    {name:'task_puzzles_issue_order_seq',kind:'S',persistence:'p'},
  ];
  return {relations,columns,constraints:constraints.sort(order),indexes};
}
export function verifyTaskPuzzleSequenceMetadata(sequence){
  assert.equal(arguments.length,1);
  assert.deepEqual(sequence,{definition:[{name:'task_puzzles_issue_order_seq',type:'bigint',start:'1',increment:'1',minimum:'1',maximum:'9223372036854775807',cache:'1',cycle:false,owner_matches:true}],ownership:[{name:'task_puzzles_issue_order_seq',schema:'$self',table_name:'task_puzzles',column_name:'issue_order',dependency:'a'}],bindings:[{table_name:'task_puzzles',column_name:'issue_order',schema:'$self',sequence:'task_puzzles_issue_order_seq',dependency:'n'}]},'Exact BIGSERIAL sequence definition, owned column and nextval dependency');return true;
}
export function verifyTaskPuzzleCatalogDelta(metadata,version,profile,flags){
  assert.equal(arguments.length,4);shape(metadata,[...fields,'sequences']);
  const wanted=expected(version,profile,flags);
  for(const field of fields){assert(Array.isArray(metadata[field]));assert.deepEqual(metadata[field].filter(row=>isPuzzle(field,row)),wanted[field],`Every current puzzle ${field} field before comparison`);}
  assert.deepEqual(metadata.columns.filter(row=>row.table_name==='characters').map(({column_name,ordinal})=>({column_name,ordinal})),TASK_PUZZLE_CHARACTER_PROFILES[profile].map((column_name,i)=>({column_name,ordinal:i+1})),'Complete literal character profile; no generic ordinal normalization');
  verifyTaskPuzzleSequenceMetadata(metadata.sequences);return true;
}
export function taskPuzzleComparisonMetadata(metadata,version,profile,flags){
  verifyTaskPuzzleCatalogDelta(metadata,version,profile,flags);
  const extraOrdinals=TASK_PUZZLE_CHARACTER_PROFILES[profile].map((name,i)=>extraCharCols.has(name)?i+1:0).filter(Boolean);
  const shiftOrdinal=o=>o-extraOrdinals.filter(e=>e<o).length;
  const acctBase=['fresh','upgrade585'].includes(profile)?89:88;
  const acctOrdinals=[acctBase,acctBase+1,acctBase+2,acctBase+3,acctBase+4,acctBase+5,acctBase+6];
  const shiftAcct=o=>o-acctOrdinals.filter(e=>e<o).length;
  const accountsBase=['fresh','upgrade585'].includes(profile)?14:13;
  const accountsOrdinals=[accountsBase,accountsBase+1];
  const shiftAccounts=o=>o-accountsOrdinals.filter(e=>e<o).length;
  const bizBase=['fresh','upgrade585'].includes(profile)?19:18;
  const bizOrdinals=[bizBase,bizBase+1];
  const shiftBiz=o=>o-bizOrdinals.filter(e=>e<o).length;
  return Object.fromEntries(fields.map(field=>[field,metadata[field].filter(row=>!isPuzzle(field,row)).map(row=>field==='columns'&&row.table_name==='characters'?{...row,ordinal:shiftOrdinal(row.ordinal)}:field==='columns'&&row.table_name==='account_persistent'?{...row,ordinal:shiftAcct(row.ordinal)}:field==='columns'&&row.table_name==='accounts'?{...row,ordinal:shiftAccounts(row.ordinal)}:field==='columns'&&row.table_name==='businesses'?{...row,ordinal:shiftBiz(row.ordinal)}:row)]));
}
export function taskPuzzleComparisonConstraints(rows,version,includeNotNull,profile){
  assert(Array.isArray(rows));assert.equal(typeof includeNotNull,'boolean');
  const selected=rows.filter(row=>isPuzzle('constraints',row));
  assert.deepEqual(selected,expected(version,profile,false).constraints.filter(row=>includeNotNull||row.type!=='n').map(({table_name,name,definition})=>({table_name,name,definition})),'Exact current constraint view before historical comparison');
  return rows.filter(row=>!isPuzzle('constraints',row));
}
export function taskPuzzleCatalogProjection(reference,baseline,version,profile,flags){
  assert.equal(arguments.length,5);shape(baseline,fields);
  assert.deepEqual(taskPuzzleComparisonMetadata(reference,version,profile,flags),baseline,'Every retained585 field equals independently compiled reference');
  freeze(reference);freeze(baseline);
  return Object.freeze({reference,baseline,verify:metadata=>{verifyTaskPuzzleCatalogDelta(metadata,version,profile,flags);assert(isDeepStrictEqual(metadata,reference),'Complete current586 catalog');return true;},projectMetadata:metadata=>{const result=taskPuzzleComparisonMetadata(metadata,version,profile,flags);assert.deepEqual(result,baseline,'Every retained585 field remains exact');return result;},projectConstraints:rows=>taskPuzzleComparisonConstraints(rows,version,true,profile),sourceOnly:true,nativeAdmission:false,priorResultsTransferred:false});
}
export async function readTaskPuzzleSequenceMetadata(queryable){
  const definition=(await queryable.query(`SELECT c.relname::text AS name,format_type(s.seqtypid,NULL) AS type,
    s.seqstart::text AS start,s.seqincrement::text AS increment,s.seqmin::text AS minimum,s.seqmax::text AS maximum,s.seqcache::text AS cache,s.seqcycle AS cycle,
    c.relowner=t.relowner AS owner_matches FROM pg_sequence s JOIN pg_class c ON c.oid=s.seqrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_class t ON t.relnamespace=n.oid AND t.relname='task_puzzles' WHERE n.nspname=current_schema() AND c.relname='task_puzzles_issue_order_seq' ORDER BY c.relname`)).rows;
  const ownership=(await queryable.query(`SELECT s.relname::text AS name,CASE WHEN tn.nspname=current_schema() THEN '$self' ELSE tn.nspname END::text AS schema,
    t.relname::text AS table_name,a.attname::text AS column_name,d.deptype::text AS dependency
    FROM pg_class s JOIN pg_namespace n ON n.oid=s.relnamespace JOIN pg_depend d ON d.classid='pg_class'::regclass AND d.objid=s.oid AND d.refclassid='pg_class'::regclass
    JOIN pg_class t ON t.oid=d.refobjid JOIN pg_namespace tn ON tn.oid=t.relnamespace LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=d.refobjsubid
    WHERE n.nspname=current_schema() AND s.relname='task_puzzles_issue_order_seq' ORDER BY t.relname,a.attname,d.deptype`)).rows;
  const bindings=(await queryable.query(`SELECT t.relname::text AS table_name,a.attname::text AS column_name,CASE WHEN sn.nspname=current_schema() THEN '$self' ELSE sn.nspname END::text AS schema,
    s.relname::text AS sequence,d.deptype::text AS dependency FROM pg_attrdef ad JOIN pg_class t ON t.oid=ad.adrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=ad.adnum JOIN pg_depend d ON d.classid='pg_attrdef'::regclass AND d.objid=ad.oid AND d.refclassid='pg_class'::regclass
    JOIN pg_class s ON s.oid=d.refobjid AND s.relkind='S' JOIN pg_namespace sn ON sn.oid=s.relnamespace
    WHERE n.nspname=current_schema() AND t.relname='task_puzzles' ORDER BY a.attnum,sn.nspname,s.relname,d.deptype`)).rows;
  return {definition,ownership,bindings};
}

// Native reference compilation is separately admitted; no synthetic fixture grants execution.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import * as compiler from './commerce-deed-release-phase2-native-catalog.js';
import { questingCatalogProjection, questingCasinoCatalogProjection, QUESTING_CASINO_DDL_CONTROLS } from './questing-enterprise-catalog.js';
export async function readTaskPuzzleNativeMetadata(client){
  const metadata=await compiler.readCommerceReleasePhase2Metadata(client);
  const flags=(await client.query(`SELECT t.relname::text AS table_name,c.conname::text AS name,c.connoinherit AS no_inherit,c.conislocal AS is_local,c.coninhcount AS inheritance_count
    FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname=current_schema() ORDER BY t.relname,c.conname`)).rows;
  assert.equal(flags.length,metadata.constraints.length);
  return {...metadata,constraints:metadata.constraints.map((row,i)=>{assert.equal(flags[i].table_name,row.table_name);assert.equal(flags[i].name,row.name);shape(flags[i],['table_name','name','no_inherit','is_local','inheritance_count']);return {...row,no_inherit:flags[i].no_inherit,is_local:flags[i].is_local,inheritance_count:flags[i].inheritance_count};}),sequences:await readTaskPuzzleSequenceMetadata(client)};
}
export const TASK_PUZZLE_DDL_CONTROLS=Object.freeze([
  ...specs.flatMap(([name])=>[`ALTER TABLE task_puzzles DROP COLUMN ${name} CASCADE`,`ALTER TABLE task_puzzles ALTER COLUMN ${name} SET DEFAULT NULL`].filter((_,i)=>i===0||['issue_order','issued_at'].includes(name))),
  ...specs.filter(([, ,required])=>required).map(([name])=>`ALTER TABLE task_puzzles ALTER COLUMN ${name} DROP NOT NULL`).filter(ddl=>!ddl.includes('COLUMN id ')),
  'ALTER TABLE task_puzzles ALTER COLUMN consumed_at SET NOT NULL',
  'ALTER TABLE task_puzzles ALTER COLUMN scope TYPE varchar',
  'ALTER TABLE task_puzzles ADD COLUMN unknown TEXT',
  'ALTER TABLE characters DROP COLUMN crime_puzzle_revision',
  'ALTER TABLE characters ALTER COLUMN crime_puzzle_revision SET DEFAULT 1',
  'ALTER TABLE characters ALTER COLUMN crime_puzzle_revision DROP NOT NULL',
  'ALTER TABLE characters ALTER COLUMN crime_puzzle_revision TYPE integer',
  ...['task_puzzles_pkey','task_puzzles_character_id_fkey','task_puzzles_version_check','task_puzzles_character_id_scope_target_id_context_key_key'].map(name=>`ALTER TABLE task_puzzles DROP CONSTRAINT ${name}`),
  'ALTER TABLE task_puzzles ALTER CONSTRAINT task_puzzles_character_id_fkey DEFERRABLE',
  'DROP INDEX ix_task_puzzles_recent',
  'ALTER SEQUENCE task_puzzles_issue_order_seq OWNED BY NONE',
  'ALTER SEQUENCE task_puzzles_issue_order_seq INCREMENT BY 2',
  'ALTER SEQUENCE task_puzzles_issue_order_seq START WITH 2',
  'ALTER SEQUENCE task_puzzles_issue_order_seq MINVALUE 0',
  'ALTER SEQUENCE task_puzzles_issue_order_seq MAXVALUE 10000',
  'ALTER SEQUENCE task_puzzles_issue_order_seq CACHE 2',
  'ALTER SEQUENCE task_puzzles_issue_order_seq CYCLE',
  'ALTER SEQUENCE task_puzzles_issue_order_seq AS integer',
  'CREATE SEQUENCE unknown_sequence',
  'ALTER TABLE characters ALTER COLUMN generation SET DEFAULT 42',
]);
const questDdl=Object.freeze([
  ...['quest_workshop_mysteries','quest_workshop_plays','quest_reading_room'].map(table=>`ALTER TABLE ${table} ADD COLUMN unreviewed TEXT`),
  ...[['quest_workshop_mysteries','author_account_id'],['quest_workshop_plays','mystery_id'],['quest_workshop_plays','account_id'],['quest_reading_room','account_id']].map(([table,column])=>`ALTER TABLE ${table} DROP CONSTRAINT ${table}_${column}_fkey`),
  'ALTER TABLE quest_workshop_mysteries DROP CONSTRAINT quest_workshop_mysteries_status_check',
  'ALTER TABLE quest_workshop_plays DROP CONSTRAINT quest_workshop_plays_stars_check',
  'ALTER TABLE quest_workshop_mysteries ALTER COLUMN author_credit DROP NOT NULL',
  'ALTER TABLE quest_workshop_plays ALTER COLUMN attempts SET DEFAULT 42',
  'DROP INDEX ix_quest_workshop_author','DROP INDEX ix_quest_workshop_published',
]);
async function ownedCompile(pool,address,sources,inspect){
  const name='release_phase2_ref_'+crypto.randomBytes(8).toString('hex');let created=false,client,failure;
  try{
    assert.deepEqual((await pool.query('SELECT nspname FROM pg_namespace WHERE nspname=$1',[name])).rows,[]);
    await pool.query(`CREATE SCHEMA ${name}`);created=true;
    const url=new URL(address);url.searchParams.set('options',`-c search_path=${name} -c statement_timeout=30000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=30000`);
    client=new pg.Client({connectionString:url.href});await client.connect();
    const row=(await client.query("SELECT current_schema() AS schema,current_database() AS database,current_user AS role,current_setting('statement_timeout') AS timeout,current_setting('lock_timeout') AS lock_timeout,current_setting('idle_in_transaction_session_timeout') AS idle_timeout")).rows[0];
    assert.deepEqual(row,{schema:name,database:address.pathname.slice(1),role:address.username,timeout:'30s',lock_timeout:'5s',idle_timeout:'30s'});
    for(const source of sources)await client.query(source);
    const metadata=await readTaskPuzzleNativeMetadata(client);
    assert.deepEqual(metadata.relations.filter(row=>['r','p'].includes(row.kind)).map(row=>row.name).sort(),[...sources.at(-1).matchAll(/^CREATE TABLE IF NOT EXISTS (\w+)/gm)].map(row=>row[1]).sort(),'Complete actual source table inventory');
    if(inspect)await inspect(client,metadata);return metadata;
  }catch(error){failure=error;throw error;}
  finally{
    const failures=[];try{await client?.end();}catch(error){failures.push(error);}
    try{if(created){assert.equal((await pool.query('SELECT nspowner=current_user::regrole AS mine FROM pg_namespace WHERE nspname=$1',[name])).rows[0]?.mine,true);await pool.query(`DROP SCHEMA ${name} CASCADE`);assert.deepEqual((await pool.query('SELECT nspname FROM pg_namespace WHERE nspname=$1',[name])).rows,[]);}}catch(error){failures.push(error);}
    if(failures.length){if(!failure)throw new AggregateError(failures,'Owned current catalog cleanup failed');failure.cleanupFailures=failures.map(error=>error.message);}
  }
}
function onlyPrior(metadata){assert.deepEqual(metadata.sequences,{definition:[],ownership:[],bindings:[]},'Pinned585 contains no puzzle sequence or default');const {sequences,...prior}=metadata;return prior;}
export async function verifyTaskPuzzleNativeReferences(pool,endpoint,raw){
  assert.equal(arguments.length,3);return runTaskPuzzleNativeReferences(pool,endpoint,raw,'full-reference-proof');
}
export async function compileTaskPuzzleCallerReferences(pool,endpoint,raw){
  assert.equal(arguments.length,3);return runTaskPuzzleNativeReferences(pool,endpoint,raw,'caller-reference-comparison');
}
async function runTaskPuzzleNativeReferences(pool,endpoint,raw,operation){
  assert.equal(arguments.length,4);assert(['full-reference-proof','caller-reference-comparison'].includes(operation));
  assert.equal(process.execArgv.length,0);assert.equal(process.argv.length,3);
  const caller=path.resolve(process.argv[1]),enterprise=caller===path.join(root,'test','enterprise-release-phase2-migration-catalog.js'),phase2=caller===path.join(root,'test','phase2-postgres.js'),director=caller===path.join(root,'test','director-migration.js');
  assert(enterprise||phase2||director,'Only real canonical native callers');assert(phase2?['--definitions','--lots'].includes(process.argv[2]):process.argv[2]==='--postgres');
  if(operation==='caller-reference-comparison')assert(!enterprise,'Only live Phase2 and Director reference callers');
  const source=taskPuzzleCatalogSource(raw),physical=fs.readFileSync(path.join(root,'schema.sql'),'utf8');assert.equal(source.current,physical.replaceAll('\r\n','\n'),'Complete raw physical586 input');
  const address=new URL(endpoint);
  assert(['postgres:','postgresql:'].includes(address.protocol)&&address.hostname==='127.0.0.1'&&!address.search&&!address.hash);
  const local=['35439','35449'].includes(address.port)&&address.username==='pilot_runner'&&!address.password;
  assert(local||address.port==='5432'&&address.username==='postgres'&&address.password==='pgcheck');
  if(enterprise){assert.match(address.pathname,/^\/enterprise_native_catalog_test_[a-f0-9]{12}$/);assert.equal(new URL(process.env.ENTERPRISE_NATIVE_CATALOG_TEST_DATABASE_URL).href,address.href);}
  else assert(['/omerta_check','/omerta_query'].includes(address.pathname));
  const backend=(await pool.query("SELECT current_user AS role,current_database() AS database,current_schema() AS schema,current_setting('server_version') AS version,current_setting('data_directory') AS directory,(SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname=current_database()) AS owner")).rows[0];
  assert.equal(backend.role,address.username);assert.equal(backend.owner,address.username);assert.equal('/'+backend.database,address.pathname);assert.match(backend.version,local?/^18\.4\b/:/^(?:16\b|18\.4\b)/);
  if(local)assert.equal(backend.directory.replaceAll('\\','/').toLowerCase(),{'35439':'c:/users/jorge/appdata/local/temp/omerta-economy-oct15-pg184','35449':'c:/users/jorge/appdata/local/temp/omerta-employment-pg184-proof'}[address.port]);
  if(enterprise)assert.equal(backend.schema,'public');else if(director)assert.match(backend.schema,/^director_migration_[a-f0-9]{16}$/);else{assert.match(backend.schema,/^p2_definitions_[a-f0-9]{32}$/);assert.equal(backend.schema,process.env.P2_TEST_SCHEMA);assert.equal(process.env.P2_TEST_CHILD,process.argv[2]==='--definitions'?'upgrade':'lots-catalog');}
  const version=Number(backend.version.split('.')[0]);
  const baseline=onlyPrior(await ownedCompile(pool,address,[source.predecessor]));
  const questBaseline=onlyPrior(await ownedCompile(pool,address,[source.quest.baseline]));
  const archivedBaseline=onlyPrior(await ownedCompile(pool,address,[source.quest.archivedBaseline]));
  const priorQuest=questingCatalogProjection(baseline,questBaseline,version);
  assert.deepEqual(questingCasinoCatalogProjection(questBaseline,version,'fresh',true),archivedBaseline);
  let puzzleDdlCausal=0,questDdlCausal=0,casinoDdlCausal=0,idempotent=0;
  const inspect=profile=>async(client,metadata)=>{
    const proof=taskPuzzleCatalogProjection(metadata,baseline,version,profile,true);
    if(operation==='full-reference-proof'){
    for(const [group,ddls]of [['puzzle',TASK_PUZZLE_DDL_CONTROLS],['quest',questDdl],['casino',QUESTING_CASINO_DDL_CONTROLS]])for(const ddl of ddls){
      await client.query('BEGIN');try{await client.query(ddl);await assert.rejects(async()=>proof.verify(await readTaskPuzzleNativeMetadata(client)),error=>error?.code==='ERR_ASSERTION');if(group==='puzzle')puzzleDdlCausal++;else if(group==='quest')questDdlCausal++;else casinoDdlCausal++;}finally{await client.query('ROLLBACK');}
      proof.verify(await readTaskPuzzleNativeMetadata(client));
    }
    }
    await client.query(source.current);proof.verify(await readTaskPuzzleNativeMetadata(client));idempotent++;
  };
  const current=await ownedCompile(pool,address,[source.current],inspect('fresh'));
  const upgraded=await ownedCompile(pool,address,[source.predecessor,source.current],inspect('upgrade585'));
  const freshProof=taskPuzzleCatalogProjection(current,baseline,version,'fresh',true),upgradeProof=taskPuzzleCatalogProjection(upgraded,baseline,version,'upgrade585',true);
  assert.deepEqual(freshProof.projectMetadata(current),upgradeProof.projectMetadata(upgraded),'Both independently validated profiles retain every585 field');
  priorQuest.verify(baseline);
  if(operation==='caller-reference-comparison')return freeze({current,upgraded,baseline,questBaseline,archivedBaseline,actualTables:TASK_PUZZLE_ACTUAL_TABLES,baselineTables:585,version,idempotent,priorQuestCausal:priorQuest.causal,native:true,priorResultsTransferred:false,
    scope:'independent-positive-current586-references',referenceDdl:{status:'not-run',owner:'test/enterprise-release-phase2-migration-catalog.js --postgres'}});
  return freeze({current,upgraded,baseline,questBaseline,archivedBaseline,actualTables:TASK_PUZZLE_ACTUAL_TABLES,baselineTables:585,version,puzzleDdlCausal,questDdlCausal,casinoDdlCausal,idempotent,priorQuestCausal:priorQuest.causal,native:true,priorResultsTransferred:false});
}
