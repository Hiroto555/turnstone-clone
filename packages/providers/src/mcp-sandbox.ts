import { createHash } from 'node:crypto';
import { withMcpSession, type McpTransport } from './mcp-transport.js';
import {
  publicId, type McpBindings, type McpCall, type McpRegistration, type McpWrite, type Operation, type OperationInput,
} from './operation-ledger.js';
import { abortable, invalid, object, ProviderError } from './stream.js';

export type { McpTransport };
export type { McpCall, McpRegistration, McpWrite };
type Fields = Readonly<Record<string, 'id' | 'integer' | 'boolean' | 'text'>>;
type Data = Readonly<Record<string, string | boolean | number>>;

/** Only registered, flat, public DTOs. Never infer authority from server annotations. */
export type McpTool = { name: string; input: Fields } & (
  | { kind: 'read-only'; output: Fields }
  | { kind: 'external-write' }
);
export interface McpApprovalScope extends OperationInput {
  account: string;
  version: string;
  tool: string;
  arguments: Data;
}

export interface McpOptions extends McpBindings {
  target: string;
  account: string;
  /** Host-controlled revision of the endpoint, account grants and tool definitions. */
  version: string;
  transport: McpTransport;
  tools: readonly McpTool[];
  /** Trusted host UI, never reachable via tools/call. */
  approve: (scope: Readonly<McpApprovalScope>, signal: AbortSignal) => Promise<boolean>;
  timeoutMs?: number;
}

/** Only Core supplies lease ownership, profile storage and the combined secret filter. */
export function registerMcpWrites(options: Omit<McpOptions, 'ledger' | 'isCurrent'>,
  planWrite: McpRegistration['planWrite']): McpRegistration {
  return {
    planWrite, knownSecrets: options.knownSecrets,
    sandbox: bindings => new McpSandbox({ ...options, ...bindings }),
  };
}

declare const permit: unique symbol;
export type McpApproval = { readonly [permit]: true };
interface Grant { scope: McpApprovalScope; signal: AbortSignal; expires: number; wallDeadline: number }

function checkPublic(text: string, secrets: readonly string[]) {
  if (/\b(?:sk-|github_pat_|gh[pousr]_|bearer\s|eyJ|xox[baprs]-)|(?:api[_-]?key|token|password|secret|cookie|authorization)["']?\s*[:=]/i.test(text)
      || secrets.some(secret => secret && text.includes(secret))) invalid();
}

function dto(fields: Fields, value: unknown, secrets: readonly string[]): Data {
  const input = object(value);
  const keys = Object.keys(fields).sort();
  if (keys.length > 32 || Object.keys(input).length !== keys.length) invalid();
  const data: Record<string, string | boolean | number> = Object.create(null);
  for (const key of keys) {
    if (!publicId(key) || /token|secret|password|credential|cookie|authorization|^auth$|api[_-]?key|private[_-]?key/i.test(key)) invalid();
    const field: unknown = Object.getOwnPropertyDescriptor(input, key)?.value;
    switch (fields[key]) {
      case 'integer': if (typeof field !== 'number' || !Number.isSafeInteger(field)) invalid(); break;
      case 'boolean': if (typeof field !== 'boolean') invalid(); break;
      case 'id': if (!publicId(field)) invalid(); break;
      case 'text': if (typeof field !== 'string' || Buffer.byteLength(field) > 4096) invalid(); break;
      default: invalid();
    }
    checkPublic(key, secrets);
    checkPublic(String(field), secrets);
    data[key] = field;
  }
  return Object.freeze(data);
}

function extract(reply: Record<string, unknown>, fields: Fields, secrets: readonly string[]) {
  if (!Array.isArray(reply.content) || ('isError' in reply && reply.isError !== false)) invalid();
  // Raw text, annotations, images, resources and _meta never cross the provider boundary.
  return dto(fields, reply.structuredContent, secrets);
}

const maxActive = 8;

/** One immutable trusted registration per host connection. Revoke on disconnect or config change. */
export class McpSandbox {
  readonly #options: McpOptions;
  readonly #tools = new Map<string, McpTool>();
  readonly #grants = new WeakMap<McpApproval, Grant>();
  readonly #closed = new AbortController();
  #finish!: () => void;
  readonly #drained = new Promise<void>(resolve => { this.#finish = resolve; });
  #active = 0;

  constructor(options: McpOptions) {
    if (![options.target, options.account, options.version].every(publicId) ||
        !['stdio', 'http'].includes(options.transport.kind)) invalid();
    this.#options = { ...options, transport: { ...options.transport } };
    for (const tool of options.tools) {
      if (!publicId(tool.name) || this.#tools.has(tool.name) ||
          !['read-only', 'external-write'].includes(tool.kind)) invalid();
      this.#tools.set(tool.name, structuredClone(tool));
    }
  }

  /** Revoke outstanding approvals and wait for child cleanup and ledger settlement. */
  close() {
    this.#closed.abort();
    if (!this.#active) this.#finish();
    return this.#drained;
  }

  private async limited<T>(signal: AbortSignal, task: (active: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#active >= maxActive) throw new ProviderError('unavailable');
    const deadline = AbortSignal.timeout(this.#options.timeoutMs ?? 30_000);
    const active = AbortSignal.any([signal, this.#closed.signal, deadline]);
    this.#active++;
    try {
      active.throwIfAborted();
      return await task(active);
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'auth_required') throw new ProviderError('auth_required');
      throw new ProviderError(deadline.aborted ? 'timeout' : 'unavailable');
    } finally {
      this.#active--;
      if (this.#closed.signal.aborted && !this.#active) this.#finish();
    }
  }

  private scope({ operationId, runId, attempt, tool, arguments: args }: McpWrite): McpApprovalScope {
    const { target, version, account, transport, knownSecrets, isCurrent } = this.#options;
    const policy = this.#tools.get(tool);
    if (policy?.kind !== 'external-write' || !publicId(operationId) || !publicId(runId) ||
        !Number.isSafeInteger(attempt) || attempt < 1 || isCurrent(runId, attempt) !== true) invalid();
    const secrets = knownSecrets();
    for (const id of [target, version, account, operationId, runId, tool]) checkPublic(id, secrets);
    const data = dto(policy.input, args, secrets);
    const location = transport.kind === 'http' ? transport.endpoint : transport.launcher;
    // Permission revisions invalidate approvals, not evidence of an unresolved effect.
    const inputHash = createHash('sha256').update(JSON.stringify([
      target, account, transport.kind, location, tool, data,
    ])).digest('hex');
    return Object.freeze({ target, account, version, operationId, runId, attempt, tool, arguments: data, inputHash });
  }

  requestApproval(request: McpWrite, signal: AbortSignal): Promise<McpApproval> {
    return this.limited(signal, async active => {
      const scope = this.scope(request);
      if (await abortable(this.#options.approve(scope, active), active) !== true) throw new ProviderError('auth_required');
      active.throwIfAborted();
      const token = Object.freeze({}) as McpApproval;
      this.#grants.set(token, { scope, signal, expires: performance.now() + 30_000, wallDeadline: Date.now() + 30_000 });
      return token;
    });
  }

  read(request: McpCall, signal: AbortSignal): Promise<Data> {
    return this.limited(signal, async active => {
      const { transport, knownSecrets } = this.#options;
      const tool = this.#tools.get(request.tool);
      if (tool?.kind !== 'read-only') invalid();
      const args = dto(tool.input, request.arguments, knownSecrets());
      return withMcpSession(transport, active, async (call, credentials) => {
        const secrets = [...knownSecrets(), ...credentials];
        checkPublic(tool.name, secrets);
        dto(tool.input, args, secrets);
        active.throwIfAborted();
        const reply = await call({ name: tool.name, arguments: args });
        active.throwIfAborted();
        return extract(reply, tool.output, [...secrets, ...knownSecrets()]);
      });
    });
  }

  async approveAndWrite(request: McpWrite, signal: AbortSignal): Promise<Operation | 'busy'> {
    // Only pre-approval capacity pressure is safe to reschedule.
    if (this.#active >= maxActive) return 'busy';
    const grant = await this.requestApproval(request, signal);
    return this.write(request, grant, signal);
  }

  async write(request: McpWrite, token: McpApproval, signal: AbortSignal): Promise<Operation> {
    const grant = this.#grants.get(token);
    if (!grant) throw new ProviderError('auth_required');
    this.#grants.delete(token);
    return this.limited(AbortSignal.any([signal, grant.signal]), async active => {
      const { ledger, transport, knownSecrets, isCurrent } = this.#options;
      const scope = this.scope(request);
      const { operationId, inputHash, runId, attempt, tool, arguments: args } = scope;
      const authorize = () => {
        if (active.aborted || performance.now() >= grant.expires || Date.now() >= grant.wallDeadline ||
            isCurrent(runId, attempt) !== true)
          throw new ProviderError('auth_required');
      };
      if (grant.scope.version !== scope.version || grant.scope.operationId !== operationId || grant.scope.inputHash !== inputHash ||
          grant.scope.runId !== runId || grant.scope.attempt !== attempt) throw new ProviderError('auth_required');
      authorize();
      const previous = ledger.get(operationId);
      if (previous) {
        if (previous.inputHash !== inputHash || previous.target !== scope.target) invalid();
        return previous;
      }
      return withMcpSession(transport, active, async (call, credentials) => {
        const secrets = [...knownSecrets(), ...credentials];
        for (const field of [tool, operationId, runId, scope.target, ...Object.keys(args), ...Object.values(args)])
          checkPublic(String(field), secrets);
        authorize();
        const claim = ledger.claim(scope);
        if (!claim) return ledger.get(operationId)!;
        return claim.dispatch(async () => {
          authorize();
          const reply = await call({ name: tool, arguments: args }, operationId);
          const { externalRef } = extract(reply, { externalRef: 'id' }, [...secrets, ...knownSecrets()]);
          if (active.aborted || isCurrent(runId, attempt) !== true || typeof externalRef !== 'string')
            return { state: 'uncertain' };
          return { state: 'confirmed', externalRef };
        });
      });
    });
  }
}
