import type { ApiOutput, RuntimeEvent } from '@turnstone/shared';
import { useEffect, useState } from 'react';
import type { Connection, WorkspaceBridge } from './bridge.js';

type Snapshot = ApiOutput<'getThread'>;
export interface Conversation extends Snapshot {
  drafts: Map<string, { attempt: number; text: string }>;
}

export function updateThread(state: Conversation, event: RuntimeEvent): Conversation {
  if (event.threadId !== state.thread.id || event.id <= state.cursor) return state;
  const next = { ...state, cursor: event.id };
  switch (event.type) {
    case 'message.created':
      if (!state.messages.some(m => m.id === event.message.id)) {
        next.messages = [...state.messages, event.message];
      }
      if (event.message.role === 'assistant') {
        next.drafts = new Map(state.drafts);
        next.drafts.delete(event.runId);
      }
      break;
    case 'run.delta': {
      const draft = state.drafts.get(event.runId);
      const run = state.runs.find(r => r.id === event.runId);
      if ((draft?.attempt ?? 0) > event.attempt || (run && (run.attempt > event.attempt ||
          !['running', 'queued'].includes(run.status)))) break;
      const previous = draft?.attempt === event.attempt ? draft.text : '';
      next.drafts = new Map(state.drafts).set(event.runId, {
        attempt: event.attempt, text: previous + event.text,
      });
      break;
    }
    case 'run.status':
      next.runs = state.runs.map(run => run.id !== event.runId ? run : {
        ...run, status: event.status, errorCode: event.errorCode, updatedAt: event.createdAt,
      });
      if (event.status !== 'running') {
        next.drafts = new Map(state.drafts);
        next.drafts.delete(event.runId);
      }
      break;
    case 'delegation.created':
    case 'delegation.resolved': {
      const index = state.delegations.findIndex(d => d.childRunId === event.delegation.childRunId);
      next.delegations = [...state.delegations];
      if (index < 0) next.delegations.push(event.delegation);
      else next.delegations[index] = { ...state.delegations[index], ...event.delegation };
      break;
    }
  }
  return next;
}

export function useThread(api: WorkspaceBridge | undefined, id: string | undefined, refresh: number) {
  const [thread, setThread] = useState<Conversation>();
  const [connection, setConnection] = useState<Connection>('connecting');
  useEffect(() => {
    setConnection('connecting');
    // Manual retry also needs to re-establish a rejected subscription. Keep
    // the composer mounted for the same thread while fetching its snapshot.
    setThread(current => current?.thread.id === id ? current : undefined);
    if (!api || !id) return;
    const bridge = api;
    const threadId = id;
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    let retry: number;
    const known = new Set<string>();
    const fetching = new Set<string>();
    const waiting = new Map<string, Extract<RuntimeEvent, { type: 'run.status' }>>();
    const timers = new Set<number>();
    // Status events only carry IDs. Fetch the metadata of newly observed runs
    // without advancing the stream cursor with an out-of-band snapshot.
    function hydrate(runId: string) {
      if (known.has(runId) || fetching.has(runId)) return;
      fetching.add(runId);
      void bridge.getRun({ runId }).then(run => {
        if (disposed || run.threadId !== threadId || run.id !== runId) return;
        known.add(runId);
        const last = waiting.get(runId);
        waiting.delete(runId);
        const hydrated = last && last.createdAt >= run.updatedAt
          ? { ...run, status: last.status, errorCode: last.errorCode, updatedAt: last.createdAt } : run;
        setThread(current => current && { ...current, runs: [...current.runs, hydrated] });
      }).catch(() => {
        if (disposed) return;
        const timer = window.setTimeout(() => {
          timers.delete(timer);
          hydrate(runId);
        }, 2500);
        timers.add(timer);
      }).finally(() => fetching.delete(runId));
    }
    async function start() {
      try {
        const snapshot = await bridge.getThread({ threadId });
        if (disposed) return;
        if (snapshot.thread.id !== threadId) throw new Error('Unexpected thread');
        snapshot.runs.forEach(run => known.add(run.id));
        setThread({ ...snapshot, drafts: new Map() });
        // A previous renderer may never have applied its last IPC notice.
        // Only this snapshot's transactional cursor is a valid replay boundary.
        let cursor = snapshot.cursor;
        unsubscribe = bridge.subscribe(snapshot.thread.id, snapshot.cursor, event => {
          if (disposed || event.id <= cursor || event.threadId !== threadId) return;
          if (event.type === 'run.status' && !known.has(event.runId)) waiting.set(event.runId, event);
          setThread(current => current && updateThread(current, event));
          cursor = event.id;
          if ('runId' in event) hydrate(event.runId);
          if ('delegation' in event) hydrate(event.delegation.childRunId);
        }, state => { if (!disposed) setConnection(state); });
      } catch {
        if (disposed) return;
        setConnection('reconnecting');
        retry = window.setTimeout(start, 2000);
      }
    }
    void start();
    return () => {
      disposed = true;
      unsubscribe?.();
      clearTimeout(retry);
      timers.forEach(timer => clearTimeout(timer));
    };
  }, [api, id, refresh]);
  const visible = thread?.thread.id === id ? thread : undefined;
  const status: Connection = !visible && connection === 'live' ? 'connecting' : connection;
  return { thread: visible, connection: status };
}
