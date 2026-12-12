import { describe, expect, it } from 'vitest';
import {
  AuthStatusSchema, BrainSnapshotSchema, canTransition, http, RunStatusSchema,
  sse, transitions,
} from '../src/index.js';

describe('run transitions', () => {
  it('keeps a completed parent turn waiting until the child resolves', () => {
    expect(canTransition('running', 'waiting_for_child')).toBe(true);
    expect(canTransition('waiting_for_child', 'queued')).toBe(true);
    expect(canTransition('waiting_for_child', 'running')).toBe(false);
    expect(canTransition('waiting_for_child', 'succeeded')).toBe(false);
  });

  it('cannot restart terminal runs', () => {
    for (const state of ['succeeded', 'failed', 'cancelled'] as const) {
      expect(transitions[state]).toEqual([]);
    }
    expect(Object.keys(transitions)).toEqual(RunStatusSchema.options);
  });
});

it('rejects duplicate or tombstoned Brain entries', () => {
  const entry = { id: 'a', markdown: 'text' };
  const snapshot = {
    scope: { kind: 'shared' }, version: 1, revision: 2, digest: '0'.repeat(64),
    entries: [entry], tombstones: [{ id: 'a', revision: 1, deletedAt: 1 }],
  };
  expect(BrainSnapshotSchema.safeParse(snapshot).success).toBe(false);
  expect(BrainSnapshotSchema.safeParse({ ...snapshot, entries: [entry, entry], tombstones: [] }).success).toBe(false);
  expect(BrainSnapshotSchema.safeParse({ ...snapshot, entries: [] }).success).toBe(true);
});

it('rejects credentials and arbitrary paths in public DTOs', () => {
  const auth = { provider: 'chatgpt', status: 'ready' };
  expect(AuthStatusSchema.parse(auth)).toEqual(auth);
  expect(AuthStatusSchema.safeParse({ ...auth, token: 'unexpected' }).success).toBe(false);
  expect(http.readBrain.input.safeParse({ kind: 'bot', botId: '../shared' }).success).toBe(false);
});

it('parses only nonnegative safe decimal Last-Event-ID values', () => {
  expect(sse.cursor.parse('0')).toBe(0);
  expect(sse.cursor.parse('42')).toBe(42);
  for (const value of ['-1', '0.5', '', '1e3', '9007199254740992']) {
    expect(sse.cursor.safeParse(value).success).toBe(false);
  }
});
