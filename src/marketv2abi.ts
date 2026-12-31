import type { DomainValue, DomainRow } from './types.ts';
// Reviewed native ETH keeper ABIs travel with the Node deployment; Forge is not a runtime dependency.
import fs from 'node:fs';
import {createHash} from 'node:crypto';

export const MARKET_V2_ETH_ABI_NAMES=Object.freeze([
  'OmertaEthRewardsV2','OmertaEthStakingV2','OmertaMarketStateV2','OmertaHookV2','OmertaPoolManagerV2',
]);
export const MARKET_V2_ETH_ABI_DIGEST='189424d8180c07e22426c53209d1e3ad7f7deeddbcae8b7ed593aa8eb7adeec9';
export const MARKET_V2_CORE_ABI_NAMES=Object.freeze([
  'OmertaStabilityControllerV2','OmertaReserveFundingV2','OmertaTurfFeeBridgeV2',
  'OmertaTurfLiquidityControllerV2','OmertaCommitmentVaultV2','OmertaInventoryBondV2','OmertaArbitrageV2',
]);
export const MARKET_V2_CORE_ABI_DIGEST='5db66ba5f6802fa078d38a681b1434edf89b0aad2a1d65f1c1156cbe948efcfd';
const canonical: (v: DomainValue) => DomainValue=(value: DomainValue)=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map((key: DomainValue): DomainValue=>[key,canonical(value[key])])):value;
export const ethAbiPackDigest=(value: DomainValue)=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const reject=(reason: DomainValue)=>{throw Object.assign(new Error(reason),{keeperCode:reason});};
const requireThat=(value: DomainValue,reason: DomainValue)=>{if(!value)reject(reason);};
const hash=/^[\da-f]{64}$/i,codeHash=/^0x[\da-f]{64}$/i;
const sourceName=(value: DomainValue)=>typeof value==='string'&&!value.startsWith('/')&&!value.includes('\\')
  &&!value.split('/').includes('..')&&/^(src|lib)\/.+\.sol$/.test(value);
const object=(value: DomainValue)=>value&&typeof value==='object'&&!Array.isArray(value);
function parameter(p: DomainValue){
  requireThat(object(p)&&typeof p.type==='string'
    &&/^(?:u?int(?:[0-9]{1,3})?|bytes(?:[0-9]{1,2})?|bool|string|address|tuple)(?:\[[0-9]*\])*$/.test(p.type),'invalid_bundled_abi_parameter');
  if(p.type.startsWith('tuple')){requireThat(Array.isArray(p.components),'invalid_bundled_abi_tuple');p.components.forEach(parameter);}
}
function checkAbi(abi: DomainValue){
  requireThat(Array.isArray(abi)&&abi.length>0&&abi.length<500,'invalid_bundled_abi');
  for(const item of abi){
    requireThat(object(item)&&['function','event','error','constructor','fallback','receive'].includes(item.type),'invalid_bundled_abi_entry');
    if(['function','event','error'].includes(item.type))requireThat(/^[A-Za-z_$][\w$]*$/.test(item.name||''),'invalid_bundled_abi_name');
    if(['function','event','error','constructor'].includes(item.type)){requireThat(Array.isArray(item.inputs),'invalid_bundled_abi_inputs');item.inputs.forEach(parameter);}
    if(item.type==='function'){
      requireThat(Array.isArray(item.outputs)&&['pure','view','nonpayable','payable'].includes(item.stateMutability),'invalid_bundled_abi_function');
      item.outputs.forEach(parameter);
    }
  }
}
function validatePack(pack: DomainValue, expectedKind: string, expectedNames: readonly string[]){
  requireThat(object(pack)&&pack.schemaVersion===1&&pack.kind===expectedKind,'invalid_bundled_abi_schema');
  requireThat(object(pack.contracts)&&Object.keys(pack.contracts).length===expectedNames.length
    &&expectedNames.every((name: string)=>Object.hasOwn(pack.contracts,name)),'invalid_bundled_abi_contracts');
  requireThat(object(pack.sources)&&Object.keys(pack.sources).length>0,'invalid_bundled_abi_sources');
  for(const[file,pin]of Object.entries(pack.sources as DomainRow))requireThat(sourceName(file)&&object(pin)&&hash.test(pin.sha256Lf),'invalid_bundled_abi_source_pin');
  for(const name of expectedNames){
    const c=pack.contracts[name];
    requireThat(object(c)&&sourceName(c.source)&&hash.test(c.artifactSha256)&&codeHash.test(c.creationBytecodeHash)
      &&codeHash.test(c.runtimeTemplateHash)&&object(c.compiler),'invalid_bundled_abi_contract_pin');
    requireThat(/^0\.8\.38\+/.test(c.compiler.version)&&c.compiler.optimizer===true&&c.compiler.runs===800
      &&c.compiler.evmVersion==='cancun'&&c.compiler.viaIr===(name!=='OmertaPoolManagerV2'),'invalid_bundled_abi_compiler');
    requireThat(object(c.sourcePins)&&Object.hasOwn(c.sourcePins,c.source),'invalid_bundled_abi_source_pin');
    for(const[file,pin]of Object.entries(c.sourcePins as Record<string, string>))requireThat(Object.hasOwn(pack.sources,file)&&codeHash.test(pin),'invalid_bundled_abi_source_pin');
    checkAbi(c.abi);
  }
}
function freeze(value: DomainValue){if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;}
let bundle: DomainValue;
let coreBundle: unknown;
export function loadBundledMarketV2Abi(name: DomainValue){
  if(!MARKET_V2_ETH_ABI_NAMES.includes(name))return undefined;
  if(!bundle){
    let parsed: DomainValue;
    try{parsed=JSON.parse(fs.readFileSync(new URL('./data/market-v2-eth-abis.json',import.meta.url),'utf8'));}
    catch{reject('bundled_abi_unavailable');}
    requireThat(ethAbiPackDigest(parsed)===MARKET_V2_ETH_ABI_DIGEST,'bundled_abi_integrity_mismatch');
    validatePack(parsed,'native-eth-keeper-abis',MARKET_V2_ETH_ABI_NAMES);bundle=freeze(parsed);
  }
  return bundle.contracts[name].abi;
}
export function loadBundledMarketV2CoreAbi(name: unknown){
  if(typeof name!=='string'||!MARKET_V2_CORE_ABI_NAMES.includes(name))return undefined;
  if(!coreBundle){
    let parsed: unknown;
    try{parsed=JSON.parse(fs.readFileSync(new URL('./data/market-v2-core-abis.json',import.meta.url),'utf8'));}
    catch{reject('bundled_abi_unavailable');}
    requireThat(ethAbiPackDigest(parsed)===MARKET_V2_CORE_ABI_DIGEST,'bundled_abi_integrity_mismatch');
    validatePack(parsed,'market-v2-core-keeper-abis',MARKET_V2_CORE_ABI_NAMES);coreBundle=freeze(parsed);
  }
  return (coreBundle as {contracts:Record<string,{abi:unknown}>}).contracts[name].abi;
}
