import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SafeStorage } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Auth, Vault } from '../src/auth.js';

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'vault-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const key = 'sk-' + 'fixture'.repeat(4);
  const storage = {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'kwallet'),
    encryptString: vi.fn((value: string) => Buffer.from(value).reverse()),
    decryptString: vi.fn((buffer: Buffer) => buffer.reverse().toString()),
  } as unknown as SafeStorage;
  const native = {
    confirm: vi.fn().mockResolvedValue(true), readText: vi.fn().mockResolvedValue(key),
    clear: vi.fn(), openExternal: vi.fn().mockResolvedValue(undefined),
  };
  const vault = new Vault(directory, storage, 'linux');
  const auth = new Auth(vault, directory, native);
  return { storage, native, key, vault, auth };
}

it('limits the UI preview without truncating scheduled scans', async () => {
  const { vault, native } = fixture();
  class GitHubPullRequestReader {
    async *listOpen(repository: string) {
      for (let number = 1; number <= 1001; number++) {
        yield { repository, number, title: 'Title', body: 'private', author: 'A', createdAt: 1, updatedAt: 2 };
      }
    }
    async get(repository: string, number: number) {
      return { repository, number, title: 'Detail', body: 'private', author: 'A', createdAt: 1, updatedAt: 2 };
    }
  }
  const auth = new Auth(vault, directory, native, async () => ({
    CodexProvider: vi.fn() as never, GitHubPullRequestReader,
  }));
  expect(await auth.listPullRequests('a/b')).toHaveLength(1000);
  const results = [];
  for await (const pr of auth.listOpen('a/b', new AbortController().signal)) results.push(pr);
  expect(results).toHaveLength(1001);
  expect(results.at(-1)?.body).toBe('');
  await expect(auth.getPullRequest('a/b', 1001, new AbortController().signal))
    .resolves.toMatchObject({ title: 'Detail', number: 1001, body: '' });
});

it.each(['unknown', 'basic_text', 'disabled'] as const)('refuses %s before reading clipboard', async backend => {
  const { storage, native, auth } = fixture();
  if (backend === 'disabled') vi.mocked(storage.isEncryptionAvailable).mockReturnValue(false);
  else vi.mocked(storage.getSelectedStorageBackend).mockReturnValue(backend);
  expect(await auth.status('openai')).toEqual({ provider: 'openai', status: 'unavailable' });
  await expect(auth.signIn('openai')).rejects.toThrow();
  expect(native.readText).not.toHaveBeenCalled();
  expect(storage.encryptString).not.toHaveBeenCalled();
  expect(readdirSync(directory)).toEqual([]);
});

it('stops before encryption when OS protection becomes unavailable during confirmation', async () => {
  const { storage, native, auth } = fixture();
  native.confirm.mockImplementationOnce(async () => {
    vi.mocked(storage.getSelectedStorageBackend).mockReturnValue('basic_text');
    return true;
  });
  await expect(auth.signIn('openai')).rejects.toThrow('Unavailable');
  expect(native.readText).not.toHaveBeenCalled();
  expect(storage.encryptString).not.toHaveBeenCalled();
  expect(native.clear).not.toHaveBeenCalled();
  expect(readdirSync(directory)).toEqual([]);
});

it('requires native consent and returns only status, persists ciphertext, respects a locked record', async () => {
  const { storage, native, auth, key } = fixture();
  native.confirm.mockResolvedValueOnce(false);
  expect(await auth.signIn('openai')).toEqual({ provider: 'openai', status: 'signed_out' });
  expect(native.readText).not.toHaveBeenCalled();
  expect(await auth.signIn('openai')).toEqual({ provider: 'openai', status: 'ready' });
  expect(native.clear).toHaveBeenCalledOnce();
  const file = join(directory, 'openai.bin');
  const ciphertext = readFileSync(file);
  expect(ciphertext.toString()).not.toContain(key);
  expect(new Vault(directory, storage, 'linux').read('openai')).toBe(key);
  vi.mocked(storage.decryptString).mockImplementation(() => { throw new Error('locked'); });
  await expect(auth.signIn('openai')).rejects.toThrow();
  expect(readFileSync(file)).toEqual(ciphertext);
  expect(await auth.status('openai')).toMatchObject({ status: 'unavailable' });
  expect(await auth.signOut('openai')).toMatchObject({ status: 'signed_out' });
  expect(readdirSync(directory)).toEqual([]);
});

it('preserves the same ciphertext through lock, failed updates and unlock without restarting', async () => {
  const { auth, native, storage, vault, key } = fixture();
  const digest = () => createHash('sha256').update(readFileSync(join(directory, 'openai.bin'))).digest('hex');
  const ready = { provider: 'openai', status: 'ready' };
  expect(await auth.signIn('openai')).toEqual(ready);
  const original = digest();
  const decrypt = vi.mocked(storage.decryptString);
  const unlocked = decrypt.getMockImplementation()!;
  native.readText.mockResolvedValue('sk-' + 'replacement'.repeat(2));
  native.confirm.mockImplementationOnce(async () => {
    decrypt.mockImplementation(() => { throw new Error('locked'); });
    return true;
  });
  await expect(auth.signIn('openai')).rejects.toThrow();
  expect(await auth.status('openai')).toEqual({ provider: 'openai', status: 'unavailable' });
  await expect(auth.signIn('openai')).rejects.toThrow();
  decrypt.mockReturnValue('');
  expect(await auth.status('openai')).toMatchObject({ status: 'unavailable' });
  await expect(auth.signIn('openai')).rejects.toThrow();
  expect(storage.encryptString).toHaveBeenCalledOnce();
  expect(digest()).toBe(original);
  decrypt.mockImplementation(unlocked);
  expect(await auth.status('openai')).toEqual(ready);
  expect(vault.read('openai')).toBe(key);
  expect(digest()).toBe(original);
  vi.mocked(storage.isEncryptionAvailable).mockReturnValue(false);
  expect(await auth.status('openai')).toMatchObject({ status: 'unavailable' });
  expect(digest()).toBe(original);
  expect(await auth.signOut('openai')).toMatchObject({ status: 'signed_out' });
  vi.mocked(storage.isEncryptionAvailable).mockReturnValue(true);
  expect(await auth.status('openai')).toMatchObject({ status: 'signed_out' });
  expect(vault.read('openai')).toBeNull();
  expect(readdirSync(directory)).toEqual([]);
});

it('never reports ready after deletion races the final clipboard read', async () => {
  const { auth, native, key } = fixture();
  let finish!: (value: string) => void;
  native.readText.mockResolvedValueOnce(key).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const importing = auth.signIn('openai');
  await vi.waitFor(() => expect(native.readText).toHaveBeenCalledTimes(2));
  expect(await auth.status('openai')).toMatchObject({ status: 'ready' });
  await auth.signOut('openai');
  finish(key);
  await expect(importing).rejects.toThrow();
  expect(await auth.status('openai')).toMatchObject({ status: 'signed_out' });
  expect(readdirSync(directory)).toEqual([]);
});

it('does not import a late clipboard result after sign-out', async () => {
  const { native, auth, key, vault } = fixture();
  let resolve!: (key: string) => void;
  native.readText.mockReturnValueOnce(new Promise<string>(ok => { resolve = ok; }));
  const pending = auth.signIn('openai');
  await vi.waitFor(() => expect(native.readText).toHaveBeenCalledOnce());
  await auth.signOut('openai');
  resolve(key);
  await expect(pending).rejects.toThrow();
  expect(vault.read('openai')).toBeNull();
  expect(native.clear).not.toHaveBeenCalled();
});

it('bounds a stuck drain, cancels pending login and prevents profile reuse', async () => {
  const { vault, native } = fixture();
  const drain = vi.fn(() => new Promise<void>(() => {}));
  const login = vi.fn(async (signal: AbortSignal) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { provider: 'chatgpt', status: 'signed_out' } as const;
  });
  const status = vi.fn();
  class CodexProvider {
    signIn = login;
    signOut = vi.fn();
    status = status;
    drain = drain;
  }
  const auth = new Auth(vault, directory, native, async () => ({
    CodexProvider, GitHubPullRequestReader: vi.fn() as never,
  }));
  const pending = auth.signIn('chatgpt');
  await vi.waitFor(() => expect(login).toHaveBeenCalledOnce());
  vi.useFakeTimers();
  try {
    const closing = auth.dispose();
    expect(auth.dispose()).toBe(closing);
    await expect(pending).rejects.toThrow();
    expect(drain).toHaveBeenCalledOnce();
    const timedOut = expect(closing).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(2500);
    await timedOut;
    expect((await auth.status('chatgpt')).status).toBe('unavailable');
    expect(status).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('delegates OAuth to a single Codex client, confines browser opens and propagates expiry', async () => {
  const { vault, native } = fixture();
  const provider = 'chatgpt' as const;
  let target = 'https://auth.openai.com.evil.example/oauth/authorize';
  class CodexProvider {
    async drain() {}
    constructor(private config: { openExternal(value: string): Promise<void> }) {}
    async status() { return { provider, status: 'reauth_required' as const }; }
    async signIn() {
      await this.config.openExternal(target);
      return { provider, status: 'ready' as const };
    }
    async signOut() { return { provider, status: 'signed_out' as const }; }
  }
  const auth = new Auth(vault, directory, native, async () => ({
    CodexProvider, GitHubPullRequestReader: vi.fn() as never,
  }));
  expect(await auth.status(provider)).toMatchObject({ status: 'reauth_required' });
  await expect(auth.signIn(provider)).rejects.toThrow();
  for (target of ['http://auth.openai.com/oauth/authorize?state=test', 'file:///login',
    'https://auth.openai.com/oauth/authorize', 'https://auth.openai.com/oauth/authorize?state=a&state=b']) {
    await expect(auth.signIn(provider)).rejects.toThrow('Invalid login');
  }
  expect(native.openExternal).not.toHaveBeenCalled();
  target = 'https://auth.openai.com/oauth/authorize?state=private';
  expect(await auth.signIn(provider)).toEqual({ provider, status: 'ready' });
  expect(native.openExternal).toHaveBeenCalledExactlyOnceWith(target);
  expect(await auth.signOut(provider)).toMatchObject({ status: 'signed_out' });
  expect(native.readText).not.toHaveBeenCalled();
});
