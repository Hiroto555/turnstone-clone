import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { Supervisor } from '../src/supervisor.js';

vi.mock('node:child_process', () => ({ fork: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

function child() {
  const process = Object.assign(new EventEmitter(), { send: vi.fn(), kill: vi.fn(), connected: true });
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
