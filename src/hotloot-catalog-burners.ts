import type { DomainValue } from './types.ts';

type Tier = 'common' | 'uncommon' | 'rare' | 'epic';
type Cat = 'spirit' | 'cigar' | 'document' | 'tech' | 'tool' | 'heirloom';
type Profile = 'instant' | 'muscle_loud' | 'speed_jail' | 'cunning_crate' | 'cunning_heat' | 'cunning_rep' | 'crew_rep' | 'crew_crate' | 'crew_heat';
type BurnerTuple = readonly [string, string, Tier, Cat, number, Profile];

const TIER_BURNER: Record<Tier, { durMs: number; durLbl: string; jobs: number | null; stat: number; cool: number; nerve: number; loud: number; crime: number; heat: number; jail: number; crate: number; rep: number }> = {
  common:   { durMs: 20 * 60 * 1000, durLbl: '20m', jobs: 4,    stat: 5,  cool: 12, nerve: 2, loud: 0.04, crime: 0.06, heat: 0.76, jail: 0.84, crate: 1.14, rep: 1.08 },
  uncommon: { durMs: 30 * 60 * 1000, durLbl: '30m', jobs: 5,    stat: 7,  cool: 18, nerve: 3, loud: 0.06, crime: 0.08, heat: 0.72, jail: 0.80, crate: 1.18, rep: 1.12 },
  rare:     { durMs: 45 * 60 * 1000, durLbl: '45m', jobs: 6,    stat: 11, cool: 26, nerve: 4, loud: 0.09, crime: 0.11, heat: 0.66, jail: 0.74, crate: 1.22, rep: 1.16 },
  epic:     { durMs: 60 * 60 * 1000, durLbl: '60m', jobs: null, stat: 18, cool: 38, nerve: 5, loud: 0.13, crime: 0.15, heat: 0.60, jail: 0.66, crate: 1.26, rep: 1.22 },
};

function buildBurner([id, name, tier, category, minLvl, profile]: BurnerTuple): DomainValue {
  const b = TIER_BURNER[tier];
  const crew = profile.startsWith('crew_');
  if (profile === 'instant') {
    const fx = Object.freeze({ cool: b.cool, nerve: b.nerve });
    return Object.freeze({
      id, name, tier, kind: 'burner', category, minLvl,
      durationMs: 0, jobs: null, crew: false, fx,
      desc: `Instant burner: -${b.cool} heat & +${b.nerve} nerve.`,
    });
  }

  let fx: Record<string, number> = {};
  let desc = '';
  let jobs: number | null = null;

  if (profile === 'muscle_loud') {
    jobs = b.jobs;
    fx = { muscle: b.stat, loudSuccessBonus: b.loud };
    desc = `${jobs ? `Next ${jobs} jobs (${b.durLbl})` : `${b.durLbl} burner`}: +${b.stat} Muscle & +${Math.round(b.loud * 100)}% Go Loud odds.`;
  } else if (profile === 'speed_jail') {
    jobs = b.jobs;
    fx = { speed: b.stat, jailMult: b.jail };
    desc = `${jobs ? `Next ${jobs} jobs (${b.durLbl})` : `${b.durLbl} burner`}: +${b.stat} Speed & -${Math.round((1 - b.jail) * 100)}% jail time.`;
  } else if (profile === 'cunning_crate') {
    fx = { cunning: b.stat, crateMult: b.crate };
    desc = `${b.durLbl} burner: +${b.stat} Cunning & +${Math.round((b.crate - 1) * 100)}% crate odds.`;
  } else if (profile === 'cunning_heat') {
    jobs = b.jobs;
    fx = { cunning: b.stat, heatMult: b.heat };
    desc = `${jobs ? `Next ${jobs} jobs (${b.durLbl})` : `${b.durLbl} burner`}: +${b.stat} Cunning & -${Math.round((1 - b.heat) * 100)}% heat.`;
  } else if (profile === 'cunning_rep') {
    fx = { cunning: b.stat, repMult: b.rep };
    desc = `${b.durLbl} burner: +${b.stat} Cunning & +${Math.round((b.rep - 1) * 100)}% respect.`;
  } else if (profile === 'crew_rep') {
    fx = { crimeSuccessBonus: b.crime, repMult: b.rep };
    desc = `Crew burner (${b.durLbl}): +${Math.round(b.crime * 100)}% crime odds & +${Math.round((b.rep - 1) * 100)}% respect for your family/crew.`;
  } else if (profile === 'crew_crate') {
    fx = { crimeSuccessBonus: b.crime, crateMult: b.crate };
    desc = `Crew burner (${b.durLbl}): +${Math.round(b.crime * 100)}% crime odds & +${Math.round((b.crate - 1) * 100)}% crate odds for your family/crew.`;
  } else {
    fx = { crimeSuccessBonus: b.crime, heatMult: b.heat };
    desc = `Crew burner (${b.durLbl}): +${Math.round(b.crime * 100)}% crime odds & -${Math.round((1 - b.heat) * 100)}% heat for your family/crew.`;
  }

  return Object.freeze({
    id, name, tier, kind: 'burner', category, minLvl,
    durationMs: b.durMs, jobs, crew, fx: Object.freeze(fx), desc,
  });
}

const SPIRIT_BURNERS: readonly BurnerTuple[] = [
  // Common Spirits, Aperitifs & Coffee
  ['hl_jimbeam_white', 'Jim Beam White Label Hip Flask', 'common', 'spirit', 1, 'muscle_loud'],
  ['hl_evan_williams', 'Evan Williams Bottled-in-Bond Pint', 'common', 'spirit', 1, 'instant'],
  ['hl_old_overholt', 'Old Overholt Straight Rye Miniature', 'common', 'spirit', 2, 'muscle_loud'],
  ['hl_rittenhouse_rye', 'Rittenhouse 100-Proof Rye Dram', 'common', 'spirit', 3, 'muscle_loud'],
  ['hl_fernet_branca', 'Fernet-Branca Bitter Digestif Shot', 'common', 'spirit', 3, 'instant'],
  ['hl_campari_soda', 'Campari Soda 1932 Cone Bottle', 'common', 'spirit', 4, 'cunning_heat'],
  ['hl_aperol_spritz', 'Aperol Barbieri Padua Aperitivo', 'common', 'spirit', 4, 'cunning_rep'],
  ['hl_jameson_irish', 'Jameson Triple-Distilled Pocket Pint', 'common', 'spirit', 5, 'instant'],
  ['hl_bushmills_blk', 'Bushmills Black Bush Flask', 'common', 'spirit', 6, 'muscle_loud'],
  ['hl_beefeater_gin', 'Beefeater London Dry Gin Mini', 'common', 'spirit', 6, 'cunning_heat'],
  ['hl_tanqueray_no10', 'Tanqueray No. Ten Martini Flask', 'common', 'spirit', 7, 'cunning_rep'],
  ['hl_hendricks_gin', "Hendrick's Scottish Cucumber Gin", 'common', 'spirit', 8, 'cunning_crate'],
  ['hl_stolichnaya_elit', 'Stolichnaya Red Label Pocket Shot', 'common', 'spirit', 8, 'speed_jail'],
  ['hl_bacardi_1909', 'Bacardí Superior Cuba-Era Rum', 'common', 'spirit', 9, 'speed_jail'],
  ['hl_goslings_blk', "Gosling's Black Seal Dark Rum", 'common', 'spirit', 10, 'muscle_loud'],
  ['hl_lavazza_crema', 'Lavazza Espresso Bar Double Pull', 'common', 'spirit', 2, 'speed_jail'],
  ['hl_illy_ristretto', 'illy Classico Tin Ristretto Shot', 'common', 'spirit', 4, 'speed_jail'],
  ['hl_cafe_bustelo', 'Café Bustelo Cafecito Demitasse', 'common', 'spirit', 6, 'speed_jail'],
  ['hl_cynar_artichoke', 'Cynar 70-Proof Artichoke Amaro', 'common', 'spirit', 11, 'instant'],
  ['hl_amaro_montenegro', 'Amaro Montenegro Bologna Pour', 'common', 'spirit', 12, 'cunning_heat'],
  ['hl_luxardo_maras', 'Luxardo Maraschino Straw-Wrapped', 'common', 'spirit', 14, 'cunning_rep'],
  ['hl_sambuca_molinari', 'Molinari Sambuca Extra Three-Bean', 'common', 'spirit', 15, 'instant'],

  // Uncommon Spirits, Whiskeys & Wines
  ['hl_bulleit_10', 'Bulleit 10-Year Straight Bourbon', 'uncommon', 'spirit', 2, 'muscle_loud'],
  ['hl_knobcreek_12', 'Knob Creek 12-Year Small Batch', 'uncommon', 'spirit', 4, 'muscle_loud'],
  ['hl_wildturkey_rare', 'Wild Turkey Rare Breed Barrel Proof', 'uncommon', 'spirit', 6, 'muscle_loud'],
  ['hl_bookers_batch', "Booker's Uncut Small Batch Pour", 'uncommon', 'spirit', 8, 'muscle_loud'],
  ['hl_eagle_rare10', 'Eagle Rare 10-Year Single Barrel', 'uncommon', 'spirit', 10, 'cunning_rep'],
  ['hl_eh_taylor', 'Colonel E.H. Taylor Small Batch', 'uncommon', 'spirit', 12, 'cunning_rep'],
  ['hl_michters_rye', "Michter's US*1 Barrel Strength Rye", 'uncommon', 'spirit', 14, 'muscle_loud'],
  ['hl_oban_14', 'Oban 14 West Highland Single Malt', 'uncommon', 'spirit', 6, 'cunning_heat'],
  ['hl_talisker_18', 'Talisker 18 Isle of Skye Dram', 'uncommon', 'spirit', 10, 'muscle_loud'],
  ['hl_ardbeg_uigeadail', 'Ardbeg Uigeadail Peated Cask', 'uncommon', 'spirit', 12, 'muscle_loud'],
  ['hl_laphroaig_10cs', 'Laphroaig 10 Cask Strength Islay', 'uncommon', 'spirit', 14, 'instant'],
  ['hl_balvenie_14', 'The Balvenie 14 Caribbean Cask', 'uncommon', 'spirit', 16, 'cunning_crate'],
  ['hl_macallan_12sherry', 'Macallan 12 Double-Cask Sherry', 'uncommon', 'spirit', 18, 'cunning_rep'],
  ['hl_redbreast_15', 'Redbreast 15 Single Pot Still', 'uncommon', 'spirit', 20, 'cunning_rep'],
  ['hl_carpano_antica', 'Carpano Antica Formula Vermouth', 'uncommon', 'spirit', 8, 'cunning_heat'],
  ['hl_chartreuse_green', 'Chartreuse Green 110-Proof Elixir', 'uncommon', 'spirit', 12, 'speed_jail'],
  ['hl_chartreuse_yellow', 'Chartreuse Yellow Monastic Pour', 'uncommon', 'spirit', 16, 'cunning_heat'],
  ['hl_hennessy_vsop', 'Hennessy V.S.O.P Privilège Flask', 'uncommon', 'spirit', 10, 'crew_rep'],
  ['hl_remy_1738', 'Rémy Martin 1738 Accord Royal', 'uncommon', 'spirit', 14, 'crew_rep'],
  ['hl_courvoisier_vsop', 'Courvoisier V.S.O.P Fine Champagne', 'uncommon', 'spirit', 18, 'crew_heat'],
  ['hl_zacapa_23', 'Ron Zacapa Centenario Solera 23', 'uncommon', 'spirit', 20, 'crew_crate'],
  ['hl_diplomatico_res', 'Diplomático Reserva Exclusiva Rum', 'uncommon', 'spirit', 22, 'speed_jail'],
  ['hl_fortaleza_anejo', 'Tequila Fortaleza Añejo Tahona', 'uncommon', 'spirit', 24, 'muscle_loud'],
  ['hl_veuve_yellow', 'Veuve Clicquot Yellow Label Brut', 'uncommon', 'spirit', 16, 'crew_rep'],
  ['hl_bollinger_spec', 'Bollinger Special Cuvée Brut', 'uncommon', 'spirit', 22, 'crew_heat'],
  ['hl_barolo_monf', 'Giacomo Conterno Barolo Classico', 'uncommon', 'spirit', 26, 'cunning_rep'],
  ['hl_jamaica_bluemtn', 'Jamaica Blue Mountain Pour-Over', 'uncommon', 'spirit', 14, 'speed_jail'],

  // Rare Fine Spirits, Vintage Champagnes & Grand Cru Wines
  ['hl_hennessy_xo', 'Hennessy X.O Extra Old Decanter', 'rare', 'spirit', 10, 'crew_rep'],
  ['hl_martell_cordon', 'Martell Cordon Bleu Classic', 'rare', 'spirit', 12, 'crew_heat'],
  ['hl_jw_blue', 'Johnnie Walker Blue Label Blend', 'rare', 'spirit', 14, 'crew_rep'],
  ['hl_glengoyne_21', 'Glengoyne 21 Sherry Cask Malt', 'rare', 'spirit', 16, 'cunning_rep'],
  ['hl_glenmorangie_sig', 'Glenmorangie Signet Roasted Malt', 'rare', 'spirit', 18, 'cunning_crate'],
  ['hl_springbank_21', 'Springbank 21 Campbeltown Malt', 'rare', 'spirit', 20, 'cunning_heat'],
  ['hl_balvenie_21', 'The Balvenie 21 PortWood Finish', 'rare', 'spirit', 22, 'cunning_rep'],
  ['hl_laphroaig_25', 'Laphroaig 25 Cask Strength Islay', 'rare', 'spirit', 24, 'muscle_loud'],
  ['hl_yamazaki_18', 'Suntory Yamazaki 18 Mizunara', 'rare', 'spirit', 26, 'cunning_rep'],
  ['hl_hibiki_21', 'Suntory Hibiki 21 Harmony Blend', 'rare', 'spirit', 28, 'crew_rep'],
  ['hl_hakushu_18', 'Suntory Hakushu 18 Forest Malt', 'rare', 'spirit', 30, 'cunning_heat'],
  ['hl_george_stagg', 'George T. Stagg Antique Collection', 'rare', 'spirit', 18, 'muscle_loud'],
  ['hl_wl_weller', 'William Larue Weller Barrel Proof', 'rare', 'spirit', 22, 'muscle_loud'],
  ['hl_sazerac_18', 'Sazerac 18-Year Straight Rye', 'rare', 'spirit', 26, 'cunning_heat'],
  ['hl_whistlepig_hog', 'WhistlePig The Boss Hog X Rye', 'rare', 'spirit', 32, 'muscle_loud'],
  ['hl_donjulio_1942', 'Don Julio 1942 Añejo Tall Bottle', 'rare', 'spirit', 16, 'crew_rep'],
  ['hl_patron_burdeos', 'Patrón Gran Burdeos Crystal', 'rare', 'spirit', 24, 'crew_crate'],
  ['hl_appleton_21', 'Appleton Estate 21 Nassau Valley', 'rare', 'spirit', 20, 'speed_jail'],
  ['hl_zacapa_xo', 'Ron Zacapa XO Cognac-Cask Rum', 'rare', 'spirit', 22, 'cunning_crate'],
  ['hl_chartreuse_vep', 'Chartreuse V.E.P. Wax-Sealed Green', 'rare', 'spirit', 28, 'instant'],
  ['hl_pernod_1900', 'Pernod Fils 1900 Pre-Ban Absinthe', 'rare', 'spirit', 34, 'speed_jail'],
  ['hl_cristal_roederer', 'Louis Roederer Cristal Brut 2008', 'rare', 'spirit', 24, 'crew_rep'],
  ['hl_veuve_grande', 'Veuve Clicquot La Grande Dame', 'rare', 'spirit', 20, 'crew_heat'],
  ['hl_bollinger_rd', 'Bollinger R.D. Extra Brut 2007', 'rare', 'spirit', 28, 'crew_crate'],
  ['hl_opus_one', 'Opus One Napa Valley 2013', 'rare', 'spirit', 18, 'cunning_rep'],
  ['hl_sassicaia', 'Tenuta San Guido Sassicaia 2016', 'rare', 'spirit', 22, 'cunning_heat'],
  ['hl_tignanello', 'Antinori Tignanello Super Tuscan', 'rare', 'spirit', 16, 'cunning_rep'],
  ['hl_penfolds_grange', 'Penfolds Grange Bin 95 Shiraz', 'rare', 'spirit', 26, 'muscle_loud'],
  ['hl_kopi_luwak', 'Wild Sumatra Kopi Luwak Espresso', 'rare', 'spirit', 20, 'speed_jail'],

  // Epic Ultra-Rare Spirits, First-Growth Bordeaux & Prestige Cuvées
  ['hl_hennessy_paradis', 'Hennessy Paradis Imperial Crystal', 'epic', 'spirit', 20, 'crew_rep'],
  ['hl_richard_hennessy', 'Richard Hennessy Baccarat Carafe', 'epic', 'spirit', 36, 'crew_crate'],
  ['hl_courvoisier_init', 'Courvoisier Initiale Extra Decanter', 'epic', 'spirit', 24, 'crew_heat'],
  ['hl_lagavulin_25', 'Lagavulin 25 Bicentenary Sherry', 'epic', 'spirit', 28, 'muscle_loud'],
  ['hl_dalmore_king', 'The Dalmore King Alexander III', 'epic', 'spirit', 22, 'cunning_rep'],
  ['hl_dalmore_constell', 'The Dalmore 1966 Constellation', 'epic', 'spirit', 48, 'crew_rep'],
  ['hl_macallan_30', 'Macallan 30-Year Sherry Oak Blue', 'epic', 'spirit', 44, 'crew_rep'],
  ['hl_yamazaki_25', 'Suntory Yamazaki 25 Single Malt', 'epic', 'spirit', 50, 'crew_heat'],
  ['hl_karuizawa_1965', 'Karuizawa 1965 Ghost Distillery Cask', 'epic', 'spirit', 62, 'muscle_loud'],
  ['hl_woodford_bacc', 'Woodford Reserve Baccarat Edition', 'epic', 'spirit', 30, 'cunning_rep'],
  ['hl_clase_azul_ultra', 'Clase Azul Ultra Platinum Decanter', 'epic', 'spirit', 34, 'crew_crate'],
  ['hl_dom_p2', 'Dom Pérignon P2 Plénitude 2002', 'epic', 'spirit', 26, 'crew_rep'],
  ['hl_salon_mesnil', 'Salon Le Mesnil Blanc de Blancs 1996', 'epic', 'spirit', 38, 'crew_heat'],
  ['hl_margaux_82', 'Château Margaux 1982 First Growth', 'epic', 'spirit', 32, 'crew_rep'],
  ['hl_lafite_82', 'Château Lafite Rothschild 1982', 'epic', 'spirit', 40, 'crew_heat'],
  ['hl_petrus_90', 'Château Pétrus 1990 Pomerol', 'epic', 'spirit', 46, 'crew_crate'],
  ['hl_romanee_conti', 'Domaine de la Romanée-Conti 1990', 'epic', 'spirit', 60, 'crew_rep'],
  ['hl_screaming_eagle', 'Screaming Eagle 1992 Oakville Cab', 'epic', 'spirit', 54, 'crew_rep'],
  ['hl_yquem_1967', "Château d'Yquem 1967 Sauternes", 'epic', 'spirit', 58, 'instant'],
  ['hl_black_bowmore', 'Black Bowmore 1964 First Edition', 'epic', 'spirit', 66, 'muscle_loud'],
];

const CIGAR_BURNERS: readonly BurnerTuple[] = [
  // Common Cigars & Street Smokes
  ['hl_chesterfield_king', 'Chesterfield Unfiltered Soft Pack', 'common', 'cigar', 1, 'instant'],
  ['hl_camel_unfilt', 'Camel Unfiltered Turkish Blend', 'common', 'cigar', 2, 'cunning_heat'],
  ['hl_gitanes_brunes', 'Gitanes Brunes French Caporal', 'common', 'cigar', 3, 'cunning_heat'],
  ['hl_gauloises_bleues', 'Gauloises Bleues Classic Pack', 'common', 'cigar', 4, 'instant'],
  ['hl_sob_cocktail', 'Sobranie Black Russian Gold-Tip', 'common', 'cigar', 6, 'cunning_rep'],
  ['hl_toscano_classico', 'Toscano Classico Fire-Cured Cheroot', 'common', 'cigar', 7, 'muscle_loud'],
  ['hl_backwoods_sweet', 'Backwoods Original Rustic Pack', 'common', 'cigar', 8, 'speed_jail'],
  ['hl_romeo_mini', 'Romeo y Julieta Puritos Tin', 'common', 'cigar', 10, 'cunning_rep'],
  ['hl_cohiba_club', 'Cohiba Club 20-Count Pocket Tin', 'common', 'cigar', 12, 'cunning_heat'],
  ['hl_partagas_chico', 'Partagás Chicos Havana Pocket Tin', 'common', 'cigar', 14, 'muscle_loud'],
  ['hl_xikar_xi1', 'Xikar Xi1 Teardrop Guillotine Cut', 'common', 'cigar', 9, 'cunning_crate'],
  ['hl_ronson_varaflame', 'Ronson Varaflame Premier Spark', 'common', 'cigar', 11, 'instant'],

  // Uncommon Cuban & New-World Cigars
  ['hl_montecristo_no4', 'Montecristo No. 4 Petit Corona', 'uncommon', 'cigar', 2, 'cunning_rep'],
  ['hl_montecristo_edm', 'Montecristo Edmundo Robusto', 'uncommon', 'cigar', 6, 'cunning_heat'],
  ['hl_partagas_shorts', 'Partagás Shorts Havana Minuto', 'uncommon', 'cigar', 8, 'muscle_loud'],
  ['hl_hoyo_epicure2', 'Hoyo de Monterrey Epicure No. 2', 'uncommon', 'cigar', 10, 'cunning_heat'],
  ['hl_hupmann_mag46', 'H. Upmann Magnum 46 Tubo', 'uncommon', 'cigar', 12, 'cunning_rep'],
  ['hl_bolivar_bf', 'Bolívar Belicosos Finos Havana', 'uncommon', 'cigar', 14, 'muscle_loud'],
  ['hl_ramon_allones', 'Ramon Allones Specially Selected', 'uncommon', 'cigar', 16, 'crew_heat'],
  ['hl_punch_punch', 'Punch Punch Royal Coronation', 'uncommon', 'cigar', 18, 'muscle_loud'],
  ['hl_oliva_melanio', 'Oliva Serie V Melanio Figurado', 'uncommon', 'cigar', 10, 'cunning_rep'],
  ['hl_myfather_bijou', 'My Father Le Bijou 1922 Torpedo', 'uncommon', 'cigar', 14, 'muscle_loud'],
  ['hl_liga_privada9', 'Drew Estate Liga Privada No. 9', 'uncommon', 'cigar', 18, 'cunning_heat'],
  ['hl_ashton_vsg', 'Ashton VSG Sorcerer Churchill', 'uncommon', 'cigar', 20, 'cunning_rep'],
  ['hl_plasencia_alma', 'Plasencia Alma Fuerte Sixto II', 'uncommon', 'cigar', 22, 'muscle_loud'],
  ['hl_padron_1964', 'Padrón 1964 Anniversary Maduro', 'uncommon', 'cigar', 24, 'crew_rep'],
  ['hl_peterson_pipe', 'Peterson System Standard 314 Pipe', 'uncommon', 'cigar', 16, 'instant'],
  ['hl_savinelli_auto', 'Savinelli Autograph Freehand Pipe', 'uncommon', 'cigar', 22, 'cunning_heat'],

  // Rare Prestige Cigars & Humidors
  ['hl_cohiba_robusto', 'Cohiba Robusto Havana Cabinet', 'rare', 'cigar', 10, 'crew_rep'],
  ['hl_cohiba_esplend', 'Cohiba Espléndidos Churchill Box', 'rare', 'cigar', 14, 'crew_rep'],
  ['hl_cohiba_lancero', 'Cohiba Lanceros Laguito No. 1', 'rare', 'cigar', 18, 'cunning_heat'],
  ['hl_partagas_lusit', 'Partagás Lusitanias 50-Cab', 'rare', 'cigar', 20, 'crew_crate'],
  ['hl_hupmann_winston', 'H. Upmann Sir Winston Gran Reserva', 'rare', 'cigar', 24, 'crew_heat'],
  ['hl_punch_dc', 'Punch Double Corona Prominente', 'rare', 'cigar', 22, 'muscle_loud'],
  ['hl_trinidad_fund', 'Trinidad Fundadores Diplomatic Box', 'rare', 'cigar', 26, 'crew_rep'],
  ['hl_trinidad_vigia', 'Trinidad Vigía Havana Cabinet', 'rare', 'cigar', 20, 'cunning_rep'],
  ['hl_vegas_robaina', 'Vegas Robaina Unicos Pirámide', 'rare', 'cigar', 18, 'cunning_heat'],
  ['hl_opusx_perfecx', 'Arturo Fuente OpusX PerfecXion X', 'rare', 'cigar', 22, 'muscle_loud'],
  ['hl_padron_1926', 'Padrón 1926 Serie No. 9 Natural', 'rare', 'cigar', 26, 'crew_rep'],
  ['hl_davidoff_no2', 'Davidoff Signature No. 2 Panetela', 'rare', 'cigar', 16, 'cunning_heat'],
  ['hl_davidoff_church', 'Davidoff Winston Churchill Late Hour', 'rare', 'cigar', 28, 'cunning_rep'],
  ['hl_castello_pipe', 'Castello Sea Rock Cantù Briar Pipe', 'rare', 'cigar', 30, 'instant'],
  ['hl_dunhill_rollagas', 'Dunhill Rollagas 18k Barley Lighter', 'rare', 'cigar', 24, 'cunning_heat'],

  // Epic Collector Humidors & Vintage Havana Cabinets
  ['hl_cohiba_behike52', 'Cohiba Behike BHK 52 First-Release', 'epic', 'cigar', 24, 'crew_rep'],
  ['hl_cohiba_behike54', 'Cohiba Behike BHK 54 Lacquer Box', 'epic', 'cigar', 32, 'crew_heat'],
  ['hl_cohiba_talisman', 'Cohiba Talismán Edición Limitada', 'epic', 'cigar', 40, 'crew_crate'],
  ['hl_davidoff_dom80', 'Davidoff Dom Pérignon 1980 Havana', 'epic', 'cigar', 48, 'crew_rep'],
  ['hl_dunhill_estupend', 'Dunhill Estupendos 1985 Havana Box', 'epic', 'cigar', 54, 'crew_heat'],
  ['hl_elie_bleu_hum', 'Elie Bleu Medallion 110-Cigar Humidor', 'epic', 'cigar', 42, 'crew_crate'],
  ['hl_davidoff_macassar', 'Davidoff Ambassador Macassar Humidor', 'epic', 'cigar', 50, 'crew_rep'],
  ['hl_opusx_forbidden', 'Arturo Fuente ForbiddenX 13 Cabinet', 'epic', 'cigar', 46, 'muscle_loud'],
  ['hl_padron_50th', 'Padrón 50th Anniversary Hammer Box', 'epic', 'cigar', 58, 'crew_rep'],
];

const STREET_BURNERS: readonly BurnerTuple[] = [
  // Real-World Street, Casino, Travel & Tactical Consumable Burners
  ['hl_subway_token', '1953 NYC Bullseye Subway Token Roll', 'common', 'document', 1, 'speed_jail'],
  ['hl_payphone_card', 'AT&T Pre-Paid Calling Card Stack', 'common', 'tech', 2, 'cunning_heat'],
  ['hl_disposable_kodak', 'Kodak FunSaver Disposable Stakeout', 'common', 'tech', 3, 'cunning_crate'],
  ['hl_polaroid_600pack', 'Polaroid 600 Instant Film Twin-Pack', 'common', 'tech', 5, 'cunning_crate'],
  ['hl_bicycle_deck', 'Bicycle Rider Back Marked Deck', 'common', 'tool', 4, 'cunning_rep'],
  ['hl_kem_cards', 'KEM Arrow Cellulose Poker Deck', 'common', 'tool', 6, 'cunning_crate'],
  ['hl_clay_chips', 'Paulson Top-Hat & Cane Chip Rack', 'uncommon', 'tool', 8, 'cunning_rep'],
  ['hl_monte_jeton', 'Monte Carlo Mother-of-Pearl Jeton', 'rare', 'heirloom', 16, 'cunning_rep'],
  ['hl_concierge_tip', 'Waldorf Astoria Bell-Captain Envelope', 'uncommon', 'document', 10, 'cunning_heat'],
  ['hl_valet_ticket', 'Plaza Hotel Priority Valet Claim', 'common', 'document', 5, 'speed_jail'],
  ['hl_ferry_pass', 'Staten Island Midnight Ferry Pass', 'common', 'document', 4, 'speed_jail'],
  ['hl_heli_voucher', 'Blade Manhattan Heliport Transfer', 'rare', 'document', 20, 'speed_jail'],
  ['hl_netjets_card', 'NetJets 25-Hour Marquis Jet Card', 'epic', 'document', 38, 'speed_jail'],
  ['hl_panam_clipper', 'Pan Am Clipper Club First-Class Pass', 'rare', 'document', 24, 'cunning_heat'],
  ['hl_twa_ambassador', 'TWA Ambassador Club Lounge Key', 'uncommon', 'document', 14, 'cunning_heat'],
  ['hl_moleskine_alibi', 'Stamped Customs Boarding Pass Stub', 'common', 'document', 7, 'instant'],
  ['hl_notary_seal', 'Notary Public Backdated Affidavit', 'uncommon', 'document', 12, 'instant'],
  ['hl_alibi_lawyer', 'White-Shoe Defense Retainer Slip', 'rare', 'document', 18, 'instant'],
  ['hl_da_dismissal', 'Sealed Nolle Prosequi Dismissal Order', 'epic', 'document', 36, 'instant'],
  ['hl_caviar_osetra', 'Petrossian Tsar Imperial Osetra Tin', 'rare', 'spirit', 22, 'crew_rep'],
  ['hl_caviar_beluga', 'Caspian Almas Gold Beluga Caviar Tin', 'epic', 'spirit', 44, 'crew_rep'],
  ['hl_white_truffle', 'Alba Piedmont White Truffle Shaver', 'rare', 'spirit', 26, 'crew_crate'],
  ['hl_kobe_a5', 'Hyogo A5 Kobe Ribeye Backroom Supper', 'rare', 'spirit', 20, 'crew_rep'],
  ['hl_jamon_cinco', 'Cinco Jotas Bellota Ibérico Platter', 'uncommon', 'spirit', 16, 'crew_rep'],
  ['hl_oysters_belon', 'Breton Belon Flat-Oyster Champagne Ice', 'uncommon', 'spirit', 14, 'crew_heat'],
  ['hl_rao_table', "Rao's East Harlem Corner Booth Seat", 'epic', 'document', 34, 'crew_rep'],
  ['hl_21club_cellar', '21 Club Secret Prohibition Cellar Key', 'epic', 'document', 40, 'crew_heat'],
  ['hl_harry_bar_bellini', "Harry's Bar Venice Original Bellini", 'uncommon', 'spirit', 12, 'cunning_rep'],
  ['hl_savoy_corpse', 'Savoy American Bar Corpse Reviver #2', 'uncommon', 'spirit', 10, 'instant'],
  ['hl_connaught_martini', 'Connaught Bar Trolley Dry Martini', 'rare', 'spirit', 18, 'cunning_heat'],
  ['hl_bemelmans_gibson', 'Bemelmans Bar Carlyle Gibson Pour', 'uncommon', 'spirit', 14, 'cunning_heat'],
  ['hl_raffles_sling', 'Raffles Long Bar 1915 Singapore Sling', 'uncommon', 'spirit', 12, 'speed_jail'],
  ['hl_floridita_daiq', 'El Floridita Havana Papa Doble', 'uncommon', 'spirit', 11, 'muscle_loud'],
  ['hl_sazerac_nola', 'Roosevelt Hotel Sazerac Peychaud Pour', 'common', 'spirit', 9, 'muscle_loud'],
  ['hl_irish_coffee_bv', 'Buena Vista Cafe 1952 Irish Coffee', 'common', 'spirit', 7, 'instant'],
  ['hl_espresso_florian', 'Caffè Florian Venice Silver-Tray Espresso', 'uncommon', 'spirit', 10, 'speed_jail'],
  ['hl_cafedeflore', 'Café de Flore Saint-Germain Café Crème', 'common', 'spirit', 8, 'cunning_heat'],
  ['hl_matcha_uji', 'Ippodo Uji Ceremonial Koicha Bowl', 'uncommon', 'spirit', 15, 'speed_jail'],
  ['hl_puerh_1970', '1970s Menghai Aged Pu-erh Tea Cake', 'rare', 'spirit', 26, 'cunning_heat'],
  ['hl_dahongpao', 'Wuyi Rock Da Hong Pao Oolong Tin', 'epic', 'spirit', 42, 'cunning_rep'],
  ['hl_geisha_esmeralda', 'Hacienda La Esmeralda Geisha Lot', 'rare', 'spirit', 24, 'speed_jail'],
  ['hl_st_elmo_shrimp', "St. Elmo's Horseradish Cocktail Wakeup", 'common', 'spirit', 5, 'instant'],
  ['hl_peter_luger', 'Peter Luger Porterhouse Cash-Only Tab', 'rare', 'spirit', 18, 'crew_rep'],
  ['hl_keens_mutton', "Keens Steakhouse Pipe-Club Supper", 'uncommon', 'spirit', 14, 'crew_heat'],
  ['hl_delmonico_1898', "Delmonico's Wall Street Private Room", 'rare', 'document', 22, 'crew_rep'],
  ['hl_maxim_paris', "Maxim's de Paris Belle Époque Table", 'epic', 'document', 36, 'crew_rep'],
  ['hl_cipriani_venice', 'Cipriani Giudecca Private Launch', 'epic', 'document', 42, 'crew_heat'],
  ['hl_badrutts_palace', "Badrutt's Palace St. Moritz King's Club", 'epic', 'document', 48, 'crew_crate'],
  ['hl_annabels_mayfair', "Annabel's Berkeley Square Member Pass", 'epic', 'document', 44, 'crew_rep'],
  ['hl_white_stjames', "White's St. James's Club Ledger Entry", 'epic', 'document', 52, 'crew_heat'],
];

const ALL_BURNER_TUPLES: readonly BurnerTuple[] = [
  ...SPIRIT_BURNERS,
  ...CIGAR_BURNERS,
  ...STREET_BURNERS,
];

export const EXPANDED_HOT_BURNERS: readonly DomainValue[] = Object.freeze(ALL_BURNER_TUPLES.map(buildBurner));
