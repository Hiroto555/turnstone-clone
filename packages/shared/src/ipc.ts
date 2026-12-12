import type { ApiInput, ApiOutput, http, Operation, RuntimeEvent } from './api.js';
import type { AuthController } from './providers.js';

export interface DesktopInfo {
  version: string;
}

export interface BootstrapBridge {
  getInfo(): Promise<DesktopInfo>;
}

type RuntimeMethods = {
  [K in Operation]: (typeof http)[K]['method'] extends 'POST'
    ? (input: ApiInput<K>, idempotencyKey: string) => Promise<ApiOutput<K>>
    : (input: ApiInput<K>) => Promise<ApiOutput<K>>;
};

export interface DesktopBridge extends BootstrapBridge, RuntimeMethods, AuthController {
  subscribe(
    threadId: string,
    after: number,
    listener: (event: RuntimeEvent) => void,
  ): () => void;
}
