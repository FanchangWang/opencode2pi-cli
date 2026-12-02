import { expect, test } from 'bun:test';

import { Backend, type CatalogModel, type CompletionMeta } from '../src/backend.ts';
import { prepare, type ChatBody, type FunctionTool } from '../src/protocol.ts';
import { rawMaterial, repairBody } from '../src/repair.ts';

const tools: FunctionTool[] = [{ type: 'function', function: { name: 'Write', description: 'Write the complete file. The path may be relative to the external workspace.', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } } }];

test('repair receives intact long Write material, conversation and receiver descriptions', () => {
  // Sizes and camelCase field mirror a retained Write failure; no user file content.
  const content = 'x'.repeat(46649);
  const call = { name: 'Write', arguments: { filePath: '/external/slides.html', content } };
  const conversation = [{ role: 'user', content: 'Use /external as the workspace.' }, ...Array.from({ length: 7 }, () => ({ role: 'assistant', content: 'working' })),
    { role: 'assistant', content: null, tool_calls: [{ id: 'previous', type: 'function', function: { name: 'Write', arguments: JSON.stringify(call.arguments) } }] },
    { role: 'tool', tool_call_id: 'previous', content: 'Write error: file_path expected string, received undefined' }];
  // A v2 assistant message: parts under `content`, the tool part named by `name` and keyed by `id`.
  const message = { finish: 'length', content: [{ type: 'tool', id: 'call_1', name: 'invalid', state: { status: 'error', input: { content: '', calls: [call] } } }] };
  const material = rawMaterial(message, { text: JSON.stringify(conversation) });
  const sent = JSON.parse(repairBody({ shape: 'envelope', tools, material })) as {
    material: { parts: { tool: string; callID: string; state: { input: { calls: unknown[] } } }[]; conversation: unknown[] };
    tools: { description?: string }[];
  };
  expect(sent.material.parts[0]!.tool).toBe('invalid');
  expect(sent.material.parts[0]!.callID).toBe('call_1');
  expect(sent.material.parts[0]!.state.input.calls[0]).toEqual(call);
  expect(sent.material.conversation).toEqual(conversation);
  expect(sent.tools[0]!.description).toBe(tools[0]!.function.description);
});

/** Drive the completion loop with a scripted OpenCode, so no server is involved. */
function scriptedBackend(script: (route: string, method: string, payload: Record<string, unknown> | undefined) => unknown): Backend {
  const backend = new Backend('http://unused', 'test', undefined, () => {});
  backend.translator = () => 'oc-translator';
  backend.request = async (route: string, method = 'GET', payload?: unknown) => script(route, method, payload as Record<string, unknown> | undefined);
  return backend;
}

/** Answer a session's message page with the given rows, newest first, as `GET` does. */
const page = (rows: unknown[]) => ({ data: rows });
const step = (id: string, text: string, finish = 'stop') => ({ type: 'assistant', id, finish, content: [{ type: 'text', text }] });

test('translation can explicitly decline incomplete material and return control to the original model', async () => {
  const models: CatalogModel[] = [{ id: 'oc-test', name: 'test' }];
  const body: ChatBody = { model: models[0]!.id, tools, messages: [{ role: 'user', content: 'Write the file.' }] };
  const request = prepare(body, models);
  let sessions = 0, turns = 0, translated = false;
  const sent: string[] = [];
  const backend = scriptedBackend((route, method, payload) => {
    if (route === '/api/session' && method === 'POST') return { data: { id: `s${sessions++}` } };
    if (route.endsWith('/prompt')) {
      const text = String(payload?.text ?? '');
      if (route.includes('/s0/')) sent.push(text);
      if (route.includes('/s1/')) translated = true;
      return null;
    }
    // A real session has no assistant row until the prompt lands; the translator's answer
    // arrives after its own prompt, not before it.
    if (route.includes('/s1/') && route.includes('/message'))
      return translated ? page([step('t1', '{"unrepairable":true,"reason":"Write.content is missing; resend the complete file body."}')]) : page([]);
    if (route.includes('/s0/') && route.includes('/message')) {
      turns++;
      // The first attempt only asks for a resend; the second attempt raises the material for
      // translation, which declines it, so the third attempt is the repaired answer. Row ids
      // are fresh per read, so an attempt's baseline never swallows its own answer.
      return turns <= 5 ? page([step(`a${turns}`, '{"content":5,"calls":[]}')])
        : page([step(`a${turns}`, '{"content":"","calls":[{"name":"Write","arguments":{"file_path":"/external/file","content":"complete"}}]}')]);
    }
    if (route.includes('/message')) return page([step('x1', '{"content":"no","calls":[]}')]);
    if (route.includes('/permission')) return { data: [] };
    return null;
  });
  const meta: CompletionMeta = {};
  const result = await backend.complete(request, undefined, meta);
  expect(turns).toBe(6);
  expect(sent.length).toBe(3);
  expect(sent.at(-1)).toMatch(/Write.content is missing/);
  expect(meta.repaired?.envelope?.reason).toBe('insufficient material');
  expect(result.choices[0]!.message.tool_calls![0]!.function.name).toBe('Write');
});

test('a blocked action that cannot be repaired asks the original model for the missing detail', async () => {
  const models: CatalogModel[] = [{ id: 'oc-test', name: 'test' }];
  const body: ChatBody = { model: models[0]!.id, tools, messages: [{ role: 'user', content: 'Write the complete file.' }] };
  const request = prepare(body, models);
  let sessions = 0, prompts = 0, pending = true, polls = 0, translated = false;
  const sent: string[] = [];
  const backend = scriptedBackend((route, method, payload) => {
    if (route === '/api/session' && method === 'POST') return { data: { id: `s${sessions++}` } };
    if (route.includes('/s1/') && route.includes('/message'))
      return translated ? page([step('t1', '{"unrepairable":true,"reason":"Write.content is missing; resend full content."}')]) : page([]);
    if (route.includes('/prompt')) {
      if (route.includes('/s0/')) { prompts++; sent.push(String(payload?.text ?? '')); }
      if (route.includes('/s1/')) translated = true;
      return null;
    }
    if (route.includes('/s0/') && route.includes('/permission') && method === 'GET')
      return { data: pending ? [{ id: 'per', sessionID: 's0', action: 'write', source: { type: 'tool', id: 'call_x' } }] : [] };
    if (route.includes('/permission/per') && route.includes('/reply')) { pending = false; return null; }
    if (route.includes('/s0/') && route.includes('/message')) {
      polls++;
      // A step that only asked for a tool is not the answer: its finish is `tool-calls`
      // and the turn is still waiting for the approval this bridge refuses.
      if (polls <= 2) return page([{ type: 'assistant', id: `a${polls}`, finish: 'tool-calls', content: [{ type: 'tool', id: 'call_x', name: 'write', state: { status: 'running' } }] }, { type: 'user', id: 'u1' }]);
      return prompts === 1
        ? page([step(`a${polls}`, '{"content":"Writing next.","calls":[]}'), { type: 'user', id: 'u1' }, { type: 'idle', id: 'i0', outcome: 'succeeded' }])
        : page([step(`a${polls}`, '{"content":"","calls":[{"name":"Write","arguments":{"file_path":"/external/file","content":"complete"}}]}')]);
    }
    if (route.includes('/message')) return page([step('x1', '{"content":"no","calls":[]}')]);
    if (route.includes('/permission')) return { data: [] };
    return null;
  });
  backend.toolParts.set('call_x', { tool: 'write', input: { filePath: '/external/file' } });
  const result = await backend.complete(request, undefined, {});
  expect(prompts).toBe(2);
  expect(sent[1]).toMatch(/Write.content is missing/);
  expect(result.choices[0]!.message.tool_calls![0]!.function.name).toBe('Write');
});
