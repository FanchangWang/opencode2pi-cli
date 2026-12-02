import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import { buildHandoff, handoffInput, validateAction, type ExternalAction } from './handoff.ts';
import { BridgeError, completion, decode, type CompletionResult, type DecodedMessage, type FunctionTool, type PreparedRequest, type TokenUsage } from './protocol.ts';
import { rawMaterial, repair, resendPrompt, type RepairMeta, type TranslatorRequest } from './repair.ts';

// Keep official approval gates active. No native operation is ever approved.
//
// These keys are OpenCode v2's action names (`bash` was renamed `shell`, `task` was
// renamed `subagent`, and `codesearch`/`todowrite`/`plan_enter`/`plan_exit` no longer
// exist), so a rule that can never match is not carried over. Order is load-bearing:
// `Permission.evaluate` picks the LAST matching rule, so the catch-all `'*': 'ask'`
// must stay first and every explicit deny must follow it.
export const nativePermissions = { '*': 'ask', question: 'deny', websearch: 'deny', webfetch: 'deny', subagent: 'deny' };

export interface Rule { action: string; resource: string; effect: string }

// v2 states the same gates as an ordered rule list; `*` resources cover every path.
export function ruleset(permissions: Record<string, string>): Rule[] {
  return Object.entries(permissions).map(([action, effect]) => ({ action, resource: '*', effect }));
}

// Model ids are exposed to omp as `oc-<name>`: short, and without the `/` that reads like a
// namespace separator. stripModelPrefix recovers the bare name when talking to OpenCode.
export const MODEL_PREFIX = 'oc-';
export const stripModelPrefix = (id: string | undefined): string => String(id ?? '').replace(/^oc-/, '');

export interface VariantOptions {
  disabled?: boolean;
  reasoningEffort?: string;
  [key: string]: unknown;
}

export interface CatalogModel {
  id: string;
  name: string;
  context?: number;
  input?: number;
  images?: boolean;
  output?: number;
  toolcall?: boolean;
  reasoning?: boolean;
  variants?: Record<string, VariantOptions>;
  /** Set for models that answered but cannot carry tool calls. */
  chatOnly?: boolean;
}

interface Cost { input?: number; output?: number; cache?: { read?: number; write?: number } }
interface ModelInfo {
  /** Resource id of `GET /api/model`; `Model.Ref.id` has to equal it. */
  id?: string;
  /** The provider's own model id, which is what a `Model.Ref` also carries here. */
  modelID?: string;
  providerID?: string;
  name?: string;
  status?: string;
  enabled?: boolean;
  cost?: Cost[];
  capabilities?: { output?: unknown; input?: unknown; tools?: boolean };
  limit?: { context?: number; input?: number; output?: number };
  variants?: { id: string; settings?: VariantOptions }[];
}

// Models are their own resource (`GET /api/model`). Model.Info uses an array of cost
// tiers, array-typed capability modalities, and status/enabled flags.
export function freeModels(models: unknown): CatalogModel[] {
  const list = Array.isArray(models) ? models as ModelInfo[] : [];
  return list.filter(m => m?.providerID === 'opencode' && m.status !== 'deprecated' && m.enabled !== false)
    .filter(m => {
      const costs = Array.isArray(m.cost) ? m.cost : [];
      const free = costs.some(c => c && (c.input ?? 0) === 0 && (c.output ?? 0) === 0 && (c.cache?.read ?? 0) === 0 && (c.cache?.write ?? 0) === 0);
      if (!free) return false;
      return Array.isArray(m.capabilities?.output) && (m.capabilities!.output as unknown[]).includes('text');
    })
    .filter(m => m.id !== undefined || m.modelID !== undefined)
    .map(m => {
      // `Model.Ref.id` is matched against `Model.Info.id`, not `modelID`; the two agree in
      // today's catalog, and preferring `id` keeps the ref valid if a provider ever splits them.
      const id = String(m.id ?? m.modelID ?? '');
      return {
        id: `${MODEL_PREFIX}${id}`, name: m.name || id, context: m.limit?.context, input: m.limit?.input,
        images: Array.isArray(m.capabilities?.input) && (m.capabilities!.input as unknown[]).includes('image'),
        output: m.limit?.output, toolcall: m.capabilities?.tools === true,
        // v2 exposes no reasoning capability flag; keep reasoning off rather than guess.
        reasoning: false,
        variants: Object.fromEntries((m.variants ?? []).map(v => [v.id, v.settings ?? {}])),
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

// Approval payloads can carry file content; keep the shape but bound long strings.
export function shrinkPermission<T>(value: T, limit = 400): T {
  if (typeof value === 'string') return (value.length > limit ? `${value.slice(0, limit)}…[${value.length} chars]` : value) as T;
  if (Array.isArray(value)) return value.map(item => shrinkPermission(item, limit)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shrinkPermission(item, limit)])) as T;
  return value;
}

function allowedTools(request: PreparedRequest): FunctionTool[] {
  return request.choice === 'none' ? [] : request.tools.filter(t => !request.forced || t.function.name === request.forced);
}

// A rejection must name the tool and the reason: a silent or generic refusal leaves the model
// guessing, which is what produced repeated native attempts in the first place.
function rejectFeedback(native: string, reason: string): string {
  return `Native tool "${native}" was blocked: ${reason}. Native execution is forbidden; the external client owns execution. `
    + 'Return the requested external action inside the calls array as JSON '
    + '({"content":"text or empty","calls":[{"name":"offered tool name","arguments":{}}]}). '
    + 'The external client will execute it and supply results. Do not call any other native tools.';
}

export interface ProgressReport {
  sessionID?: string;
  model?: string;
  type: string;
  at?: number;
  status?: string;
  content?: boolean;
  error?: string;
  attempt?: number;
  message?: unknown;
  next?: unknown;
  repairModel?: string;
  [key: string]: unknown;
}

/** What the execution-outcome event said about the turn, when it arrived before the idle row. */
interface TurnOutcome { outcome: string; error?: { message?: string; status?: number }; reason?: string }

export interface CompletionMeta extends RepairMeta {
  tools?: number;
  model?: string;
  probe?: boolean;
  sessionID?: string;
  calls?: number;
  nativeAttempts?: number;
  steps?: number;
  handoff?: string;
  permissions?: unknown[];
  handoffCheck?: unknown;
  handoffMiss?: { native: string; input: Record<string, unknown>; offeredTools: number; attempt?: number } | null;
  stage?: string;
  /** The tool call the watch loop handed over; ends this generation without a second turn. */
  pendingHandoff?: ExternalAction | null;
  /** A failure raised by the permission watch, rethrown from the wait loop. */
  watchError?: unknown;
  /** Set by `session.execution.*`; a hint only, the idle message stays authoritative. */
  turn?: TurnOutcome | null;
  activity?: (progress: ProgressReport) => void;
}

interface ToolPart { tool: string | null; input: Record<string, unknown> }

interface PermissionEntry {
  id?: string;
  sessionID?: string;
  pending?: boolean;
  requestID?: string;
  source?: { id?: string; type?: string };
  action?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

type WaitResult = { kind: 'handoff'; handoff: ExternalAction } | { kind: 'message'; message: Record<string, unknown> };

export class Backend {
  readonly base: string;
  readonly password: string;
  readonly timeout: number | undefined;
  readonly log: (message: string) => void;
  translator: ((failed: string | undefined) => string | null) | null = null;

  // Live session bookkeeping. Public only so a test can stand in for the event
  // stream: `request` is overridable for the same reason, and the repair tests
  // drive the whole correction path through it.
  activeRequests = new Map<string, CompletionMeta>();
  eventStream: AbortController | null = null;
  toolParts = new Map<string, ToolPart>();
  pendingApprovals = new Map<string, PermissionEntry>();
  usageBySession = new Map<string, TokenUsage | undefined>();

  constructor(base: string, password: string, timeout: number | undefined, log: (message: string) => void = () => {}) {
    this.base = base;
    this.password = password;
    this.timeout = timeout;
    this.log = log;
  }

  headers(): Record<string, string> {
    return { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}` };
  }

  async request(route: string, method = 'GET', body?: unknown, signal?: AbortSignal, timeout: number | null | undefined = this.timeout): Promise<unknown> {
    const requestSignal = timeout == null ? signal : AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
    return new Promise((resolve, reject) => {
      // Local inference has no proxy-owned deadline or HTTP client's implicit response timeout.
      const req = httpRequest(this.base + route, {
        method, signal: requestSignal, headers: this.headers(),
      }, response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          const status = response.statusCode ?? 502;
          if (status < 200 || status >= 300)
            return reject(new BridgeError(`OpenCode HTTP ${status}: ${text.slice(0, 600)}`, status >= 500 ? 502 : status, 'upstream_error'));
          if (status === 204 || !text) return resolve(null);
          try { resolve(JSON.parse(text)); }
          catch { reject(new BridgeError('OpenCode returned non-JSON response', 502, 'upstream_error')); }
        });
      });
      req.on('error', reject);
      req.setTimeout(0);
      req.end(body !== undefined ? JSON.stringify(body) : undefined);
    });
  }

  // One event-stream connection serves every in-flight request: OpenCode reports its own
  // upstream retries there, which the request/response path never exposes.
  watchEvents(): void {
    if (this.eventStream) return;
    const controller = new AbortController();
    this.eventStream = controller;
    (async () => {
      while (!controller.signal.aborted) {
        try { await this.streamEvents(controller.signal); }
        catch (e) { if (controller.signal.aborted) return; this.log(`Event stream error: ${(e as Error).message}`); }
        await delay(1000, undefined, { signal: controller.signal, ref: false }).catch(() => {});
      }
    })().catch(() => {});
  }

  stopEvents(): void {
    this.eventStream?.abort();
    this.eventStream = null;
  }

  streamEvents(signal: AbortSignal): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const req = httpRequest(this.base + '/api/event', { method: 'GET', signal, headers: { ...this.headers(), Accept: 'text/event-stream' } }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new BridgeError(`Event stream HTTP ${response.statusCode}`, 502, 'event_stream_error')); return; }
      let buffer = '';
      response.on('data', chunk => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          try { this.handleEvent(JSON.parse(line.slice(5).trim())); } catch { /* a malformed frame is not fatal to the stream */ }
        }
      });
      response.on('error', reject);
      response.on('end', resolve);
    });
    req.on('error', reject);
    req.end();
    return promise;
  }

  // Event fields live under `data` and are namespaced under `session/`. Permission asks
  // carry no request id here (it is only known through the permission list), so the event
  // merely signals activity; the poll loop attaches the per_ id.
  handleEvent(event: unknown): void {
    const root = (event && typeof event === 'object' ? event : {}) as Record<string, unknown>;
    const type = String(root.type ?? '');
    const fields = (root.data && typeof root.data === 'object' ? root.data : {}) as Record<string, unknown>;
    if (type === 'permission.asked') {
      const key = `${String(fields.sessionID)}:${String(fields.source && typeof fields.source === 'object' && 'id' in (fields.source as object) ? (fields.source as Record<string, unknown>).id : fields.action)}`;
      this.pendingApprovals.set(key, { ...fields, pending: true });
      if (this.pendingApprovals.size > 200) {
        for (const [k, v] of this.pendingApprovals) if (v.pending) { this.pendingApprovals.delete(k); break; }
      }
    }
    if (type === 'permission.replied') {
      for (const [k, v] of this.pendingApprovals)
        if (v.requestID === fields.requestID || v.id === fields.requestID) this.pendingApprovals.delete(k);
    }
    // The tool part carries the name and arguments of a call that an approval gate blocked.
    // `session.tool.input.started` names the call while its arguments stream; `session.tool.called`
    // then delivers the parsed arguments for the same id, so the name must survive it.
    if (type === 'session.tool.called') {
      this.toolParts.set(String(fields.id), {
        tool: this.toolParts.get(String(fields.id))?.tool ?? null,
        input: (fields.input as Record<string, unknown>) ?? {},
      });
      if (this.toolParts.size > 50) this.toolParts.delete(this.toolParts.keys().next().value!);
    }
    if (type === 'session.tool.input.started')
      this.toolParts.set(String(fields.id), { tool: String(fields.name), input: this.toolParts.get(String(fields.id))?.input ?? {} });
    if (type === 'session.usage.updated') {
      if (fields.sessionID && fields.tokens && this.usageBySession.has(String(fields.sessionID)))
        this.usageBySession.set(String(fields.sessionID), fields.tokens as TokenUsage);
    }
    const sessionID = fields.sessionID ? String(fields.sessionID) : undefined;
    const meta = sessionID ? this.activeRequests.get(sessionID) : undefined;
    // The turn outcome is per request, not per Backend: four requests share one instance.
    if (meta && ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'].includes(type)) {
      const error = (fields.error && typeof fields.error === 'object' ? fields.error : undefined) as { message?: string; status?: number } | undefined;
      meta.turn = {
        outcome: type.slice('session.execution.'.length),
        ...(error ? { error } : {}),
        ...(typeof fields.reason === 'string' ? { reason: fields.reason } : {}),
      };
    }
    if (!meta || typeof meta.activity !== 'function') return;
    const progress: ProgressReport = { sessionID, model: meta.model, type, at: Date.now() };
    if (['session.text.started', 'session.text.delta', 'session.text.ended'].includes(type)) {
      progress.content = true; progress.status = 'receiving';
    }
    if (['session.reasoning.started', 'session.reasoning.delta', 'session.reasoning.ended'].includes(type)) {
      progress.content = true; progress.status = 'reasoning';
    }
    if (type === 'permission.asked') progress.status = 'permission';
    if (type === 'session.retry.scheduled') {
      progress.status = 'retry';
      progress.attempt = fields.attempt as number;
      const error = (fields.error && typeof fields.error === 'object' ? fields.error : {}) as Record<string, unknown>;
      progress.message = error.message ?? error.type ?? null;
    }
    if (type === 'session.execution.failed') {
      const error = (fields.error && typeof fields.error === 'object' ? fields.error : {}) as Record<string, unknown>;
      progress.error = String(error.message ?? error.type ?? '上游错误');
    }
    if (progress.status) meta.stage = progress.status;
    meta.activity(progress);
  }

  progress(meta: CompletionMeta, status: string, extra: Record<string, unknown> = {}): void {
    meta.stage = status;
    meta.activity?.({ sessionID: meta.sessionID, model: meta.model, type: 'bridge.phase', status, ...extra });
  }

  async reject(permission: PermissionEntry, message: string, signal?: AbortSignal): Promise<unknown> {
    const result = await this.request(`/api/session/${encodeURIComponent(String(permission.sessionID))}/permission/${encodeURIComponent(String(permission.id))}/reply`, 'POST', { decision: 'reject', message }, signal, 5000);
    for (const [k, v] of this.pendingApprovals)
      if (v.id === permission.id || v.requestID === permission.id) this.pendingApprovals.delete(k);
    return result;
  }

  // The name and arguments of the blocked call come from the event stream; the approval
  // itself names the action but carries no arguments (its `resources` are prefixes only).
  async blockedAction(callID: string, signal?: AbortSignal): Promise<(ToolPart & { failure?: string }) | null> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const part = this.toolParts.get(callID);
      if (part?.tool || part?.input) return part;
      await delay(120, undefined, { signal, ref: false }).catch(() => {});
    }
    return { tool: null, input: {}, failure: 'no event carried this call ID' };
  }

  async pendingPermissions(sessionID: string, signal?: AbortSignal): Promise<PermissionEntry[]> {
    const cached = () => [...this.pendingApprovals.values()].filter(p => p.sessionID === sessionID);
    let pending: unknown;
    try {
      const payload = await this.request(`/api/session/${encodeURIComponent(sessionID)}/permission`, 'GET', undefined, signal, 5000);
      pending = payload && typeof payload === 'object' && 'data' in payload ? (payload as { data: unknown }).data : undefined;
    } catch (error) {
      const e = error as { code?: string; name?: string; status?: number; message?: string };
      if (!signal?.aborted) this.log(`Permission monitor query failed: ${e.code || e.name}${e.status ? ` (HTTP ${e.status})` : ''}: ${e.message}`);
      return cached();
    }
    if (!Array.isArray(pending)) { this.log('Permission monitor query failed: non-array response'); return cached(); }
    return (pending as PermissionEntry[]).filter(p => p.sessionID === sessionID);
  }

  /**
   * One page of a session's messages, newest first.
   *
   * `order` defaults to `desc` and the page size is 50, but both are stated: a page read at
   * the wrong end drops the answer of any long session, which is exactly what a full history
   * of steps makes routine. `type` narrows the page before pagination, so it is preferred
   * whenever only one kind of row is wanted.
   */
  async messages(sessionID: string, signal?: AbortSignal, query: Record<string, string> = {}): Promise<Record<string, unknown>[]> {
    const params = new URLSearchParams({ order: 'desc', limit: '50', ...query });
    const payload = await this.request(`/api/session/${encodeURIComponent(sessionID)}/message?${params}`, 'GET', undefined, signal, 5000);
    const data = payload && typeof payload === 'object' && 'data' in payload ? (payload as { data: unknown }).data : undefined;
    return Array.isArray(data) ? data as Record<string, unknown>[] : [];
  }

  /** Native tokens for a handed-over call: the newest assistant message, else what the stream saw. */
  async usage(sessionID: string, signal?: AbortSignal): Promise<TokenUsage | undefined> {
    // An interrupt finishes the interrupted assistant message before session cleanup removes it.
    try {
      const rows = await this.messages(sessionID, signal, { type: 'assistant', limit: '1' });
      const tokens = rows[0]?.tokens;
      if (tokens) return tokens as TokenUsage;
    } catch (error) {
      const e = error as { code?: string; name?: string };
      if (!signal?.aborted) this.log(`Usage lookup failed: ${e.code || e.name}`);
    }
    return this.usageBySession.get(sessionID);
  }

  // Refuse one native approval, or hand it to the external client. Returns { handoff } when
  // the action was handed over, so the caller can stop this generation and answer with it.
  async handlePermission(p: PermissionEntry, request: PreparedRequest, signal: AbortSignal | undefined, rejected: Set<string>, meta: CompletionMeta): Promise<{ handoff: ExternalAction } | null> {
    const callID = p.source?.id;
    if (callID && rejected.has(callID)) return null;
    if (callID) rejected.add(callID);
    meta.nativeAttempts = (meta.nativeAttempts ?? 0) + 1;
    // Keep the approval request verbatim: OpenCode's field names differ from the SDK
    // types, so cherry-picking fields silently loses the useful ones.
    meta.permissions ??= [];
    if (meta.permissions.length < 5) meta.permissions.push(shrinkPermission(p));
    const action = callID ? await this.blockedAction(callID, signal) : null;
    // The permission names the requested native operation directly (`shell`, `read`, …).
    const native = p.action || null;
    const handoff = native ? buildHandoff({ native, input: handoffInput(action, p), tools: allowedTools(request) }) : null;
    if (!handoff) {
      meta.handoffCheck = { native, offeredTools: request.tools.length, detail: action?.failure ?? 'arguments incomplete for the external schema' };
      // The action exists and only its expression is missing: keep it for the translator.
      if (native) meta.handoffMiss = { native, input: handoffInput(action, p), offeredTools: request.tools.length, attempt: meta.steps ?? 0 };
    }
    if (handoff) {
      this.progress(meta, 'handoff');
      await this.reject(p, 'This native action is executed by the external client instead.', signal).catch(() => {});
      return { handoff };
    }
    const reason = !callID ? 'the approval request carries no call ID, so it cannot be matched to the external tool list'
      : action ? 'its arguments cannot be mapped onto an external tool schema supplied in this request'
        : 'the call could not be read back from the session';
    // Without the tool part, name what can be known instead of blaming the permission kind.
    const label = native || 'native tool';
    // A permission may already be gone (session aborted, duplicate reply): never let that
    // failing reply take the whole request down with it.
    await this.reject(p, rejectFeedback(label, reason), signal).catch(() => {});
    return null;
  }

  async models(): Promise<CatalogModel[]> {
    const payload = await this.request('/api/model');
    const data = payload && typeof payload === 'object' && 'data' in payload ? (payload as { data: unknown }).data : undefined;
    if (!Array.isArray(data)) throw new BridgeError('OpenCode model list malformed', 502, 'upstream_error');
    const result = freeModels(data);
    if (!result.length) throw new Error('No free text models found; existing list preserved');
    return result;
  }

  // One bounded job for a second model: turn the material into the shape the receiver expects.
  // The result is validated by the receiver's own rules, so a translation can never widen what is
  // allowed; anything else falls back to the original error.
  translate(request: PreparedRequest, shape: 'envelope' | 'action', material: unknown, meta: CompletionMeta, blocked: unknown, signal?: AbortSignal): Promise<DecodedMessage | ExternalAction | null> {
    const deadline = AbortSignal.timeout(20000);
    const translatorSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
    // The translator request is already chat-only, system-set and tool-free: promote it to the
    // shape `complete` consumes with a stub catalog entry that only ever supplies its id.
    const asPrepared = (inner: TranslatorRequest): PreparedRequest => ({
      model: { id: inner.model.id, name: inner.model.id },
      images: inner.images, chatOnly: true, tools: [], choice: 'none', forced: null,
      system: inner.system, text: inner.text,
    });
    // What the client would run is still decided by the client's own rules: a name it did not offer,
    // or arguments that break its schema, are refused no matter how the translation was reached.
    const validate = (candidate: unknown): DecodedMessage | ExternalAction => {
      if (shape !== 'action') return decode(JSON.stringify(candidate), request);
      const action = validateAction(candidate, allowedTools(request));
      decode(JSON.stringify({ content: '', calls: [action] }), request);
      return action;
    };
    return repair<DecodedMessage | ExternalAction>({
      complete: inner => this.complete(asPrepared(inner), translatorSignal, {
        model: inner.model.id,
        ...(meta.activity ? { activity: progress => {
          if (progress.type !== 'request.done') meta.activity!({ sessionID: meta.sessionID, model: meta.model,
            type: 'bridge.repair', status: 'repair', repairModel: inner.model.id, ...(progress.content ? { content: true } : {}) });
        } } : {}),
      }),
      translator: (modelId, shape) => {
        const model = this.translator?.(modelId);
        this.progress(meta, 'repair', { repairModel: model || null });
        return model;
      }, request: { ...request, tools: allowedTools(request) }, shape, material, blocked, meta, log: this.log, validate,
    });
  }

  // Model and agent are fixed at session creation; the prompt endpoint only admits user
  // input (durable admission) and inference runs asynchronously. The bridge polls the
  // message list for the turn's `idle` marker while the permission watch keeps refusing
  // native actions. There is no json_schema format, so the envelope is requested through
  // the system text and repaired like any other malformed reply.
  async complete(request: PreparedRequest, signal: AbortSignal | undefined, meta: CompletionMeta = {}): Promise<CompletionResult> {
    meta.steps = 0; meta.nativeAttempts = 0; meta.permissions = [];
    const modelID = stripModelPrefix(request.model.id);
    const session = await this.request('/api/session', 'POST', {
      title: 'opencode2pi-cli',
      agent: request.chatOnly ? 'buddy-chat' : 'buddy-bridge',
      model: { id: modelID, providerID: 'opencode', ...(request.variant ? { variant: request.variant } : {}) },
      permissions: ruleset(nativePermissions),
    }, signal);
    const data = (session && typeof session === 'object' && 'data' in session ? (session as { data: unknown }).data : undefined) as Record<string, unknown> | undefined;
    const sessionID = data?.id ? String(data.id) : undefined;
    if (!sessionID) throw new BridgeError('OpenCode session create failed', 502, 'upstream_error');
    const route = `/api/session/${encodeURIComponent(sessionID)}`;
    meta.sessionID = sessionID;
    this.usageBySession.set(sessionID, undefined);
    // Registered even without an activity callback: the execution-outcome event is what reports
    // a failure earlier than the message list does, and a non-streaming request still needs it.
    this.activeRequests.set(sessionID, meta);
    this.watchEvents();
    this.progress(meta, 'waiting');
    const guard = new AbortController();
    const rejected = new Set<string>();
    const guardSignal = AbortSignal.any([guard.signal, ...(signal ? [signal] : [])]);
    meta.pendingHandoff = null;
    meta.watchError = null;
    meta.turn = null;
    const watch = (async () => {
      while (!guardSignal.aborted) {
        const pending = await this.pendingPermissions(sessionID, guardSignal);
        for (const p of pending ?? []) {
          if (request.chatOnly && p.source?.type === 'tool') throw new BridgeError('Chat-only model attempted native tool use; execution blocked', 502, 'native_tool_activity');
          const result = await this.handlePermission(p, request, guardSignal, rejected, meta);
          // handlePermission returns `{ handoff }`; the wait loop reads the handoff itself, so it
          // must not store the wrapper or the tool call comes back with no name or arguments.
          if (result?.handoff) { meta.pendingHandoff = result.handoff; return; }
        }
        await delay(250, undefined, { signal: guardSignal, ref: false }).catch(() => {});
      }
    })();
    watch.catch(e => { if (!guardSignal.aborted) meta.watchError = e; });
    const interrupt = () => this.request(`${route}/interrupt`, 'POST', undefined, undefined, 5000).catch(() => {});
    let successful = false;
    try {
      // There is no per-request system field: the adapter instructions and the external
      // conversation travel together in the admitted text.
      const promptBody: Record<string, unknown> = { text: `${request.system}\n\n${request.text}`, delivery: 'steer' };
      if (request.images?.length) promptBody.files = request.images.map(img => ({ uri: img.url, name: img.filename }));
      let actionRetried = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        meta.steps = (meta.steps ?? 0) + 1;
        this.progress(meta, attempt ? 'correcting' : 'waiting');
        this.usageBySession.set(sessionID, undefined);
        meta.turn = null;
        // A miss belongs to the attempt that raised it: a native attempt from an earlier
        // attempt must not rescue this attempt's plain answer into a tool call.
        // The retry loop prompts the SAME session, so a bare "newest row" would answer the
        // previous attempt within a poll. Baseline every id that already exists — assistant
        // steps and, just as importantly, the previous turn's `idle` marker, which is what a
        // first poll can still see at the top of the page.
        const baseline = new Set((await this.messages(sessionID, signal).catch(() => [])).map(m => String(m.id)));
        await this.request(`${route}/prompt`, 'POST', promptBody, signal, null);
        this.progress(meta, 'checking');
        const result = await this.waitForCompletion(sessionID, baseline, meta, signal, guardSignal);
        if (result.kind === 'handoff') {
          await interrupt();
          meta.calls = 1;
          meta.handoff = result.handoff.name;
          successful = true;
          return completion(request.model.id, { role: 'assistant', content: null,
            tool_calls: [{ id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function',
              function: { name: result.handoff.name, arguments: JSON.stringify(result.handoff.arguments) } }] }, await this.usage(sessionID, signal));
        }
        const response = result.message;
        // SessionError is { type, message, status?, response? }: the provider's own status
        // carries through, and there is no `name`/`data` wrapper to unwrap.
        const rawError = response?.error as Record<string, unknown> | undefined;
        if (rawError) throw new BridgeError(String(rawError.message ?? rawError.type ?? 'Model request failed'), (rawError.status as number) || 502, 'model_error');
        // A native tool that actually ran without being refused is unexpected activity. A tool
        // state is streaming | running | completed | error, so only `completed` means it ran;
        // refused calls leave an error state that the rejected set explains, and a permission
        // source id is the tool part id.
        const content = (Array.isArray(response?.content) ? response!.content : []) as Record<string, unknown>[];
        const ranNative = content.some(p => p?.type === 'tool'
          && (p?.state as Record<string, unknown> | undefined)?.status === 'completed' && !rejected.has(String(p.id)));
        if (ranNative) throw new BridgeError('Unexpected native tool activity; response rejected', 502, 'native_tool_activity');
        const text = content.filter(p => p?.type === 'text' && typeof p?.text === 'string').map(p => p.text).join('');
        let message: DecodedMessage;
        try {
          if (response?.finish === 'length') throw new BridgeError('Model output was truncated', 502, 'output_truncated');
          if (!text.trim()) {
            if (request.chatOnly) throw new BridgeError('Model returned no text', 502, 'empty_response');
            throw new BridgeError('模型没有返回信封：assistant 消息的文本 part 为空', 502, 'invalid_model_output');
          }
          message = request.chatOnly ? { role: 'assistant', content: text } : decode(text, request);
        }
        catch (error) {
          const code = (error as BridgeError).code;
          if (request.chatOnly || signal?.aborted || !['invalid_model_output', 'invalid_tool_call', 'output_truncated'].includes(code)) throw error;
          const cut = code === 'output_truncated';
          if (!attempt) {
            promptBody.text = `${request.system}\n\n${cut
              ? 'Your previous response was cut off by the output limit before the envelope was complete. Send it again in a much more compact form: content holds the conclusion, calls hold only the essential arguments, and keep reasoning to a minimum.'
              : 'Your previous response failed the adapter JSON format check. No external tool has been executed from that response. Return the intended answer or external tool proposal as exactly one JSON object {"content":"a string, empty if only calling tools","calls":[{"name":"an allowed external tool name","arguments":{}}]}. Both fields are required; use [] when no tools are needed. Do not invoke native tools, repeat external searches, or claim actions have completed. Preserve the external conversation and its existing tool results.'}\n\n${request.text}`;
            continue;
          }
          if (attempt === 1) {
            if (!meta.probe) {
              const translated = await this.translate(request, 'envelope', rawMaterial(response, request, error as BridgeError), meta, null, signal);
              if (translated) {
                const message2 = translated as DecodedMessage;
                meta.calls = message2.tool_calls?.length ?? 0; successful = true;
                return completion(request.model.id, message2, response?.tokens as TokenUsage);
              }
              promptBody.text = `${request.system}\n\n${resendPrompt({ error: error as BridgeError, repair: meta.repaired?.envelope })}\n\n${request.text}`;
              continue;
            }
          }
          throw error;
        }
        // The model tried to act natively, the table could not express it, and it then answered
        // with text. Translate the blocked action and return it, exactly as a handoff would.
        if (!message.tool_calls?.length && meta.handoffMiss?.attempt === (meta.steps ?? 0) && !meta.probe && !actionRetried) {
          const rescued = await this.translate(request, 'action', rawMaterial(response, request), meta, meta.handoffMiss, signal);
          if (rescued) {
            const action = rescued as ExternalAction;
            await interrupt();
            meta.calls = 1;
            meta.handoff = action.name;
            successful = true;
            return completion(request.model.id, { role: 'assistant', content: null,
              tool_calls: [{ id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function',
                function: { name: action.name, arguments: JSON.stringify(action.arguments) } }] }, (response?.tokens as TokenUsage) ?? await this.usage(sessionID, signal));
          }
          if (attempt < 2 && !signal?.aborted) {
            actionRetried = true;
            promptBody.text = `${request.system}\n\n${resendPrompt({ repair: meta.repaired?.action, blocked: meta.handoffMiss })}\n\n${request.text}`;
            continue;
          }
        }
        meta.calls = message.tool_calls?.length ?? 0;
        successful = true;
        return completion(request.model.id, message, response?.tokens as TokenUsage);
      }
      throw new BridgeError('OpenCode did not produce a usable answer', 502, 'upstream_error');
    } finally {
      guard.abort();
      this.usageBySession.delete(sessionID);
      if (!this.usageBySession.size) this.stopEvents();
      for (const [id, permission] of this.pendingApprovals)
        if (permission.sessionID === sessionID) this.pendingApprovals.delete(id);
      this.activeRequests.delete(sessionID);
      if (typeof meta.activity === 'function') meta.activity({ sessionID, model: meta.model, type: 'request.done' });
      // Cancellation must stop backend work, not merely disconnect the HTTP request.
      if (!successful) await interrupt();
      await this.request(route, 'DELETE', undefined, undefined, 5000).catch(e => console.error('Session cleanup failed:', (e as { code?: string; name?: string }).code || (e as Error).name));
    }
  }

  /**
   * Wait for one prompt's turn to end.
   *
   * The durable `idle` message is the only authoritative boundary: every step since the
   * previous marker belongs to one turn, including prompts steered in while it was busy.
   * A `finish` reason is not a boundary by itself — every model step gets its own assistant
   * message, and a step that merely asked for a tool finishes exactly like a final answer.
   * The old loop returned on any `finish`, so a rejected native call handed back the tool
   * step, whose empty text was then reported as a format failure.
   *
   * `baseline` holds the ids that existed before this prompt (assistant steps and the
   * previous turn's `idle` marker), so a later attempt cannot answer with, or be cut short
   * by, the turn before it.
   */
  async waitForCompletion(sessionID: string, baseline: ReadonlySet<string>, meta: CompletionMeta, signal: AbortSignal | undefined, guardSignal: AbortSignal): Promise<WaitResult> {
    const POLL = 250;
    const NO_MESSAGE = 240;           // an unchanging list with no assistant row at all
    const OUTCOME_GRACE = 2;          // polls to let the idle row land behind the outcome event
    let quiet = 0, settled = 0;
    const isNew = (m: Record<string, unknown> | null | undefined): m is Record<string, unknown> =>
      !!m && m.type === 'assistant' && !baseline.has(String(m.id));
    for (;;) {
      if (signal?.aborted || guardSignal.aborted) throw new BridgeError('Request aborted', 499, 'aborted');
      if (meta.pendingHandoff) return { kind: 'handoff', handoff: meta.pendingHandoff };
      if (meta.watchError) throw meta.watchError;
      let rows: Record<string, unknown>[] | null = null;
      try { rows = await this.messages(sessionID, signal); }
      catch (error) { if (signal?.aborted || guardSignal.aborted) throw error; }
      // Newest first: the top row is the turn's latest word, and the first assistant below it
      // is the last step — not the opening reasoning placeholder of a long run.
      const top = (rows ?? [])[0];
      const assistant = ((rows ?? []).find(isNew) ?? null) as Record<string, unknown> | null;
      if (top?.type === 'idle' && !baseline.has(String(top.id))) return this.turnResult(top, assistant);
      if (isNew(assistant) && assistant.finish && assistant.finish !== 'tool-calls') return { kind: 'message', message: assistant };
      if (meta.turn && meta.turn.outcome !== 'succeeded') {
        // The turn is over but the idle row has not landed yet: one more read before trusting
        // the event, because a failed step may still be finishing its write.
        if (++settled >= OUTCOME_GRACE) {
          const error = meta.turn.error;
          if (meta.turn.outcome === 'interrupted')
            throw new BridgeError(error?.message || 'OpenCode 会话被中断，没有可用的回复', 502, 'upstream_error');
          throw new BridgeError(error?.message || 'OpenCode 会话执行失败，没有可用的回复', error?.status || 502, 'model_error');
        }
      }
      // Neither the marker nor any assistant row: there is nothing left to wait for.
      if (!assistant) quiet += 1; else quiet = 0;
      if (!assistant && quiet >= NO_MESSAGE) throw new BridgeError('OpenCode session ended without an assistant message', 502, 'upstream_error');
      await delay(POLL, undefined, { signal: guardSignal, ref: false }).catch(() => {});
    }
  }

  /** Decide what an `idle` marker means for this turn. */
  private turnResult(idle: Record<string, unknown>, assistant: Record<string, unknown> | null): WaitResult {
    const outcome = String(idle.outcome ?? 'succeeded');
    const error = (idle.error && typeof idle.error === 'object' ? idle.error : undefined) as { message?: string; status?: number } | undefined;
    if (assistant) return { kind: 'message', message: assistant };
    // No step was written at all: the outcome carries the only explanation there is.
    if (outcome === 'failed') throw new BridgeError(error?.message || 'OpenCode 这轮没有产出，且未给出原因', error?.status || 502, 'model_error');
    if (outcome === 'interrupted') throw new BridgeError(error?.message || 'OpenCode 会话被中断，没有可用的回复', 502, 'upstream_error');
    throw new BridgeError('OpenCode session ended without an assistant message', 502, 'upstream_error');
  }
}
