import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import process from 'node:process';
import { URL } from 'node:url';

// Exercise the actual sources in a fresh Node process, including before pnpm build.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('./') && specifier.endsWith('.js') &&
        context.parentURL?.startsWith(new URL('../src/', import.meta.url).href)) {
      specifier = specifier.slice(0, -3) + '.ts';
    }
    return next(specifier, context);
  },
});

const { createBrainStore } = await import('../src/index.ts');
const [root, when] = process.argv.slice(2);
const store = createBrainStore(root);
const input = readFileSync(0, 'utf8');
const proposal = input ? JSON.parse(input) : {
  base: await store.read({ kind: 'shared' }),
  changes: [{ op: 'delete', id: 'a' }],
};
const rename = fs.rename;
fs.rename = async (from, to) => {
  const target = when === 'index' ? '.shared.md.state.json' : 'shared.md';
  if (!to.endsWith(target)) return rename(from, to);
  if (when === 'after') await rename(from, to);
  process.kill(process.pid, 'SIGKILL');
};
await store.commit(proposal, 'key');
throw new Error('Did not reach crash barrier');
