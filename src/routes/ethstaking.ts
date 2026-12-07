import type { DomainValue } from '../types.ts';
import {ethStakingBoard,prepareEthStakingTransaction} from '../ethstaking.ts';

export function register(app: DomainValue,{pool,auth}: DomainValue){
  app.get('/v1/eth-staking',{preHandler:auth},async (req: DomainValue)=>ethStakingBoard(pool,req.user.sub,req.query));
  app.post('/v1/eth-staking/transaction',{preHandler:auth},async (req: DomainValue)=>prepareEthStakingTransaction(pool,req.user.sub,req.body));
}
