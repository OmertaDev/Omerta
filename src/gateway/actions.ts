// Only existing, durable game commands can be prepared. No arbitrary URL, body, or signer.
import { fail } from './security.ts';
import { assertNever, type GatewayPreparedAction } from '../types.ts';

type UnifiedGatewayPreparedAction =
  | GatewayPreparedAction
  | { readonly kind: 'concession_bid'; readonly concessionId: string; readonly amount: number }
  | { readonly kind: 'concession_refund' }
  | { readonly kind: 'b2b_fill'; readonly orderId: string }
  | { readonly kind: 'convoy_escort'; readonly convoyId: string }
  | { readonly kind: 'city_intel'; readonly sourceId?: string };

const id = encodeURIComponent;

function parseGatewayPreparedAction(name: string, args: Record<string, unknown>): UnifiedGatewayPreparedAction {
  switch (name) {
    case 'prepare_crafting_operation':
      return typeof args.carId === 'string' && args.carId
        ? { kind: 'salvage', recipeId: String(args.recipeId), carId: args.carId }
        : { kind: 'craft', recipeId: String(args.recipeId) };
    case 'prepare_trade':
      if (args.side === 'buy' && args.goodId && args.qty) {
        return { kind: 'trade_buy', goodId: String(args.goodId), qty: Number(args.qty) };
      }
      if (args.side === 'sell' && args.goodId && args.qty) {
        return { kind: 'trade_sell', goodId: String(args.goodId), qty: Number(args.qty) };
      }
      if (args.side === 'fill' && args.orderId && args.qty) {
        return { kind: 'trade_fill', orderId: String(args.orderId), qty: Number(args.qty) };
      }
      return fail('invalid_arguments');
    case 'prepare_transaction':
      if (args.action === 'bank_deposit' && args.amount) {
        return { kind: 'bank_deposit', amount: Number(args.amount) };
      }
      if (args.action === 'loan_repay' && args.loanId) {
        return { kind: 'loan_repay', loanId: String(args.loanId) };
      }
      if (args.action === 'business_collect') {
        return { kind: 'business_collect' };
      }
      if (args.action === 'business_upkeep') {
        return { kind: 'business_upkeep' };
      }
      if (args.action === 'syndicate_rounds') {
        return { kind: 'syndicate_rounds' };
      }
      if (args.action === 'heal') {
        return { kind: 'heal' };
      }
      if (args.action === 'law_bribe') {
        return { kind: 'law_bribe' };
      }
      if (args.action === 'post_retainer' && args.duty && args.amount) {
        return {
          kind: 'post_retainer',
          duty: String(args.duty),
          amount: Number(args.amount),
          ...(args.district ? { district: String(args.district) } : {}),
          ...(args.batches ? { batches: Number(args.batches) } : {}),
        };
      }
      if (args.action === 'safehouse') {
        return { kind: 'safehouse' };
      }
      if (args.action === 'travel' && args.district) {
        return { kind: 'travel', district: String(args.district) };
      }
      if (args.action === 'business_buy' && args.businessKind) {
        return { kind: 'business_buy', businessKind: String(args.businessKind) };
      }
      if (args.action === 'business_upgrade' && args.businessId) {
        return { kind: 'business_upgrade', businessId: String(args.businessId) };
      }
      if (args.action === 'heist_plan' && args.jobId) {
        return {
          kind: 'heist_plan',
          jobId: String(args.jobId),
          ...(args.role ? { role: String(args.role) } : {}),
        };
      }
      if (args.action === 'heist_join' && args.heistId && args.role) {
        return { kind: 'heist_join', heistId: String(args.heistId), role: String(args.role) };
      }
      if (args.action === 'concession_bid' && args.concessionId && args.amount) {
        return { kind: 'concession_bid', concessionId: String(args.concessionId), amount: Number(args.amount) };
      }
      if (args.action === 'concession_refund') {
        return { kind: 'concession_refund' };
      }
      if (args.action === 'b2b_fill' && args.orderId) {
        return { kind: 'b2b_fill', orderId: String(args.orderId) };
      }
      if (args.action === 'convoy_escort' && args.convoyId) {
        return { kind: 'convoy_escort', convoyId: String(args.convoyId) };
      }
      if (args.action === 'city_intel') {
        return {
          kind: 'city_intel',
          ...(args.sourceId ? { sourceId: String(args.sourceId) } : {}),
        };
      }
      return fail('invalid_arguments');
    case 'submit_mystery_action':
      if (args.action === 'start') {
        return { kind: 'mystery_start', graphId: String(args.graphId) };
      }
      if (args.action === 'cancel' && args.instanceId) {
        return { kind: 'mystery_cancel', graphId: String(args.graphId), instanceId: String(args.instanceId) };
      }
      if (args.action === 'complete' && args.nodeId) {
        return {
          kind: 'mystery_complete',
          graphId: String(args.graphId),
          nodeId: String(args.nodeId),
          ...(args.interactionId ? { interactionId: String(args.interactionId) } : {}),
        };
      }
      return fail('invalid_arguments');
    default:
      return fail('capability_unavailable', 409);
  }
}

export function actionTarget(
  name: string,
  args: Record<string, unknown>,
  opts?: { maxCash?: number | null },
): { url: string; body: Record<string, unknown> } {
  const action = parseGatewayPreparedAction(name, args);
  switch (action.kind) {
    case 'craft':
      return { url: `/v1/worldgraph/recipes/${id(action.recipeId)}/craft`, body: {} };
    case 'salvage':
      return { url: `/v1/worldgraph/recipes/${id(action.recipeId)}/salvage/${id(action.carId)}`, body: {} };
    case 'trade_buy':
      return { url: '/v1/goods/buy', body: { goodId: action.goodId, qty: action.qty } };
    case 'trade_sell':
      return { url: '/v1/goods/sell', body: { goodId: action.goodId, qty: action.qty } };
    case 'trade_fill':
      return { url: `/v1/market/${id(action.orderId)}/fill`, body: { qty: action.qty } };
    case 'bank_deposit':
      return { url: '/v1/bank/deposit', body: { amount: action.amount } };
    case 'loan_repay':
      return { url: `/v1/loans/${id(action.loanId)}/repay`, body: {} };
    case 'business_collect':
      return { url: '/v1/business/collect', body: {} };
    case 'business_upkeep':
      return {
        url: '/v1/business/upkeep',
        body: opts?.maxCash != null && Number.isSafeInteger(opts.maxCash) && opts.maxCash >= 0
          ? { maxCash: opts.maxCash }
          : {},
      };
    case 'syndicate_rounds':
      return { url: '/v1/syndicate/rounds', body: {} };
    case 'heal':
      return { url: '/v1/heal', body: {} };
    case 'law_bribe':
      return { url: '/v1/law/bribe', body: {} };
    case 'post_retainer':
      return {
        url: '/v1/syndicate/retainers',
        body: {
          duty: action.duty,
          reward: action.amount,
          ...(action.district ? { district: action.district } : {}),
          ...(action.batches ? { batches: action.batches } : {}),
        },
      };
    case 'safehouse':
      return { url: '/v1/safehouse', body: {} };
    case 'travel':
      return { url: `/v1/travel/${id(action.district)}`, body: {} };
    case 'business_buy':
      return { url: `/v1/business/${id(action.businessKind)}/buy`, body: {} };
    case 'business_upgrade':
      return { url: `/v1/business/${id(action.businessId)}/upgrade`, body: {} };
    case 'heist_plan':
      return {
        url: '/v1/heists/plan',
        body: { job: action.jobId, ...(action.role ? { role: action.role } : {}) },
      };
    case 'heist_join':
      return { url: `/v1/heists/${id(action.heistId)}/join`, body: { role: action.role } };
    case 'concession_bid':
      return { url: `/v1/concessions/${id(action.concessionId)}/bid`, body: { amount: action.amount } };
    case 'concession_refund':
      return { url: '/v1/concessions/claim-refund', body: {} };
    case 'b2b_fill':
      return { url: `/v1/business/b2b/${id(action.orderId)}/fill`, body: {} };
    case 'convoy_escort':
      return { url: `/v1/convoy/${id(action.convoyId)}/escort`, body: {} };
    case 'city_intel':
      return { url: '/v1/syndicate/city-intel', body: action.sourceId ? { sourceId: action.sourceId } : {} };
    case 'mystery_start':
      return { url: `/v1/worldgraph/mysteries/${id(action.graphId)}/start`, body: {} };
    case 'mystery_cancel':
      return { url: `/v1/worldgraph/mysteries/${id(action.graphId)}/cancel`, body: { instanceId: action.instanceId } };
    case 'mystery_complete':
      return {
        url: `/v1/worldgraph/mysteries/${id(action.graphId)}/nodes/${id(action.nodeId)}/complete`,
        body: action.interactionId ? { interactionId: action.interactionId } : {},
      };
    default:
      return assertNever(action);
  }
}
