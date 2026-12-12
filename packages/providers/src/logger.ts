const masked = '[REDACTED]';
const identifiers = new Set(['operation', 'correlationId', 'runId', 'connectionId', 'status', 'code']);
const metrics = new Set(['operationId', 'durationMs', 'retryAfterMs', 'attempt']);

export function createLogger(write: (line: string) => void, knownSecrets: () => readonly string[] = () => []) {
  return (level: 'debug' | 'info' | 'warn' | 'error', fields: Record<string, unknown>): void => {
    const secrets = knownSecrets().filter(Boolean);
    const ancestors = new Set<object>();
    let budget = 128;

    function identifier(value: unknown) {
      if (typeof value !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(value) ||
          /sk-|github_pat_|gh[pousr]_|bearer|^eyJ|^xox[baprs]-/i.test(value) ||
          secrets.some(secret => value.includes(secret))) return masked;
      return value;
    }

    function clean(value: unknown, depth = 0): unknown {
      if (!value || typeof value !== 'object' || value instanceof Error ||
          ancestors.has(value) || depth > 6 || --budget < 0) return masked;
      ancestors.add(value);
      try {
        if (Array.isArray(value)) return value.slice(0, 32).map(item => clean(item, depth + 1));
        const result: Record<string, unknown> = {};
        for (const key of Object.keys(value)) {
          const field = Object.getOwnPropertyDescriptor(value, key)?.value;
          if (identifiers.has(key)) result[key] = identifier(field);
          else if (metrics.has(key) && Number.isSafeInteger(field)) result[key] = field;
          else if (key === 'details') result.details = clean(field, depth + 1);
        }
        return result;
      } finally {
        ancestors.delete(value);
      }
    }
    write(JSON.stringify({ timestamp: Date.now(), level: identifier(level), fields: clean(fields) }));
  };
}
