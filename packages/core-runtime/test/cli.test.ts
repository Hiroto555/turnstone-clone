import { createServer } from 'node:net';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { createCliProvider } from '../src/index.js';
import { seed, serve } from './fixtures.js';

it('drains stderr, decodes split UTF-8 and requires a valid terminal frame', async () => {
  const script = `
    let input = '';
    process.stdin.on('data', d => input += d);
    process.stdin.on('end', () => {
      process.stderr.write('a'.repeat(2_000_000), () => {
        const data = Buffer.from(JSON.stringify({type:'done',text:'東京'}) + '\\n');
        if (JSON.parse(input).messages.at(-1).content === 'partial') {
          process.stdout.write(data.subarray(0, 5));
        } else {
          const split = data.indexOf('東') + 1;
          process.stdout.write(data.subarray(0, split));
          setImmediate(() => process.stdout.write(data.subarray(split)));
        }
      });
    });
  `;
  const { store } = await serve({ providers: [createCliProvider('mock', process.execPath, ['-e', script], 50)] });
  const { input } = seed(store);
  const ok = store.startRun('ok', input);
  const partial = store.startRun('partial', { ...input, prompt: 'partial' });
  await expect.poll(() => store.getRun(ok.id).result).toBe('東京');
  await expect.poll(() => store.getRun(partial.id).errorCode).toBe('invalid_response');
});

it.each(['normal', 'cancel', 'timeout', 'shutdown'])(
  'stops a TERM-resistant grandchild even after launcher exit: %s', async mode => {
    const grandchild = `
      process.on('SIGTERM', () => {});
      const server = require('node:net').createServer();
      server.listen(0, '127.0.0.1', () => {
        console.log(JSON.stringify({type:'delta',text:String(server.address().port)}));
        if (process.argv[1] === 'normal') console.log(JSON.stringify({type:'done',text:'ok'}));
      });
      setTimeout(() => process.exit(1), 15000).unref();
    `;
    const launcher = `
      const child = require('node:child_process').spawn(process.execPath,
        ['-e', process.argv[1], process.argv[2]], {stdio:'inherit'});
      child.unref();
    `;
    const provider = createCliProvider('mock', process.execPath, ['-e', launcher, grandchild, mode], 50);
    const { store, call, close } = await serve({ providers: [provider], idleTimeoutMs: 1000 });
    const { input, threadId } = seed(store);
    const run = store.startRun('run', input);
    const port = () => {
      const event = store.events(threadId).find(event => event.type === 'run.delta');
      return event?.type === 'run.delta' ? Number(event.text) : undefined;
    };
    await expect.poll(port, { timeout: 3000 }).toBeGreaterThan(0);
    const address = port()!;
    if (mode === 'cancel') await call('cancelRun', { runId: run.id });
    if (mode === 'normal') await expect.poll(() => store.getRun(run.id).status).toBe('succeeded');
    if (mode === 'timeout') await expect.poll(() => store.getRun(run.id).errorCode, { timeout: 3000 }).toBe('timeout');
    await close();
    const server = createServer();
    server.listen(address, '127.0.0.1');
    await once(server, 'listening');
    server.close();
  }, 6000,
);
