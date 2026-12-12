import { setTimeout as delay } from 'node:timers/promises';
import { PullRequestSchema, RepositorySchema, type GitHubReader, type PullRequest } from '@turnstone/shared';
import { bodyChunks, checkStatus, parseJson, type HttpClient } from './http.js';
import { abortable, invalid, object, ProviderError } from './stream.js';

export interface GitHubOptions {
  allowedRepositories?: () => readonly string[];
  /** Omit only for explicitly anonymous public reads. */
  token?: () => Promise<string | null>;
  fetch?: HttpClient;
  timeoutMs?: number;
  now?: () => number;
}

function pullRequest(repository: string, data: unknown): PullRequest {
  const pr = object(data);
  if (typeof pr.created_at !== 'string' || typeof pr.updated_at !== 'string' ||
      (pr.body !== null && typeof pr.body !== 'string')) invalid();
  const result = PullRequestSchema.safeParse({
    repository, number: pr.number, title: pr.title, body: pr.body ?? '',
    author: pr.user === null ? '[deleted]' : object(pr.user).login,
    createdAt: Date.parse(pr.created_at), updatedAt: Date.parse(pr.updated_at),
  });
  if (!result.success) invalid();
  return result.data;
}

async function json(response: Response, signal: AbortSignal) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of bodyChunks(response, signal)) {
    size += chunk.byteLength;
    if (size > 32 * 1024 * 1024) invalid();
    chunks.push(chunk);
  }
  return parseJson(Buffer.concat(chunks).toString('utf8'));
}

export class GitHubPullRequestReader implements GitHubReader {
  private readonly now: () => number;
  private blockedUntil = 0;
  constructor(private readonly options: GitHubOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  canRead(repository: string, method = 'GET', url = this.listUrl(repository)) {
    if (method !== 'GET' || !RepositorySchema.safeParse(repository).success ||
      (this.options.allowedRepositories && !this.options.allowedRepositories().includes(repository))) return false;
    const list = this.listUrl(repository);
    return url === list || (url.startsWith(list + '/') && /^[1-9]\d*$/.test(url.slice(list.length + 1)));
  }

  private listUrl(repository: string) {
    return 'https://api.github.com/repos/' + repository + '/pulls';
  }

  async *listOpen(repository: string, signal: AbortSignal): AsyncGenerator<PullRequest> {
    for (let page = 1; page <= 1000; page++) {
      const { data, more } = await this.page(repository, { page }, signal);
      if (!Array.isArray(data) || data.length > 100) invalid();
      for (const row of data) {
        signal.throwIfAborted();
        if (object(row).state !== 'open') invalid();
        yield pullRequest(repository, row);
      }
      if (!more) return;
      if (data.length === 0) invalid();
    }
    invalid();
  }

  async get(repository: string, number: number, signal: AbortSignal): Promise<PullRequest> {
    if (!Number.isSafeInteger(number) || number <= 0) invalid();
    const { data } = await this.page(repository, { number }, signal);
    const result = pullRequest(repository, data);
    if (result.number !== number) invalid();
    return result;
  }

  private async page(repository: string, target: { page: number } | { number: number }, signal: AbortSignal) {
    if (!RepositorySchema.safeParse(repository).success) invalid();
    const suffix = 'number' in target ? '/' + target.number
      : '?state=open&sort=created&direction=asc&per_page=100&page=' + target.page;
    const url = this.listUrl(repository) + suffix;
    const path = url.split('?')[0]!;
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw new ProviderError('cancelled');
      if (!this.canRead(repository, 'GET', path)) throw new ProviderError('auth_required');
      const remaining = this.blockedUntil - this.now();
      if (remaining > 0) throw new ProviderError('rate_limit', remaining);
      const deadline = AbortSignal.timeout(this.options.timeoutMs ?? 20_000);
      const combined = AbortSignal.any([signal, deadline]);
      try {
        const headers: Record<string, string> = {
          Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'Turnstone',
        };
        if (this.options.token) {
          const token = await abortable(this.options.token(), combined);
          if (!token) throw new ProviderError('auth_required');
          headers.Authorization = 'Bearer ' + token;
        }
        combined.throwIfAborted();
        if (!this.canRead(repository, 'GET', path)) throw new ProviderError('auth_required');
        const response = await abortable((this.options.fetch ?? fetch)(url, {
          method: 'GET', redirect: 'error', headers, signal: combined,
        }), combined);
        checkStatus(response, this.now());
        // Never follow the URL in Link; rebuild the next page on the pinned host.
        const more = /;\s*rel="next"/i.test(response.headers.get('link') ?? '');
        return { data: await json(response, combined), more };
      } catch (cause) {
        if (signal.aborted) throw new ProviderError('cancelled');
        const error = deadline.aborted ? new ProviderError('timeout')
          : cause instanceof ProviderError ? cause : new ProviderError('unavailable');
        if (error.code === 'rate_limit') {
          this.blockedUntil = Math.max(this.blockedUntil, this.now() + (error.retryAfterMs ?? 60_000));
        }
        if (attempt >= 2 || (error.code !== 'timeout' && error.code !== 'unavailable')) throw error;
        await delay(250 * 2 ** attempt * (1 + Math.random()), undefined, { signal }).catch(() => {
          throw new ProviderError('cancelled');
        });
      }
    }
  }
}
