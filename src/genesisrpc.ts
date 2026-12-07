import type { DomainValue } from './types.ts';
import { genesisSnapshotRequest } from '../public/genesis-snapshot-rpc.js';

export function genesisSnapshotTransport(transport: DomainValue) {
  return (options: DomainValue) => {
    const resolved = transport(options);
    return { ...resolved, request: genesisSnapshotRequest((args: DomainValue, ...rest: DomainValue[]) => resolved.request(args, ...rest)) };
  };
}
