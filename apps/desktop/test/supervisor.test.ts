import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { Supervisor } from '../src/supervisor.js';

vi.mock('node:child_process', () => ({ fork: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });
afterEach(() => vi.unstubAllGlobals());

function child() {
  const process = Object.assign(new EventEmitter(), {
    send: vi.fn(), kill: vi.fn(), connected: true, pid: 1234, exitCode: null, signalCode: null,
  });
  vi.mocked(fork).mockReturnValueOnce(process as unknown as ReturnType<typeof fork>);
  return process;
}

function waking() {
  vi.useFakeTimers();
  const first = child();
  const supervisor = new Supervisor('/profile');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  supervisor.start();
  first.emit('message', { type: 'ready', port: 4000 });
  for (let i = 0; i < 10; i++) expect(supervisor.resume()).toBe(i === 0);
  return { first, supervisor, fetch };
}

it('coalesces ten resumes and tolerates one transient failure on the current generation', async () => {
  const { first, supervisor, fetch } = waking();
  const endpoint = supervisor.current();
  fetch.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(Response.json({ ok: true }));
  await vi.advanceTimersByTimeAsync(300);
  expect(fetch).toHaveBeenCalledOnce();
  expect(supervisor.resume()).toBe(false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [url, options] of fetch.mock.calls) {
    expect(url).toBe('http://127.0.0.1:4000/v1/health?');
    expect(options.headers.Authorization).toBe('Bearer ' + endpoint.token);
  }
  expect(supervisor.current()).toBe(endpoint);
  expect(first.send).toHaveBeenCalledOnce();
  expect(first.kill).not.toHaveBeenCalled();
  expect(fork).toHaveBeenCalledOnce();
  expect(supervisor.resume()).toBe(true);
});

it('bounds two hung probes, drains once and waits for close before restarting a writer', async () => {
  const { first, supervisor, fetch } = waking();
  const second = child();
  fetch.mockImplementation((_, { signal }) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(new Error()))));
  await vi.advanceTimersByTimeAsync(7_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(first.send).toHaveBeenCalledTimes(2);
  expect(first.send).toHaveBeenLastCalledWith({ type: 'stop' });
  expect(supervisor.current).toThrow();
  expect(supervisor.resume()).toBe(false);
  supervisor.retryNow();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(fork).toHaveBeenCalledOnce();
  first.emit('close');
  await vi.advanceTimersByTimeAsync(500);
  second.emit('message', { type: 'ready', port: 4001 });
  await vi.runAllTimersAsync();
  expect(supervisor.current().port).toBe(4001);
  expect(fork).toHaveBeenCalledTimes(2);
});

it('ignores a late second failure after a generation change even on a reused port', async () => {
  const { first, supervisor, fetch } = waking();
  const second = child();
  let fail!: () => void;
  fetch.mockResolvedValueOnce(Response.json({ ok: false }))
    .mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  first.emit('close');
  await vi.advanceTimersByTimeAsync(500);
  second.emit('message', { type: 'ready', port: 4000 });
  fail();
  await vi.runAllTimersAsync();
  expect(supervisor.status()).toBe('ready');
  expect(second.send).toHaveBeenCalledOnce();
  expect(second.kill).not.toHaveBeenCalled();
  expect(supervisor.resume()).toBe(true);
});

it.each([300, 1000])('fences wake retries when shutdown starts at %i ms', async ms => {
  const { first, supervisor, fetch } = waking();
  fetch.mockRejectedValue(new Error());
  await vi.advanceTimersByTimeAsync(ms);
  const stopping = supervisor.stop();
  expect(supervisor.resume()).toBe(false);
  first.emit('close');
  await stopping;
  await vi.runAllTimersAsync();
  expect(first.send).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(ms === 300 ? 1 : 2);
  expect(fork).toHaveBeenCalledOnce();
});

it('keeps the bearer on private IPC, fences dead children and waits for stop before shutdown', async () => {
  vi.useFakeTimers();
  const first = child();
  const second = child();
  const supervisor = new Supervisor('/profile');
  supervisor.start();
  const start = first.send.mock.calls[0]![0];
  expect(vi.mocked(fork).mock.calls[0]![2]?.env?.TURNSTONE_MAIN_PID).toBe(String(process.pid));
  expect(start).toEqual({ type: 'start', token: expect.stringMatching(/^[a-f0-9]{64}$/), dataDir: '/profile' });
  expect(JSON.stringify(vi.mocked(fork).mock.calls)).not.toContain(start.token);
  first.emit('message', { type: 'ready', port: -1 });
  expect(supervisor.current).toThrow();
  first.emit('message', { type: 'ready', port: 4000 });
  expect(supervisor.current()).toEqual({ port: 4000, token: start.token });
  first.emit('close');
  expect(supervisor.current).toThrow();
  vi.advanceTimersByTime(500);
  first.emit('message', { type: 'ready', port: 4000 });
  expect(supervisor.current).toThrow();
  second.emit('message', { type: 'ready', port: 5000 });
  expect(supervisor.current().token).not.toBe(start.token);
  const closing = supervisor.stop();
  expect(second.send).toHaveBeenLastCalledWith({ type: 'stop' });
  second.emit('close');
  await closing;
  vi.runAllTimers();
  expect(fork).toHaveBeenCalledTimes(2);
});

it('limits the restart loop and allows an explicit retry', async () => {
  vi.useFakeTimers();
  const supervisor = new Supervisor('/profile');
  const attempts = Array.from({ length: 7 }, child);
  supervisor.start();
  for (const process of attempts.slice(0, 6)) {
    process.emit('close');
    vi.advanceTimersByTime(20_000);
  }
  expect(fork).toHaveBeenCalledTimes(6);
  supervisor.retryNow();
  expect(fork).toHaveBeenCalledTimes(7);
  const stop = supervisor.stop();
  vi.advanceTimersByTime(5000);
  expect(attempts[6]!.kill).toHaveBeenCalledWith('SIGKILL');
  attempts[6]!.emit('close');
  await stop;
});

it('stops periodic 61s crashes, counting error/disconnect/close once and ignoring stale ready', async () => {
  vi.useFakeTimers();
  const supervisor = new Supervisor('/profile');
  const attempts = Array.from({ length: 7 }, child);
  const ready = { type: 'ready', port: 4000 };
  supervisor.start();
  for (const [i, process] of attempts.slice(0, 6).entries()) {
    expect(fork).toHaveBeenCalledTimes(i + 1);
    process.emit('message', ready);
    expect(supervisor.status()).toBe('ready');
    vi.advanceTimersByTime(61_000);
    process.emit('error', new Error('failed'));
    process.emit('disconnect');
    process.emit('message', ready);
    expect(supervisor.current).toThrow();
    expect(process.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    process.emit('close');
    vi.advanceTimersByTime(500 * 2 ** i);
    process.emit('message', ready);
    expect(supervisor.current).toThrow();
  }
  vi.advanceTimersByTime(20 * 60_000);
  supervisor.start();
  expect(supervisor.status()).toBe('stopped');
  expect(fork).toHaveBeenCalledTimes(6);
  await Promise.all([1, 2, 3].map(async () => supervisor.retryNow()));
  expect(fork).toHaveBeenCalledTimes(7);
  attempts[6]!.emit('message', ready);
  expect(supervisor.status()).toBe('ready');
});

it('ages out only crashes older than the window even when retry races the timer', () => {
  vi.useFakeTimers();
  const supervisor = new Supervisor('/profile');
  const attempts = Array.from({ length: 5 }, child);
  supervisor.start();
  attempts[0]!.emit('close');
  vi.advanceTimersByTime(499);
  supervisor.retryNow();
  supervisor.retryNow();
  attempts[1]!.emit('message', { type: 'ready', port: 4000 });
  vi.advanceTimersByTime(100_000);
  expect(fork).toHaveBeenCalledTimes(2);
  attempts[1]!.emit('close');
  vi.advanceTimersByTime(1_000);
  attempts[2]!.emit('message', { type: 'ready', port: 4000 });
  vi.advanceTimersByTime(500_000);
  attempts[2]!.emit('close');
  vi.advanceTimersByTime(999);
  expect(fork).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(1);
  expect(fork).toHaveBeenCalledTimes(4);
  attempts[3]!.emit('message', { type: 'ready', port: 4000 });
  vi.advanceTimersByTime(600_000);
  attempts[3]!.emit('close');
  vi.advanceTimersByTime(500);
  expect(fork).toHaveBeenCalledTimes(5);
});

it('aborts broker work before waiting for the child to close and fences retries during shutdown', async () => {
  vi.useFakeTimers();
  const process = child();
  const approve = vi.fn(() => new Promise<boolean>(() => {}));
  const supervisor = new Supervisor('/profile', { approve, stream: vi.fn(), listOpen: vi.fn(), get: vi.fn() });
  supervisor.start();
  process.emit('message', { id: 'request', type: 'approve', provider: 'openai', approvalId: 'approval',
    runId: 'run', operation: 'provider:openai', attempt: 1, hash: 'a'.repeat(64) });
  expect(approve).toHaveBeenCalledOnce();
  const closing = supervisor.stop();
  expect(approve).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ aborted: true }));
  supervisor.retryNow();
  process.emit('close');
  await closing;
  vi.runAllTimers();
  expect(fork).toHaveBeenCalledOnce();
});
