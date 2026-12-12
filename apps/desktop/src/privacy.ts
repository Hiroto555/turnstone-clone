import type { RuntimeEvent } from '@turnstone/shared';

const hidden = '[非表示]';

export function redact(text: string, secrets: readonly string[] = []): string {
  for (const value of secrets) {
    if (value) text = text.replaceAll(value, hidden);
  }
  return text
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|eyJ)[\w.-]+/gi, hidden)
    .replace(/\bBearer\s+[^\s"',;]+/gi, hidden)
    .replace(/(?:cookie|authorization)["']?\s*[:=][^\r\n]*/gi, hidden)
    .replace(/(?:api[_-]?key|password|secret|(?:access|refresh|id)[_-]?token|token|[?&#]code)["']?\s*[:=]\s*["']?[^\s"'&,;]+/gi, hidden)
    .replace(/\bcode["']?\s*[:=]\s*["']?[^\s"'&,;]+/gi, match =>
      /^code\s*[:=]\s*-?\d{1,3}(?![\w-]|\.[\w-])/i.test(match) ? match : hidden)
    .replace(/https?:\/\/[^\s/@]+@/gi, hidden);
}

// Only traverse validated, acyclic DTOs. Never serialize raw diagnostics or errors.
export function publicData<T>(data: T, secrets: readonly string[] = []): T {
  return JSON.parse(JSON.stringify(data, (key, value) => {
    if (key === 'repository' && typeof value === 'string') {
      // Preserve owner/repository syntax and short names like acme/sk-tools.
      return value.split('/').map(part => {
        if (/^(?:sk-|gh[pousr]_|github_pat_|eyJ)[\w.-]{1,11}$/i.test(part) && !secrets.includes(part)) return part;
        return redact(part, secrets) === part ? part : 'redacted';
      }).join('/');
    }
    if (/^(env|headers|authorization|cookie|password|(?:(access|refresh|id)[_-]?)?token|api[_-]?key|secret)$/i.test(key)) return hidden;
    return typeof value === 'string' ? redact(value, secrets) : value;
  })) as T;
}

// Keep context across deltas: a token or authorization header may span frames.
// Once a sensitive prefix appears, defer that attempt to the sanitized final message.
export function eventFilter(secrets: readonly string[]) {
  const tails = new Map<string, string | null>();
  return (event: RuntimeEvent): RuntimeEvent => {
    if (event.type === 'run.status' && event.status !== 'running') tails.delete(event.runId);
    if (event.type !== 'run.delta') return publicData(event, secrets);
    const previous = tails.get(event.runId);
    const combined = (previous ?? '') + event.text;
    const sensitive = previous === null || redact(combined, secrets) !== combined;
    tails.set(event.runId, sensitive ? null : combined.slice(-256));
    return publicData({ ...event, text: sensitive ? (previous === null ? '' : hidden) : event.text }, secrets);
  };
}
