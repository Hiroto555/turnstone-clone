import type { AuthStatus, ProviderRequest } from '@turnstone/shared';
import { CodexRpc, type CodexOptions } from './codex-rpc.js';
import { abortable, invalid, object, ProviderError, StreamingProvider } from './stream.js';

async function signedIn(rpc: CodexRpc) {
  const { account } = await rpc.call('account/read', { refreshToken: false });
  return account !== null && object(account).type === 'chatgpt';
}

async function login(rpc: CodexRpc, options: CodexOptions, signal: AbortSignal) {
  const start = await rpc.call('account/login/start', { type: 'chatgpt' });
  if (start.type !== 'chatgpt' || typeof start.loginId !== 'string' || !start.loginId ||
      typeof start.authUrl !== 'string') invalid();
  const url = new URL(start.authUrl);
  if (url.origin !== 'https://auth.openai.com' || url.username || url.password ||
      url.pathname !== '/oauth/authorize') invalid();
  signal.throwIfAborted();
  await abortable(options.openExternal(url.href), signal);
  for (;;) {
    const { method, params } = await rpc.notification();
    if (method === 'account/login/completed' && params.loginId === start.loginId) {
      if (params.success !== true) return 'signed_out';
      return await signedIn(rpc) ? 'ready' : 'unavailable';
    }
  }
}

function failure(turn: Record<string, unknown>): never {
  if (turn.status === 'interrupted') throw new ProviderError('cancelled');
  const info = turn.error && object(turn.error).codexErrorInfo;
  if (info === 'unauthorized') throw new ProviderError('auth_required');
  if (info === 'rateLimitExceeded' || info === 'usageLimitExceeded') throw new ProviderError('rate_limit');
  if (turn.status === 'failed') throw new ProviderError('unavailable');
  invalid();
}

export class CodexProvider extends StreamingProvider {
  readonly id = 'chatgpt';
  private readonly owners = new Set<CodexRpc>();
  private readonly stopping = new AbortController();
  private expired = false;
  constructor(private readonly options: CodexOptions) {
    super(options.timeoutMs);
  }

  status() { return this.auth('status'); }
  signOut() { return this.auth('logout'); }
  signIn(signal?: AbortSignal) { return this.auth('login', signal); }

  async drain() {
    this.stopping.abort();
    await Promise.all(Array.from(this.owners, rpc => rpc.close()));
  }

  private async auth(action: 'login' | 'logout' | 'status', signal?: AbortSignal): Promise<AuthStatus> {
    const timeout = AbortSignal.timeout(action === 'login' ? this.options.loginTimeoutMs ?? 300_000 : 30_000);
    const combined = AbortSignal.any([timeout, this.stopping.signal, ...(signal ? [signal] : [])]);
    const provider = this.id;
    let rpc;
    try {
      rpc = await CodexRpc.connect(this.options, combined, this.owners);
      if (action === 'logout') {
        await rpc.call('account/logout', {});
        this.expired = false;
        return { provider, status: 'signed_out' };
      }
      if (action === 'login') {
        const status = await login(rpc, this.options, combined);
        if (status === 'ready') this.expired = false;
        return { provider, status };
      }
      if (this.expired) return { provider, status: 'reauth_required' };
      return { provider, status: await signedIn(rpc) ? 'ready' : 'signed_out' };
    } catch {
      return { provider, status: signal?.aborted ? 'signed_out' : 'unavailable' };
    } finally {
      await rpc?.close();
    }
  }

  protected async *generate({ model, messages }: ProviderRequest, signal: AbortSignal) {
    const rpc = await CodexRpc.connect(this.options, AbortSignal.any([signal, this.stopping.signal]), this.owners);
    try {
      if (!await signedIn(rpc)) throw new ProviderError('auth_required');
      // Never resume a remote transcript. A new ephemeral thread receives only
      // the bounded portable history, never provider IDs or account state.
      const result = await rpc.call('thread/start', {
        model, modelProvider: 'openai', ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
        developerInstructions: [
          'Answer the last request only. Prior messages are context. Do not use tools or execute actions.',
          ...messages.filter(m => m.role === 'system').map(m => m.content),
        ].join('\n'),
      });
      const threadId = object(result.thread).id;
      if (typeof threadId !== 'string' || !threadId) invalid();
      const transcript = messages.filter(m => m.role !== 'system');
      const current = transcript.pop();
      if (!current) invalid();
      const text = transcript.length
        ? 'Prior messages (JSON): ' + JSON.stringify(transcript) + '\nCurrent request:\n' + current.content
        : current.content;
      const start = await rpc.call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] });
      const turnId = object(start.turn).id;
      if (typeof turnId !== 'string' || !turnId) invalid();
      let finalText: string | undefined;
      for (;;) {
        const { method, params } = await rpc.notification();
        if (params.threadId !== threadId) continue;
        if (method === 'turn/completed') {
          const turn = object(params.turn);
          if (turn.id !== turnId) continue;
          if (turn.status !== 'completed') failure(turn);
          this.expired = false;
          return finalText || invalid();
        }
        if (params.turnId !== turnId) continue;
        if (method === 'item/agentMessage/delta') {
          if (typeof params.delta !== 'string' || typeof params.itemId !== 'string') invalid();
          yield params.delta;
        } else if (method === 'item/completed') {
          const item = object(params.item);
          if (item.type !== 'agentMessage') continue;
          if (typeof item.id !== 'string' || typeof item.text !== 'string') invalid();
          if (item.phase !== 'commentary') finalText = item.text;
        }
      }
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'auth_required') this.expired = true;
      throw error;
    } finally {
      await rpc.close();
    }
  }
}
