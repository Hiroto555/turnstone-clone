import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CodexProvider } from '@turnstone/providers';
import { expect, test, vi } from 'vitest';
import { killAt, profile } from './harness.js';

const caller = new URL('./codex-child.ts', import.meta.url);
const mock = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const mode = fs.readFileSync('mode', 'utf8');
fs.appendFileSync('launches', process.pid + '\n');
const input = require('node:readline').createInterface({input:process.stdin});
input.on('line', line => {
  const {id, method} = JSON.parse(line);
  if (id == null) return;
  const reply = result => process.stdout.write(JSON.stringify({id,result}) + '\n');
  if (method === 'initialize') return reply({});
  if (method !== 'account/read') throw Error('Unexpected request');
  if (mode === 'new') {
    fs.writeFileSync('marker', 'new');
    return reply({account:null});
  }
  input.on('close', () => {
    fs.writeFileSync('eof', '');
    if (mode === 'cancel') return;
    const writer = () => {
      const fs = require('node:fs');
      const timer = setInterval(() => {
        if (fs.existsSync('release')) {
          fs.writeFileSync('marker', 'old');
          clearInterval(timer);
        }
      }, 10);
      setTimeout(() => process.exit(1), 15000).unref();
      fs.writeFileSync('writing', String(process.pid));
    };
    if (mode === 'wrapper') {
      require('node:child_process').spawn(process.execPath, ['-e', '(' + writer + ')()'],
        {stdio:'ignore'}).unref();
    } else writer();
  });
  fs.writeFileSync('parked', '');
});
`;

function fixture(mode: string) {
  const codexHome = profile();
  const executable = join(codexHome, 'mock app-server.cjs');
  const path = (name: string) => join(codexHome, name);
  const write = (name: string, value = '') => writeFileSync(path(name), value);
  const read = (name: string) => readFileSync(path(name), 'utf8');
  writeFileSync(executable, mock, { mode: 0o700 });
  write('mode', mode);
  const options = { codexHome, executable };
  const status = async () => (await new CodexProvider({ ...options, openExternal: async () => {} }).status()).status;
  return { options, read, write, path, status };
}

const posix = test.skipIf(process.platform === 'win32');
const wait = { timeout: 5000, interval: 10 };

posix.each(['delayed', 'wrapper'])('blocks profile reuse after caller SIGKILL until the %s writer exits', async mode => {
  const home = fixture(mode);
  const other = fixture('new');
  try {
    await killAt(caller, home.options, 'account-read');
    home.write('mode', 'new');
    expect(await home.status()).toBe('unavailable');
    const leader = Number(home.read('launches'));
    expect(leader).toBeGreaterThan(1);
    await vi.waitFor(() => expect(Number(home.read('writing'))).toBeGreaterThan(1), wait);
    if (mode === 'wrapper') {
      await vi.waitFor(() => expect(() => process.kill(leader, 0)).toThrow(), wait);
    }
    expect(await other.status()).toBe('signed_out');
    expect(await home.status()).toBe('unavailable');
    expect(home.read('launches')).toBe(leader + '\n');
    expect(existsSync(home.path('marker'))).toBe(false);
  } finally {
    home.write('release');
  }
  await vi.waitFor(() => expect(home.read('marker')).toBe('old'), wait);
  await vi.waitFor(async () => expect(await home.status()).toBe('signed_out'), wait);
  expect(home.read('marker')).toBe('new');
  expect(home.read('launches').trim().split('\n')).toHaveLength(2);
});

posix.each(['before-commit', 'account-read'])('recovers after SIGKILL at %s without stale writes', async point => {
  const home = fixture('cancel');
  await killAt(caller, home.options, point, async () => {
    expect(await home.status()).toBe('unavailable');
  });
  if (point === 'account-read') {
    await vi.waitFor(() => expect(existsSync(home.path('eof'))).toBe(true), wait);
  } else {
    const gate = Number(home.read('gate'));
    expect(gate).toBeGreaterThan(1);
    await vi.waitFor(() => expect(() => process.kill(-gate, 0)).toThrow(), wait);
    expect(existsSync(home.path('launches'))).toBe(false);
  }
  home.write('mode', 'new');
  await vi.waitFor(async () => expect(await home.status()).toBe('signed_out'), wait);
  expect(home.read('launches').trim().split('\n')).toHaveLength(point === 'before-commit' ? 1 : 2);
  expect(home.read('marker')).toBe('new');
});
