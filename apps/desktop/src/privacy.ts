import type { RuntimeEvent } from '@turnstone/shared';

const hidden = '[非表示]';

export function redact(text: string, secrets: readonly string[] = []): string {
  for (const value of secrets) {
    if (value) text = text.replaceAll(value, hidden);
  }
  return text
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|eyJ|xox[baprs]-)[\w.-]+/gi, hidden)
    .replace(/\bBearer\s+[^\s"',;]+/gi, hidden)
    .replace(/(?:cookie|authorization)["']?\s*[:=][^\r\n]*/gi, hidden)
    .replace(/(?:api[ _-]?key|password|secret|token|[?&#]code)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|["']?[^\s"'&,;]+)/gi, hidden)
    .replace(/\bcode["']?\s*[:=]\s*["']?[^\s"'&,;]+/gi, match =>
      /^code\s*[:=]\s*-?\d{1,3}(?![\w-]|\.[\w-])/i.test(match) ? match : hidden)
    .replace(/https?:\/\/[^\s/@]+@/gi, hidden);
}

// Only traverse validated, acyclic DTOs. Never serialize raw diagnostics or errors.
export function publicData<T>(data: T, secrets: readonly string[] = []): T {
  return JSON.parse(JSON.stringify(data, (key, value) => {
    if (value instanceof Error) return hidden;
    if (key === 'repository' && typeof value === 'string') {
      // Preserve owner/repository syntax and short names like acme/sk-tools.
      return value.split('/').map(part => {
        if (/^(?:sk-|gh[pousr]_|github_pat_|eyJ)[\w.-]{1,11}$/i.test(part) &&
            !secrets.some(secret => secret && part.includes(secret))) return part;
        return redact(part, secrets) === part ? part : 'redacted';
      }).join('/');
    }
    if (/^(env|headers|authorization|cookie|setcookie|password|(?:access|refresh|id)?token|apikey|(?:client)?secret)$/i
      .test(key.replace(/[ _-]/g, ''))) return hidden;
    return typeof value === 'string' ? redact(value, secrets) : value;
  })) as T;
}

// Keep context across deltas: a token or authorization header may span frames.
// Once a sensitive prefix appears, defer that attempt to the sanitized final message.
export function deltaFilter(secrets: readonly string[] = []) {
  let tail: string | null = '';
  let pending = '';
  return (text: string): string => {
    if (tail === null) return '';
    const chunk = pending + text;
    const combined = tail + chunk;
    if (redact(combined, secrets) !== combined) {
      tail = null;
      pending = '';
      return hidden;
    }
    // Do not publish even a partial known key before the next frame disambiguates it.
    let keep = 0;
    for (const secret of secrets) {
      for (let n = Math.min(chunk.length, secret.length - 1); n > keep; n--) {
        if (chunk.endsWith(secret.slice(0, n))) {
          keep = n;
          break;
        }
      }
    }
    pending = chunk.slice(chunk.length - keep);
    const safe = chunk.slice(0, chunk.length - keep);
    tail = (tail + safe).slice(-512);
    return safe;
  };
}

export function eventFilter(secrets: readonly string[]) {
  const tails = new Map<string, { attempt: number; filter: ReturnType<typeof deltaFilter> }>();
  return (event: RuntimeEvent): RuntimeEvent => {
    if (event.type === 'run.status' && event.status !== 'running') tails.delete(event.runId);
    if (event.type !== 'run.delta') return publicData(event, secrets);
    let current = tails.get(event.runId);
    if (current && current.attempt > event.attempt) return publicData({ ...event, text: '' }, secrets);
    if (!current || current.attempt !== event.attempt) {
      current = { attempt: event.attempt, filter: deltaFilter(secrets) };
      tails.set(event.runId, current);
    }
    return publicData({ ...event, text: current.filter(event.text) }, secrets);
  };
}
