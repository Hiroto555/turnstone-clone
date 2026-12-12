import { readFileSync } from 'node:fs';

export { canTransition, http, sse } from '@turnstone/shared';
export type { Run, RuntimeEvent } from '@turnstone/shared';

export function readSchema(): string {
  return readFileSync(new URL(import.meta.resolve('@turnstone/shared/schema.sql')), 'utf8');
}
