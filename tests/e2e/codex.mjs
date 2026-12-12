#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { stdin } from 'node:process';
import console from 'node:console';
import { existsSync, rmSync, writeFileSync } from 'node:fs';

// The real Codex adapter starts a fresh app-server in its private home for each operation.
for await (const line of createInterface({ input: stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === 'initialized') continue;
  let result = {};
  if (method === 'account/read') {
    result = { account: existsSync('signed-in') ? { type: 'chatgpt' } : null };
  } else if (method === 'account/login/start') {
    result = { type: 'chatgpt', loginId: 'test', authUrl: 'https://auth.openai.com/oauth/authorize' };
    writeFileSync('signed-in', '');
  } else if (method === 'account/logout') {
    rmSync('signed-in', { force: true });
  } else if (method !== 'initialize') throw new Error('Unexpected Codex method');
  console.log(JSON.stringify({ id, result }));
  if (method === 'account/login/start') {
    console.log(JSON.stringify({ method: 'account/login/completed', params: { loginId: 'test', success: true } }));
  }
}
