import { expect, test } from 'bun:test';
import { setTimeout as delay } from 'node:timers/promises';

import { Backend, type CompletionMeta } from '../src/backend.ts';

/** A backend whose message page is scripted: no server, no HTTP. */
function scripted(rows: unknown[] | ((poll: number) => unknown[])): Backend {
  const backend = new Backend('http://unused', 'test', undefined, () => {});
  let poll = 0;
  backend.messages = async () => (typeof rows === 'function' ? rows(++poll) : rows) as Record<string, unknown>[];
  return backend;
}

const guard = new AbortController();

test('a tool-calling step is not the answer: the turn ends at the idle marker', async () => {
  const rows = [
    { type: 'idle', id: 'i1', outcome: 'succeeded' },
    { type: 'assistant', id: 'a3', finish: 'stop', content: [{ type: 'text', text: 'final answer' }] },
    { type: 'assistant', id: 'a2', finish: 'tool-calls', content: [{ type: 'tool', id: 'c1', name: 'shell', state: { status: 'running' } }] },
    { type: 'user', id: 'u1' },
    { type: 'idle', id: 'i0', outcome: 'succeeded' },
    { type: 'assistant', id: 'a1', finish: 'stop', content: [{ type: 'text', text: 'earlier turn' }] },
  ];
  const backend = scripted(rows);
  const result = await backend.waitForCompletion('s', new Set(['a1']), {}, undefined, guard.signal);
  expect(result.kind).toBe('message');
  // Newest-first page: the answer is the first assistant row below the idle marker, not the
  // opening step of the turn and not the previous turn's answer.
  expect(result.kind === 'message' && result.message.id).toBe('a3');
});

test('the loop keeps waiting while the only step asked for a tool', async () => {
  const backend = scripted(poll => poll === 1
    ? [{ type: 'assistant', id: 'a1', finish: 'tool-calls', content: [{ type: 'tool', id: 'c1', name: 'shell', state: { status: 'running' } }] }, { type: 'user', id: 'u1' }]
    : [{ type: 'idle', id: 'i1', outcome: 'succeeded' }, { type: 'assistant', id: 'a1', finish: 'tool-calls', content: [] }, { type: 'user', id: 'u1' }]);
  const waiting = backend.waitForCompletion('s', new Set(), {}, undefined, guard.signal);
  expect(await Promise.race([waiting.then(() => 'resolved'), delay(120).then(() => 'pending')])).toBe('pending');
  const result = await waiting;
  expect(result.kind === 'message' && result.message.id).toBe('a1');
});

test('an idle marker with no step at all reports the outcome error', async () => {
  const backend = scripted([{ type: 'idle', id: 'i1', outcome: 'failed', error: { type: 'ProviderError', message: 'quota exhausted', status: 429 } }]);
  const meta: CompletionMeta = {};
  const failure = (await backend.waitForCompletion('s', new Set(), meta, undefined, guard.signal).catch(error => error)) as { message: string; status: number; code: string };
  expect(failure.message).toBe('quota exhausted');
  expect(failure.status).toBe(429);
  expect(failure.code).toBe('model_error');
});

test('an interrupted turn is reported instead of answered with an empty message', async () => {
  const backend = scripted([{ type: 'idle', id: 'i1', outcome: 'interrupted' }]);
  const failure = (await backend.waitForCompletion('s', new Set(), {}, undefined, guard.signal).catch(error => error)) as { code: string };
  expect(failure.code).toBe('upstream_error');
});

test('a previous turn\'s idle marker does not end the next attempt', async () => {
  // A retry prompts the same session, so its first poll can still see the turn before it at
  // the top of the page. Treating that marker as this turn's end aborts a legitimate retry.
  const backend = scripted(poll => poll === 1
    ? [{ type: 'idle', id: 'i0', outcome: 'succeeded' }, { type: 'assistant', id: 'a0', finish: 'stop', content: [{ type: 'text', text: 'first' }] }]
    : [{ type: 'assistant', id: 'a2', finish: 'stop', content: [{ type: 'text', text: 'second' }] }, { type: 'user', id: 'u2' }]);
  const result = await backend.waitForCompletion('s', new Set(['i0', 'a0']), {}, undefined, guard.signal);
  expect(result.kind === 'message' && result.message.id).toBe('a2');
});

test('a handed-over call ends the wait without reading any message', async () => {
  const backend = new Backend('http://unused', 'test', undefined, () => {});
  backend.messages = async () => { throw new Error('must not be read'); };
  const result = await backend.waitForCompletion('s', new Set(), { pendingHandoff: { name: 'Write', arguments: { file_path: '/x' } } }, undefined, guard.signal);
  expect(result).toEqual({ kind: 'handoff', handoff: { name: 'Write', arguments: { file_path: '/x' } } });
});
