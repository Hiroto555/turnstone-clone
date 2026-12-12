import {
  AuthStatusSchema, IdSchema, TimestampSchema, http, RepositorySchema, PullRequestSchema,
  type AuthController, type Operation, type PullRequest,
} from '@turnstone/shared';
import type { IpcMain, WebContents } from 'electron';
import { callCore, follow, RuntimeError, type Endpoint } from './runtime.js';
import { publicData } from './privacy.js';
import type { CoreState } from './bridge.js';

export interface Services extends AuthController {
  resumes?: EventTarget;
  version: string;
  coreState(): CoreState;
  endpoint: () => Endpoint;
  retryCore(): void;
  listPullRequests(repository: string): Promise<PullRequest[]>;
}

export function register(
  ipc: IpcMain, contents: () => WebContents | undefined, url: string, services: Services,
) {
  const streams = new Map<string, AbortController>();
  const stop = () => {
    for (const stream of streams.values()) stream.abort();
    streams.clear();
  };
  function handle(channel: string, run: (args: unknown[], sender: WebContents) => unknown) {
    ipc.handle('turnstone:' + channel, async (event, ...args: unknown[]) => {
      const sender = contents();
      if (!sender || sender !== event.sender || !event.senderFrame ||
          event.senderFrame !== sender.mainFrame || event.senderFrame.url !== url) {
        throw new Error('Forbidden');
      }
      try {
        return await run(args, sender);
      } catch (error) {
        // Never attach the original error as cause: Electron serializes handler failures.
        return Promise.reject(new Error(error instanceof RuntimeError ? error.message : 'Operation unavailable'));
      }
    });
  }
  handle('info', args => {
    if (args.length) throw new Error();
    return { version: services.version, core: services.coreState() };
  });
  handle('retryCore', args => {
    if (args.length) throw new Error();
    services.retryCore();
  });
  for (const op of Object.keys(http) as Operation[]) {
    handle(op, args => callCore(services.endpoint(), op, args));
  }
  for (const action of ['status', 'signIn', 'signOut'] as const) {
    handle(action, async args => {
      if (args.length !== 1) throw new Error();
      const provider = AuthStatusSchema.shape.provider.parse(args[0]);
      const result = AuthStatusSchema.parse(await services[action](provider));
      if (provider !== result.provider) throw new Error();
      return result;
    });
  }
  handle('listPullRequests', async args => {
    if (args.length !== 1) throw new Error();
    const repository = RepositorySchema.max(256).parse(args[0]);
    const pulls = PullRequestSchema.array().parse(await services.listPullRequests(repository));
    return publicData(pulls.map(pr => ({ ...pr, body: '' })));
  });
  handle('subscribe', ([id, thread, after, ...extra], sender) => {
    const key = IdSchema.parse(id);
    const threadId = IdSchema.parse(thread);
    const cursor = TimestampSchema.parse(after);
    if (extra.length || streams.has(key) || streams.size >= 8) throw new Error();
    const stream = new AbortController();
    streams.set(key, stream);
    void follow(services.endpoint, threadId, cursor, stream.signal, notice => {
      if (sender.isDestroyed() || sender.mainFrame.url !== url || sender !== contents()) {
        stream.abort();
        return;
      }
      sender.send('turnstone:notice', key, notice);
    }, services.resumes).catch(() => stream.abort()).finally(() => {
      if (streams.get(key) === stream) streams.delete(key);
    });
  });
  handle('unsubscribe', args => {
    if (args.length !== 1) throw new Error();
    const id = IdSchema.parse(args[0]);
    streams.get(id)?.abort();
    streams.delete(id);
  });
  return stop;
}
