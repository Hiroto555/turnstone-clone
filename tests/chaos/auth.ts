import { AuthStatusSchema, type AuthStatus } from '../../packages/shared/dist/index.js';

// Only synthetic generation counters cross the mock keychain boundary.
export interface Grant {
  generation: number;
  state: 'expired' | 'refreshing' | 'ready' | 'signed_out';
}

export interface AuthIO {
  read(account: string): Grant;
  save(account: string, grant: Grant): void;
  rotate(account: string, generation: number): Promise<void>;
}

export interface AuthTarget {
  refresh(account: string, caller: string, observedGeneration: number): Promise<AuthStatus>;
  logout(account: string): Promise<void>;
}

export function referenceAuth(io: AuthIO): AuthTarget {
  const pending = new Map<string, Promise<AuthStatus>>();
  const status = (value: AuthStatus['status']) =>
    AuthStatusSchema.parse({ provider: 'chatgpt', status: value });

  async function rotate(account: string, generation: number) {
    io.save(account, { generation, state: 'refreshing' });
    try {
      await io.rotate(account, generation);
      const current = io.read(account);
      if (current.generation !== generation || current.state !== 'refreshing') {
        return status(current.state === 'ready' ? 'ready' : 'signed_out');
      }
      io.save(account, { generation: generation + 1, state: 'ready' });
      return status('ready');
    } catch {
      // The issuer may already have consumed this generation. Keep its marker.
      return status('reauth_required');
    }
  }

  return {
    async refresh(account, _caller, observedGeneration) {
      const { state, generation } = io.read(account);
      if (state === 'ready' || state === 'signed_out') return status(state);
      const key = JSON.stringify([account, generation]);
      const active = pending.get(key);
      if (active) return active;
      if (state === 'refreshing' || generation !== observedGeneration) return status('reauth_required');
      const request = rotate(account, generation).finally(() => pending.delete(key));
      pending.set(key, request);
      return request;
    },
    async logout(account) {
      io.save(account, { generation: io.read(account).generation + 1, state: 'signed_out' });
    },
  };
}

export type Sink = 'structured log' | 'UI' | 'history' | 'SSE replay';
export type Diagnose = (record: unknown, emit: (sink: Sink, data: unknown) => void) => Promise<void>;

export const referenceDiagnostics: Diagnose = async (record, emit) => {
  // Emit allowlisted fields only. Unknown input may be cyclic or unserializable.
  const { operationId, code, details } = record as Record<string, unknown>;
  if (typeof operationId !== 'number' || code !== 'auth_required') throw new Error('Bad diagnostic');
  const safe = {
    operationId, code,
    details: Array.isArray(details) ? details.map(item => ({ durationMs: Number(item.durationMs) })) : [],
  };
  emit('structured log', JSON.stringify(safe));
  emit('UI', { operationId, code });
  emit('history', structuredClone(safe));
  emit('SSE replay', JSON.stringify(safe));
};
