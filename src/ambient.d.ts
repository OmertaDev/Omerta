// Ambient module declarations for untyped JS browser helpers and optional CJS packages.
/* eslint-disable @typescript-eslint/no-explicit-any */

declare module 'web-push' {
  export function setVapidDetails(subject: string, publicKey: string, privateKey: string): void;
  export function sendNotification(subscription: any, payload?: string, options?: any): Promise<any>;
  const webPush: {
    setVapidDetails: typeof setVapidDetails;
    sendNotification: typeof sendNotification;
  };
  export default webPush;
}

declare module '../public/landing-loader.js' {
  export const LANDING_LOADER_SCRIPT: string;
  export function renderLandingLoader(...args: any[]): string;
  const mod: Record<string, any>;
  export default mod;
}

declare module '../public/genesis-snapshot-rpc.js' {
  export function genesisSnapshotRequest(...args: any[]): any;
  const mod: Record<string, any>;
  export default mod;
}
