import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MAX_RETRY_AFTER_MS, PullRequestSchema, RepositorySchema, type GitHubReader, type PullRequest,
} from '@turnstone/shared';
import { bodyChunks, checkStatus, parseJson, type HttpClient } from './http.js';
import { abortable, invalid, object, ProviderError } from './stream.js';

const PAGE_SIZE = 100;
const MAX_LIST_REQUESTS = 1000;
const MAX_SCANS = 3;

type Target = { page: number; budget: { remaining: number } } | { number: number };

export interface GitHubCooldown {
  /** Stable across reopen, private to the process performing the GET. */
  processScope?(): string;
  read(connection: string): number;
  readElapsed?(connection: string, boot: string): number;
  /** Atomically retain the later deadline, independent of any routine or scan. */
  extend(connection: string, until: number, timer?: { boot: string; until: number }): void;
}

// Only compare hrtime across processes when the kernel confirms the same boot.
// A wall-derived boot time changes precisely when this extra guard is needed.
let cachedBoot: string | null | undefined;
function systemBoot(): string | null {
  if (cachedBoot !== undefined) return cachedBoot;
  try {
    const id = process.platform === 'linux' ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')
      : process.platform === 'darwin' ? execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 500,
      }) : '';
    const uuid = id.trim().toLowerCase();
    if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(uuid)) return cachedBoot = uuid;
  } catch { /* A restricted environment can still use the wall and process deadlines. */ }
  return cachedBoot = null;
}

type Limit = { wall: number; elapsed: number; cleanup?: NodeJS.Timeout };
const processLimits = new Map<string, Limit>();

interface Gate {
  connection: string;
  cooldown: GitHubCooldown | undefined;
  limits: Map<string, Limit>;
  key: string;
  boot: string | undefined;
}

function remember({ limits, key }: Gate, limit: Limit) {
  clearTimeout(limits.get(key)?.cleanup);
  limits.set(key, limit);
  if (limits !== processLimits) return;
  // Eventually release abandoned profiles without retaining the Reader or its credentials.
  limit.cleanup = setTimeout(() => {
    if (processLimits.get(key) === limit) processLimits.delete(key);
  }, MAX_RETRY_AFTER_MS + 1).unref();
}

/** The Reader's deadline uses the same wall clock as the durable schedule. */
export class GitHubCooldownError extends ProviderError {
  constructor(wait: number, readonly blockedUntil: number) {
    super('rate_limit', wait);
  }
}

export class GitHubDetailNotFoundError extends ProviderError {
  readonly detailNotFound = true;
  constructor() { super('invalid_response'); }
}

export interface GitHubOptions {
  allowedRepositories?: () => readonly string[];
  /** Omit only for explicitly anonymous public reads. */
  token?: () => Promise<string | null>;
  fetch?: HttpClient;
  timeoutMs?: number;
  now?: () => number;
  elapsed?: () => number;
  /** Opt an injected elapsed clock into persistence only if it shares this origin across processes. */
  bootId?: string;
  cooldown?: GitHubCooldown;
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
  private readonly elapsed: () => number;
  private readonly limits = new Map<string, Limit>();
  constructor(private readonly options: GitHubOptions = {}) {
    this.now = options.now ?? Date.now;
    this.elapsed = options.elapsed ?? options.now ?? (() => Number(process.hrtime.bigint() / 1_000_000n));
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

  async *listOpen(repository: string, signal: AbortSignal, cooldown?: GitHubCooldown): AsyncGenerator<PullRequest> {
    const budget = { remaining: MAX_LIST_REQUESTS };
    const emitted = new Set<number>();
    const read = async (page: number) => {
      const { data, more } = await this.page(repository, { page, budget }, signal, cooldown);
      if (!Array.isArray(data) || data.length > PAGE_SIZE || (more && !data.length)) invalid();
      const pulls = data.map(row => {
        if (object(row).state !== 'open') invalid();
        return pullRequest(repository, row);
      });
      return { pulls, more };
    };

    for (let scan = 0; scan < MAX_SCANS; scan++) {
      const seen = new Set<number>();
      let current = await read(1);
      for (let page = 1; ; page++) {
        let next;
        if (current.more && current.pulls.length === PAGE_SIZE) {
          // A close can shift an unseen PR behind the next offset without any duplicate.
          // Bracket the next read with matching page identities, or restart at page one.
          next = await read(page + 1);
          const check = await read(page);
          if (!check.more || current.pulls.some((pr, i) => pr.number !== check.pulls[i]?.number)) break;
        }
        if (page > 1 && !current.pulls.length) invalid();
        for (const pr of current.pulls) {
          signal.throwIfAborted();
          if (seen.has(pr.number)) invalid();
          seen.add(pr.number);
          if (emitted.has(pr.number)) continue;
          emitted.add(pr.number);
          yield pr;
        }
        if (!current.more) return;
        current = next ?? await read(page + 1);
      }
    }
    invalid();
  }

  async get(repository: string, number: number, signal: AbortSignal, cooldown?: GitHubCooldown): Promise<PullRequest> {
    if (!Number.isSafeInteger(number) || number <= 0) invalid();
    const { data } = await this.page(repository, { number }, signal, cooldown);
    const result = pullRequest(repository, data);
    if (result.number !== number) invalid();
    return result;
  }

  private checkLimit({ connection, cooldown, limits, key, boot }: Gate) {
    const local = limits.get(key);
    const wall = Math.max(local?.wall ?? 0, cooldown?.read(connection) ?? 0);
    const persisted = boot && wall > 0 ? cooldown?.readElapsed?.(connection, boot) : undefined;
    const elapsed = Math.max(local?.elapsed ?? 0, persisted ?? 0);
    const now = this.now();
    const wait = Math.ceil(Math.max(wall - now, elapsed - this.elapsed()));
    // A local recheck is not a new server response. Never project elapsed time
    // onto a corrected wall clock and persist that projection as a new deadline.
    if (wait > 0) throw new GitHubCooldownError(wait, wall);
    clearTimeout(local?.cleanup);
    limits.delete(key);
  }

  private observe(response: Response, target: Target, gate: Gate) {
    const { connection, cooldown, limits, key } = gate;
    const now = this.now();
    const serverDate = Date.parse(response.headers.get('date') ?? '');
    const reference = Number.isFinite(serverDate) ? serverDate : now;
    const extend = (wait: number) => {
      const local = limits.get(key);
      const wall = Math.max(local?.wall ?? 0, now + wait);
      const elapsed = Math.max(local?.elapsed ?? 0, this.elapsed() + wait);
      remember(gate, { wall, elapsed });
      cooldown?.extend(connection, wall, gate.boot ? { boot: gate.boot, until: Math.ceil(elapsed) } : undefined);
    };
    try {
      checkStatus(response, reference);
    } catch (error) {
      if (response.status === 404 && 'number' in target) throw new GitHubDetailNotFoundError();
      if (error instanceof ProviderError && error.code === 'rate_limit') {
        extend(error.retryAfterMs ?? 60_000);
        if (cooldown) this.checkLimit(gate);
      }
      throw error;
    }
    if (response.headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
      extend(reset > reference ? Math.min(Math.ceil(reset - reference), MAX_RETRY_AFTER_MS) : 60_000);
    }
    return response;
  }

  private async page(repository: string, target: Target, signal: AbortSignal, fallback?: GitHubCooldown) {
    const cooldown = this.options.cooldown ?? fallback;
    if (!RepositorySchema.safeParse(repository).success) invalid();
    const suffix = 'number' in target ? '/' + target.number
      : '?state=open&sort=created&direction=asc&per_page=' + PAGE_SIZE + '&page=' + target.page;
    const url = this.listUrl(repository) + suffix;
    const path = url.split('?')[0]!;
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw new ProviderError('cancelled');
      if (!this.canRead(repository, 'GET', path)) throw new ProviderError('auth_required');
      if ('page' in target && target.budget.remaining-- <= 0) invalid();
      const deadline = AbortSignal.timeout(this.options.timeoutMs ?? 20_000);
      const combined = AbortSignal.any([signal, deadline]);
      try {
        const headers: Record<string, string> = {
          Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'Turnstone',
        };
        let connection = 'anonymous';
        if (this.options.token) {
          const token = await abortable(this.options.token(), combined);
          if (!token) throw new ProviderError('auth_required');
          headers.Authorization = 'Bearer ' + token;
          connection = createHash('sha256').update('github:rest:').update(token).digest('hex');
        }
        combined.throwIfAborted();
        if (!this.canRead(repository, 'GET', path)) throw new ProviderError('auth_required');
        const scope = cooldown?.processScope?.();
        const origin = cooldown?.readElapsed && (this.options.bootId ??
          (this.options.now || this.options.elapsed ? null : systemBoot()));
        // Bind the opaque tag to the connection. Neither it nor the kernel UUID crosses IPC.
        const boot = origin ? createHash('sha256').update(connection + ':' + origin).digest('hex') : undefined;
        const gate = {
          connection, cooldown, boot, limits: scope === undefined ? this.limits : processLimits,
          key: scope === undefined ? connection : scope + ':' + (boot ?? connection),
        };
        this.checkLimit(gate);
        // Record response headers even when a cancelled consumer no longer needs the body.
        const response = await abortable((this.options.fetch ?? fetch)(url, {
          method: 'GET', redirect: 'error', headers, signal: combined,
        }).then(response => this.observe(response, target, gate)), combined);
        // Never follow the URL in Link; rebuild the next page on the pinned host.
        const more = /;\s*rel="next"/i.test(response.headers.get('link') ?? '');
        return { data: await json(response, combined), more };
      } catch (cause) {
        if (signal.aborted) throw new ProviderError('cancelled');
        const error = deadline.aborted ? new ProviderError('timeout')
          : cause instanceof ProviderError ? cause : new ProviderError('unavailable');
        if (attempt >= 2 || (error.code !== 'timeout' && error.code !== 'unavailable')) throw error;
        await delay(250 * 2 ** attempt * (1 + Math.random()), undefined, { signal }).catch(() => {
          throw new ProviderError('cancelled');
        });
      }
    }
  }
}
