// Only existing, durable game commands can be prepared. No arbitrary URL, body, signer,
// balance, eligibility, quantity, recipient, or callback is accepted from the agent.
import { fail } from './security.js';
const id = encodeURIComponent;
export function actionTarget(name, args) {
  switch (name) {
    case 'prepare_crafting_operation': return args.carId
      ? { url: `/v1/worldgraph/recipes/${id(args.recipeId)}/salvage/${id(args.carId)}`, body: {} }
      : { url: `/v1/worldgraph/recipes/${id(args.recipeId)}/craft`, body: {} };
    case 'prepare_operation': return {
      url: `/v1/worldgraph/operations/${id(args.graphId)}/${id(args.operationNodeId)}/open`, body: {},
    };
    case 'prepare_resource_pledge': return {
      url: `/v1/worldgraph/operations/${id(args.operationId)}/contributions/${id(args.nodeId)}`,
      body: args.interactionId ? { interactionId: args.interactionId } : {},
    };
    case 'prepare_coordination_request': return {
      url: `/v1/coordination/${id(args.graphId)}/instances`, body: { expectedContentHash: args.expectedContentHash },
    };
    case 'respond_to_coordination_request': return {
      url: `/v1/coordination/instances/${id(args.instanceId)}/act`,
      body: { expectedRevision: args.expectedRevision, actionId: args.actionId },
    };
    case 'prepare_trade': {
      if (args.side === 'buy' && args.goodId && args.qty) return { url: '/v1/goods/buy', body: { goodId: args.goodId, qty: args.qty } };
      if (args.side === 'sell' && args.goodId && args.qty) return { url: '/v1/goods/sell', body: { goodId: args.goodId, qty: args.qty } };
      if (args.side === 'fill' && args.orderId && args.qty) return { url: `/v1/market/${id(args.orderId)}/fill`, body: { qty: args.qty } };
      fail('invalid_arguments');
      break;
    }
    case 'prepare_transaction': {
      if (args.action === 'bank_deposit' && args.amount) return { url: '/v1/bank/deposit', body: { amount: args.amount } };
      if (args.action === 'loan_repay' && args.loanId) return { url: `/v1/loans/${id(args.loanId)}/repay`, body: {} };
      if (args.action === 'business_collect') return { url: '/v1/business/collect', body: {} };
      if (args.action === 'business_upkeep') return { url: '/v1/business/upkeep', body: {} };
      if (args.action === 'syndicate_rounds') return { url: '/v1/syndicate/rounds', body: {} };
      if (args.action === 'heal') return { url: '/v1/heal', body: {} };
      if (args.action === 'law_bribe') return { url: '/v1/law/bribe', body: {} };
      if (args.action === 'post_retainer' && args.duty && args.amount) {
        return { url: '/v1/syndicate/retainers', body: { duty: args.duty, reward: args.amount, ...(args.district ? { district: args.district } : {}), ...(args.batches ? { batches: args.batches } : {}) } };
      }
      if (args.action === 'safehouse') return { url: '/v1/safehouse', body: {} };
      if (args.action === 'travel' && args.district) return { url: `/v1/travel/${id(args.district)}`, body: {} };
      if (args.action === 'business_buy' && args.businessKind) return { url: `/v1/business/${id(args.businessKind)}/buy`, body: {} };
      if (args.action === 'business_upgrade' && args.businessId) return { url: `/v1/business/${id(args.businessId)}/upgrade`, body: {} };
      if (args.action === 'heist_plan' && args.jobId) return { url: '/v1/heists/plan', body: { job: args.jobId, ...(args.role ? { role: args.role } : {}) } };
      if (args.action === 'heist_join' && args.heistId && args.role) return { url: `/v1/heists/${id(args.heistId)}/join`, body: { role: args.role } };
      fail('invalid_arguments');
      break;
    }
    case 'submit_mystery_action': {
      const base = `/v1/worldgraph/mysteries/${id(args.graphId)}`;
      if (args.action === 'start') return { url: base + '/start', body: {} };
      if (args.action === 'cancel' && args.instanceId) return { url: base + '/cancel', body: { instanceId: args.instanceId } };
      if (!args.nodeId) fail('invalid_arguments');
      const body = args.interactionId ? { interactionId: args.interactionId } : {};
      if (args.action === 'choice' && args.optionId) return {
        url: `${base}/choices/${id(args.nodeId)}`, body: { ...body, optionId: args.optionId },
      };
      if (['discover', 'complete'].includes(args.action)) return {
        url: `${base}/nodes/${id(args.nodeId)}/${args.action}`, body,
      };
      fail('invalid_arguments');
      break;
    }
    default: fail('capability_unavailable', 409);
  }
}
