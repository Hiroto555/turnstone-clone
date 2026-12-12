import type { DesktopBridge, PullRequest, RuntimeEvent } from '@turnstone/shared';

export type Connection = 'connecting' | 'live' | 'reconnecting';
export type CoreState = 'starting' | 'stopped' | 'ready';
export type Notice = { event: RuntimeEvent } | { connection: Connection };
export type PullPreview = PullRequest[] | { code: 'auth_required' } | { code: 'rate_limit'; retryAfterMs: number | null };

export interface WorkspaceBridge extends DesktopBridge {
  getInfo(): Promise<{ version: string; core?: CoreState }>;
  listPullRequests(repository: string): Promise<PullPreview>;
  retryCore(): Promise<void>;
  subscribe(
    threadId: string, after: number, listener: (event: RuntimeEvent) => void,
    onConnection?: (state: Connection) => void,
  ): () => void;
}
