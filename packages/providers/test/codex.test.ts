import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { CodexProvider } from '../src/index.js';

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
});

async function fixture(mode = 'ok') {
  const codexHome = await mkdtemp(join(tmpdir(), 'turnstone-codex-'));
  homes.push(codexHome);
  const executable = join(codexHome, 'fake.cjs');
  const openExternal = vi.fn<(url: string) => Promise<void>>(async () => {});
  await writeFile(executable, fakeServer, { mode: 0o700 });
  await writeFile(join(codexHome, 'mode'), mode);
  const options = { codexHome, executable, openExternal };
  return { options, openExternal, provider: new CodexProvider(options),
    capture: () => readFile(join(codexHome, 'capture'), 'utf8') };
}

async function collect(provider: CodexProvider, signal = new AbortController().signal) {
  const events = [];
  for await (const event of provider.stream({
    runId: 'r', model: 'chosen', messages: [
      { role: 'system', content: 'instructions' },
      ...Array.from({ length: 500 }, (_, i) => ({ role: 'assistant' as const, content: 'reply-' + i })),
      { role: 'user', content: 'current' },
    ],
  }, signal)) events.push(event);
  return events;
}

it('uses keyring and ephemeral threads, reassembles split stdout and ignores unrelated/duplicate events', async () => {
  const { provider, capture } = await fixture();
  expect(await collect(provider)).toEqual([{ type: 'delta', text: '東京' }, { type: 'done', text: '東京' }]);
  const [cli, ...messages] = (await capture()).trim().split('\n').map(line => JSON.parse(line));
  expect(cli).toContain('cli_auth_credentials_store="keyring"');
  expect(cli).toContain('forced_login_method="chatgpt"');
  expect(cli).toContain('features.shell_tool=false');
  expect(messages.map(m => m.method)).toEqual(['initialize', 'initialized', 'account/read', 'thread/start', 'turn/start']);
  expect(messages[3].params).toMatchObject({ ephemeral: true, model: 'chosen', sandbox: 'read-only', approvalPolicy: 'never' });
  expect(messages[3].params.developerInstructions).toContain('instructions');
  const text = messages[4].params.input[0].text;
  expect(text).not.toContain('reply-0');
  expect(text).toContain('reply-499');
  expect(text.match(/current/g)).toHaveLength(1);
});

it.each([
  ['truncated', 'invalid_response'], ['oversize', 'invalid_response'], ['failed', 'rate_limit'],
  ['apiKey', 'auth_required'], ['expired', 'auth_required'], ['approval', 'unavailable'],
])('fails closed on %s with exactly one terminal', async (mode, code) => {
  const { provider } = await fixture(mode);
  expect(await collect(provider)).toEqual([{ type: 'error', code }]);
  if (mode === 'expired') expect((await provider.status()).status).toBe('reauth_required');
});

it.each(['early128', 'early129', 'earlyBytes', 'oversizeUtf8', 'partialUtf8', 'stringId', 'reverse'])(
  'bounds pre-response notifications and rejects bad framing or IDs (%s)', async mode => {
    const { provider } = await fixture(mode);
    const events = await collect(provider);
    expect(events).toEqual(mode === 'early128'
      ? [{ type: 'delta', text: '東京' }, { type: 'done', text: '東京' }]
      : [{ type: 'error', code: mode === 'reverse' ? 'unavailable' : 'invalid_response' }]);
    expect((await provider.status()).status).toBe('ready');
  });

it.each([false, true])('drains 32 MiB of stderr during a blocked write and early stdin close (abort: %s)', async abort => {
  const { options, provider } = await fixture('flood');
  const controller = new AbortController();
  const uncaught = vi.fn();
  process.on('uncaughtExceptionMonitor', uncaught);
  try {
    const stream = provider.stream({
      runId: 'r', model: 'chosen', messages: [{ role: 'user', content: '\0'.repeat(240_000) }],
    }, controller.signal);
    const terminal = stream.next();
    await vi.waitFor(async () => {
      expect(await readFile(join(options.codexHome, 'closed'), 'utf8')).toBe('closed');
    }, { interval: 5, timeout: 5000 });
    if (abort) controller.abort();
    expect(await terminal).toEqual({ done: false, value: {
      type: 'error', code: abort ? 'cancelled' : 'unavailable',
    } });
    expect((await stream.next()).done).toBe(true);
    expect((await provider.status()).status).toBe('ready');
    expect(uncaught).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    await provider.drain();
    process.off('uncaughtExceptionMonitor', uncaught);
  }
}, 10_000);

it.each([
  ['rpcQuota', { code: 'rate_limit', retryAfterMs: 12_345 }],
  ['taggedQuota', { code: 'rate_limit', retryAfterMs: 86_400_000 }],
  ['turnQuota', { code: 'rate_limit', retryAfterMs: 12_345 }],
  ['badDelay', { code: 'rate_limit' }],
  ['oversizedInput', { code: 'invalid_response' }],
  ['disconnect', { code: 'unavailable' }],
  ['partialQuota', { code: 'rate_limit' }],
  ['partialDisconnect', { code: 'unavailable' }],
  ['partialCancel', { code: 'cancelled' }],
] as const)('classifies %s without resending a turn or exposing raw errors', async (mode, error) => {
  const { provider, capture } = await fixture(mode);
  const events = await collect(provider);
  expect(events).toEqual([
    ...(mode.startsWith('partial') ? [{ type: 'delta', text: 'partial' }] : []),
    { type: 'error', ...error },
  ]);
  expect((await capture()).match(/"turn\/start"/g)).toHaveLength(1);
});

it('drains an aborted CLI before runtime shutdown resolves', async () => {
  const { options, provider } = await fixture('pause');
  const c = new AbortController();
  const stream = provider.stream({
    runId: 'r', model: 'chosen', messages: [{ role: 'user', content: 'prompt' }],
  }, c.signal);
  expect((await stream.next()).value).toEqual({ type: 'delta', text: 'partial' });
  const pid = Number(await readFile(join(options.codexHome, 'pid'), 'utf8'));
  c.abort();
  try {
    await provider.drain();
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await stream.return(undefined);
  }
});

it.skipIf(process.platform === 'win32')('waits for the group after wrapper exit without touching another profile', async () => {
  const { options, provider } = await fixture('wrapper');
  const other = await fixture('pause');
  const input = { runId: 'r', model: 'chosen', messages: [{ role: 'user' as const, content: 'prompt' }] };
  const cancel = new AbortController();
  const stream = provider.stream(input, cancel.signal);
  const independent = other.provider.stream(input, new AbortController().signal);
  const writes = () => readFile(join(options.codexHome, 'writes'), 'utf8');
  try {
    expect((await independent.next()).value).toMatchObject({ type: 'delta' });
    expect((await stream.next()).value).toMatchObject({ type: 'delta' });
    const pid = Number(await readFile(join(options.codexHome, 'pid'), 'utf8'));
    const otherPid = Number(await readFile(join(other.options.codexHome, 'pid'), 'utf8'));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    await vi.waitFor(async () => expect((await writes()).length).toBeGreaterThan(1));
    cancel.abort();
    await provider.drain();
    expect(() => process.kill(-pid, 0)).toThrow();
    expect(() => process.kill(otherPid, 0)).not.toThrow();
    const final = await writes();
    expect((await new CodexProvider(options).status()).status).toBe('ready');
    await delay(80);
    expect(await writes()).toEqual(final);
  } finally {
    await Promise.all([provider.drain(), other.provider.drain()]);
    await Promise.all([stream.return(undefined), independent.return(undefined)]);
  }
});

it('kills the whole owner even while the caller is paused after a delta', async () => {
  const { options, provider } = await fixture('pause');
  const c = new AbortController();
  const stream = provider.stream({
    runId: 'r', model: 'chosen', messages: [{ role: 'user', content: 'prompt' }],
  }, c.signal);
  expect((await stream.next()).value).toEqual({ type: 'delta', text: 'partial' });
  const pid = Number(await readFile(join(options.codexHome, 'pid'), 'utf8'));
  c.abort();
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3000 });
  expect((await stream.next()).value).toEqual({ type: 'error', code: 'cancelled' });
});

it('only opens a matching official sign-in URL and checks the signed-in account', async () => {
  const { provider, openExternal } = await fixture();
  expect(await provider.signIn()).toEqual({ provider: 'chatgpt', status: 'ready' });
  expect(openExternal.mock.calls).toEqual([['https://auth.openai.com/oauth/authorize?state=test']]);
  expect((await provider.status()).status).toBe('ready');
  expect((await provider.signOut()).status).toBe('signed_out');
  const invalid = await fixture('badurl');
  expect((await invalid.provider.signIn()).status).toBe('unavailable');
  expect(invalid.openExternal).not.toHaveBeenCalled();
});

it.each(['missing-state', 'empty-state', 'duplicate-state'])('requires one OAuth state before opening (%s)', async mode => {
  const { provider, openExternal } = await fixture(mode);
  expect(await provider.signIn()).toEqual({ provider: 'chatgpt', status: 'unavailable' });
  expect(openExternal).not.toHaveBeenCalled();
});

it('cancels login without leaking OAuth data and releases the profile', async () => {
  const { provider, openExternal } = await fixture('hang-login');
  const abort = new AbortController();
  openExternal.mockImplementation(async () => abort.abort());
  expect(await provider.signIn(abort.signal)).toEqual({ provider: 'chatgpt', status: 'signed_out' });
  expect((await provider.status()).status).toBe('ready');
});

it('serializes app-server owners, bounds a hang and reaps an uncooperative CLI', async () => {
  const { options, capture } = await fixture('hang');
  const driver = new CodexProvider({ ...options, timeoutMs: 1000 });
  const running = collect(driver);
  await vi.waitFor(async () => expect(await capture()).toContain('turn/start'));
  const waiting = collect(new CodexProvider({ ...options, timeoutMs: 10 }));
  expect(await waiting).toEqual([{ type: 'error', code: 'timeout' }]);
  expect((await capture()).match(/"initialize"/g)).toHaveLength(1);
  expect(await running).toEqual([{ type: 'error', code: 'timeout' }]);
  const pid = Number(await readFile(join(options.codexHome, 'pid'), 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow();
}, 5000);

it('handles missing CLI without an uncaught process error', async () => {
  const { options } = await fixture();
  const driver = new CodexProvider({ ...options, executable: join(options.codexHome, 'missing') });
  expect(await driver.status()).toEqual({ provider: 'chatgpt', status: 'unavailable' });
  expect(await collect(driver)).toEqual([{ type: 'error', code: 'unavailable' }]);
  expect((await new CodexProvider(options).status()).status).toBe('ready');
});

it.each([['startupExit', 'unavailable'], ['startupPartial', 'invalid_response']])(
  'distinguishes no output from truncated output during initialize (%s)', async (mode, code) => {
    const { provider } = await fixture(mode);
    expect(await collect(provider)).toEqual([{ type: 'error', code }]);
  });

it('does not take over a profile on an inconclusive owner probe', async () => {
  const { options, provider, capture } = await fixture();
  expect((await provider.status()).status).toBe('ready');
  const pid = Number(await readFile(join(options.codexHome, 'pid'), 'utf8'));
  const probe = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
  });
  try {
    expect((await new CodexProvider(options).status()).status).toBe('unavailable');
    expect(probe.mock.calls).toEqual([[process.platform === 'win32' ? pid : -pid, 0]]);
    expect((await capture()).match(/"initialize"/g)).toHaveLength(1);
  } finally {
    probe.mockRestore();
  }
  expect((await provider.status()).status).toBe('ready');
});

const fakeServer = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const mode = fs.readFileSync('mode', 'utf8');
fs.writeFileSync('pid', String(process.pid));
fs.appendFileSync('capture', JSON.stringify(process.argv.slice(2)) + '\n');
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const event = (method, params) => send({ method, params });
const ids = { threadId: 't', turnId: 'v', itemId: 'msg' };
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  fs.appendFileSync('capture', line + '\n');
  const { id, method } = JSON.parse(line);
  if (mode === 'startupExit' && method === 'initialize') return process.exit(127);
  if (mode === 'startupPartial' && method === 'initialize') return process.stdout.end('{');
  const reply = result => send({id, result});
  if (method === 'initialized') return;
  if (method === 'account/read') return reply({account:{type:mode === 'apiKey' ? 'apiKey' : 'chatgpt'}});
  if (method === 'account/login/start') {
    const query = {'missing-state':'', 'empty-state':'?state=', 'duplicate-state':'?state=a&state=b'}[mode] ?? '?state=test';
    const authUrl = mode === 'badurl' ? 'https://auth.openai.com.invalid/' : 'https://auth.openai.com/oauth/authorize' + query;
    reply({type:'chatgpt',loginId:'l',authUrl});
    event('account/login/completed', {loginId:'stale',success:false});
    if (mode !== 'hang-login') event('account/login/completed', {loginId:'l',success:true});
    return;
  }
  if (method === 'thread/start' && mode === 'flood') {
    process.stdin.once('data', () => {
      process.stdin.pause();
      setInterval(() => {}, 1000);
      process.stderr.write('PRIVATE!'.repeat(4 * 1024 * 1024), () => {
        fs.closeSync(0);
        fs.writeFileSync('closed', 'closed');
      });
    });
  }
  if (method === 'thread/start') return reply({thread:{id:'t'}});
  if (method !== 'turn/start') return reply({});
  if (mode === 'hang') {
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === 'oversize') return process.stdout.write('x'.repeat(4000001));
  if (mode === 'oversizeUtf8') return process.stdout.write('🚀'.repeat(1000001));
  if (mode === 'partialUtf8') return process.stdout.end(Buffer.from('🚀').subarray(0,3), () => process.exit(0));
  if (mode === 'stringId') return send({id:String(id),result:{turn:{id:'v'}}});
  if (mode === 'reverse') return send({id:String(id),method:'item/commandExecution/requestApproval',params:{}});
  if (mode === 'earlyBytes') {
    for (let i=0;i<2;i++) event('ignored', {data:'🚀'.repeat(510000)});
  }
  if (mode === 'early128' || mode === 'early129') {
    // One more notification immediately precedes the reply below.
    for (let i=1;i<Number(mode.slice(5));i++) event('ignored', {});
  }
  if (mode === 'truncated') return process.stdout.end('{"method":', () => process.exit(0));
  if (mode === 'approval') return send({method:'item/commandExecution/requestApproval',id:96,params:{}});
  if (mode === 'taggedQuota') return send({id, error:{code:-32000, data:{
    codexErrorInfo:{usageLimitExceeded:{retryAfterMs:Number.MAX_SAFE_INTEGER}}}}});
  if (mode === 'rpcQuota' || mode === 'oversizedInput') {
    return send({id, error:{code:-32602, message:'private: compaction failed, input too long',
      data:{codexErrorInfo:mode === 'rpcQuota' ? 'usageLimitExceeded' : 'contextWindowExceeded',retryAfterMs:12345}}});
  }
  event('item/agentMessage/delta', {...ids, turnId:'stale',delta:'stale'});
  reply({turn:{id:'v'}});
  if (['turnQuota','badDelay','disconnect','partialQuota','partialDisconnect','partialCancel'].includes(mode)) {
    if (mode.startsWith('partial')) event('item/agentMessage/delta', {...ids, delta:'partial'});
    const error = {message:'private', retryAfterMs:mode === 'badDelay' ? '12345' : 12345,
      codexErrorInfo:mode.toLowerCase().endsWith('disconnect') ? 'responseStreamDisconnected' : 'rateLimitExceeded'};
    const status = mode === 'partialCancel' ? 'interrupted' : 'failed';
    return event('turn/completed', {threadId:'t',turn:{id:'v',status,error}});
  }
  if (mode === 'wrapper') {
    require('node:child_process').spawn(process.execPath, ['-e',
      "process.on('SIGTERM', () => {}); setInterval(() => require('node:fs').appendFileSync('writes', 'x'), 10)"
    ], { stdio: 'ignore' }).unref();
    event('item/agentMessage/delta', {...ids, delta:'partial'});
    return process.stdout.end(() => process.exit(0));
  }
  if (mode === 'pause') {
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
    return event('item/agentMessage/delta', {...ids, delta:'partial'});
  }
  if (mode === 'failed' || mode === 'expired') {
    const error = {codexErrorInfo:mode === 'expired' ? 'unauthorized' : 'rateLimitExceeded'};
    return event('turn/completed', {threadId:'t',turn:{id:'v',status:'failed',error}});
  }
  process.stderr.write('private'.repeat(100000));
  const buffer = Buffer.from(JSON.stringify({method:'item/agentMessage/delta',params:{...ids,delta:'東京'}}) + '\n');
  const cut = buffer.indexOf('東京') + 1;
  process.stdout.write(buffer.subarray(0, cut));
  setTimeout(() => {
    process.stdout.write(buffer.subarray(cut));
    event('item/completed',{...ids,item:{type:'agentMessage',id:'msg',text:'東京'}});
    for(let i=0;i<2;i++) event('turn/completed',{threadId:'t',turn:{id:'v',status:'completed'}});
  }, 5);
});
`;
