import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { Supervisor } from '../src/supervisor.js';

vi.mock('node:child_process', () => ({ fork: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

function child() {
  const process = Object.assign(new EventEmitter(), {
    send: vi.fn(), kill: vi.fn(), connected: true, pid: 1234, exitCode: null, signalCode: null,
  });
  vi.mocked(fork).mockReturnValueOnce(process as unknown as ReturnType<typeof fork>);
  return process;
}

it('keeps the bearer on private IPC, fences dead children and waits for stop before shutdown', async () => {
  vi.useFakeTimers();
  const first = child();
  const second = child();
  const supervisor = new Supervisor('/profile');
  supervisor.start();
  const start = first.send.mock.calls[0]![0];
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
