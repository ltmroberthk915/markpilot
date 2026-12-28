// A marked submission generates a text-only proposal. Only the editor review service
// can apply it to the captured live buffer. The parent chat retains its history.
import { planDocumentInsertion } from './documents-service.js';
import { randomUUID } from 'node:crypto';
import { createEditReasoning } from './edit-reasoning.js';
import { extractDiscussionExcerpt } from './discussion-excerpt.js';

export const EDIT_RPC_PREFIX = 'mp-edit:';
export const EDIT_MARKER_PREFIX = '[[mp-edit:';
export const EDIT_ISOLATION_VERSION = 2;

const RECORD_TTL_MS = 10 * 60 * 1000;
const TERMINAL_TTL_MS = 2 * 60 * 1000;
const MAX_PAYLOAD_CHARS = 192 * 1024;
const EDIT_TIMEOUT_MS = 4 * 60 * 1000;
const PROPOSAL_PROMPT = 'Return only valid JSON, without a code fence. Propose Markdown, do not call tools. Preserve TeX and meaning unless the user requests changes. For each selected range return its complete proposed replacement in order: {"replacements":["..."]}. For a request to append a translation, retain the original and add the translation after it. If a separate insertion destination is specified, return only the new material in {"append":"..."}.';

// Decode only the expected leading JSON field for a read-only preview. A
// split escape or surrogate waits for the next chunk. Never stage this text.
function rewritePreview(raw, append) {
  raw = raw.replace(/^\s*\x60{3}(?:json)?\s*/iu, '');
  const head = (append ? /^\s*\{\s*"append"\s*:\s*/ : /^\s*\{\s*"replacements"\s*:\s*\[\s*/).exec(raw);
  if (!head) return '';
  let i = head[0].length;
  const parts = [];
  while (raw[i] === '"' && parts.length < 64) {
    const start = i++;
    while (i < raw.length && raw[i] !== '"') {
      if (raw[i] !== '\\') { i++; continue; }
      const width = raw[i + 1] === 'u' ? 6 : 2;
      if (i + width > raw.length) break;
      i += width;
    }
    try {
      parts.push(JSON.parse(raw.slice(start,i) + '"').replace(/[\uD800-\uDBFF]$/, ''));
    } catch { break; }
    if (append || raw[i++] !== '"') break;
    while (/\s/.test(raw[i] || '')) i++;
    if (raw[i++] !== ',') break;
    while (/\s/.test(raw[i] || '')) i++;
  }
  return parts.join('\n\n');
}

function nowMs(now) {
  return typeof now === 'function' ? now() : Date.now();
}

function coded(code, message, details) {
  const error = { code: String(code || 'MP_EDIT_FAILED'), message: String(message || '修改失败') };
  if (details !== undefined) error.details = details;
  return { ok: false, error };
}

function failureOf(result, fallbackCode, fallbackMessage) {
  const error = result && typeof result === 'object' ? result.error : null;
  if (error && typeof error === 'object') {
    return {
      ok: false,
      error: {
        code: typeof error.code === 'string' && error.code ? error.code : fallbackCode,
        message: typeof error.message === 'string' && error.message ? error.message : fallbackMessage,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    };
  }
  return coded(fallbackCode, fallbackMessage);
}

function messageText(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') return block.text;
  }
  return '';
}

/**
 * Identify candidate markers. A request-id marker is ours by construction; a
 * text-only marker is only ours when it exactly matches an armed marker in its originating
 * session, so forged `[[mp-edit:...]]` user text is left alone.
 *
 * @param {object} message - claimed user message.
 * @returns {{ nonce: string, via: 'rpc' | 'text', text?: string } | null}
 */
function markerInfo(message) {
  if (!message || message.role !== 'user') return null;
  const source = message.source && typeof message.source === 'object' ? message.source : {};
  if (typeof source.rpcId === 'string' && source.rpcId.startsWith(EDIT_RPC_PREFIX)) {
    return { nonce: source.rpcId.slice(EDIT_RPC_PREFIX.length), via: 'rpc' };
  }
  const text = messageText(message);
  if (!text.startsWith(EDIT_MARKER_PREFIX)) return null;
  const end = text.indexOf(']]');
  if (end < 0) return null;
  return { nonce: text.slice(EDIT_MARKER_PREFIX.length, end), via: 'text', text };
}

function markerText(nonce) {
  return EDIT_MARKER_PREFIX + nonce + ']]\n';
}

function referenceBlock(excerpt) {
  return ['【参考材料：刚才的讨论（节选）】', excerpt.text].join('\n');
}

function lineSpan(record) {
  if (!Number.isSafeInteger(record.lineStart) || record.lineStart <= 0) return '';
  const end = Number.isSafeInteger(record.lineEnd) && record.lineEnd > record.lineStart ? record.lineEnd : record.lineStart;
  return ` · 第 ${record.lineStart}${end !== record.lineStart ? '–' + end : ''} 行`;
}

function instructionText(record) {
  return [
    `修改此处：${record.displayPath || record.path}${lineSpan(record)}`,
    '',
    record.intent,
  ].join('\n');
}

function successText(outcome) {
  return outcome.text || '建议已生成，可在正文中审阅。';
}

function failureText(error) {
  const message = error && (error.message || error.code) ? String(error.message || error.code) : '未知原因';
  return `修改失败：${message}。可在编辑器中确认当前内容，或重试。`;
}

function cancelText() {
  return '已停止修改；请在编辑器中确认当前内容。';
}

/** Abort when any of the supplied signals is cancelled. */
function combinedSignal(...signals) {
  const present = signals.filter((signal) => signal && typeof signal.addEventListener === 'function');
  if (!present.length) return undefined;
  for (const signal of present) if (signal.aborted) return signal;
  if (present.length === 1) return present[0];
  const controller = new AbortController();
  const abort = () => {
    try {
      const reason = present.find((signal) => signal.aborted)?.reason;
      controller.abort(reason);
    } catch { controller.abort(); }
  };
  for (const signal of present) signal.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

/**
 * Create the host-side edit isolation service.
 *
 * @param {{
 *   ctx: object,
 *   documents?: object,
 *   log?: object,
 *   now?: () => number,
 *   uuid?: () => string,
 * }} options
 */
export function createEditIsolation(options = {}) {
  const ctx = options.ctx;
  const log = options.log ?? console;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const uuid = typeof options.uuid === 'function' ? options.uuid : randomUUID;
  const records = new Map();
  const viewers = new Map();
  let installed = false;

  async function saveReceipt(record, fields) {
    const result = await options.proposals.saveEditReceipt({ requestId: record.nonce, ...fields });
    if (!result?.ok) throw new Error(result?.error?.message || '修改回执未能保存');
  }

  function getService(name) {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
    } catch {
      return undefined;
    }
  }

  function recordFor(nonce) {
    return records.get(String(nonce || '')) || null;
  }

  function prune() {
    const at = nowMs(now);
    for (const [nonce, record] of records) {
      if (record.expiresAt > at) continue;
      if (record.status === 'held' || record.status === 'running') {
        record.status = 'expired';
        record.error = { code: 'MP_EDIT_EXPIRED', message: '修改请求已超时' };
        record.endedAt = at;
        record.expiresAt = at + TERMINAL_TTL_MS;
        try { record.controller.abort(new Error('edit-expired')); } catch { /* 已停 */ }
        continue;
      }
      records.delete(nonce);
    }
  }

  function activeForSession(sessionId) {
    prune();
    for (const record of records.values()) {
      if (record.sessionId !== String(sessionId || '')) continue;
      if (record.status === 'held' || record.status === 'running') return record;
    }
    return null;
  }

  function progressOf(record) {
    if (!record || record.startedAt === null) return null;
    const display = record.liveReasoning?.finish() || record;
    return {sessionId:record.sessionId, requestId:record.nonce, turn:record.turn,
      preview:record.status === 'running' && record.previewRaw ? rewritePreview(record.previewRaw, !!record.destination) : '',
      previewClipped:!!record.previewClipped,
      status:record.status, reasoning:display.reasoning || '', truncated:!!display.reasoningTruncated};
  }

  // One bounded snapshot per subscribed session. First text is immediate;
  // later tokens share a paint interval. There is no work for idle viewers.
  function publishProgress(record, coalesce = false) {
    const listeners = viewers.get(record.sessionId);
    if (!listeners?.size) return;
    if (coalesce && record.sentReasoning) {
      record.progressTimer ??= setTimeout(() => {
        record.progressTimer = null;
        publishProgress(record);
      }, 64);
      return;
    }
    clearTimeout(record.progressTimer);
    record.progressTimer = null;
    const progress = progressOf(record);
    if (!progress) return;
    record.sentReasoning ||= !!progress.reasoning || !!progress.preview;
    for (const listener of listeners) listener(progress);
  }

  function subscribeProgress(sessionId, listener) {
    let listeners = viewers.get(sessionId);
    if (!listeners) viewers.set(sessionId, listeners = new Set());
    listeners.add(listener);
    listener(progressOf(activeForSession(sessionId)));
    return () => {
      listeners.delete(listener);
      if (!listeners.size) viewers.delete(sessionId);
    };
  }

  function finish(record, status, value, error) {
    if (!record) return;
    record.status = status;
    record.previewRaw = '';
    record.previewClipped = false;
    if (value !== undefined) record.result = value;
    if (error !== undefined) record.error = error;
    record.endedAt = nowMs(now);
    record.expiresAt = record.endedAt + TERMINAL_TTL_MS;
    if (status === 'cancelled') {
      try { record.controller.abort(error || new Error('edit-cancelled')); } catch { /* 已停 */ }
    }
    publishProgress(record);
  }

  async function prepare(payload) {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : '';
    const path = typeof payload?.path === 'string' ? payload.path.trim() : '';
    if (!sessionId) return coded('MP_EDIT_INVALID', '缺少目标会话');
    if (!path) return coded('MP_EDIT_INVALID', '缺少文档路径');
    const intent = typeof payload?.intent === 'string' ? payload.intent.trim() : '';
    if (!intent) return coded('MP_EDIT_INTENT_REQUIRED', '请先填写修改要求');
    const active = activeForSession(sessionId);
    if (active) {
      return coded('MP_EDIT_BUSY', '当前对话已有一个修改请求在进行中；请等它完成或先停止它');
    }
    let captured;
    try {
      captured = await options.documents?.captureSelection?.({
        protocol: 2,
        path,
        sessionId,
        docToken: payload?.docToken,
        baseVersion: payload?.baseVersion,
        live: payload?.live,
        originRevision: payload?.originRevision,
        origin: payload?.origin,
        docLength: payload?.docLength,
        lineStart: payload?.lineStart,
        lineEnd: payload?.lineEnd,
        capturedAt: payload?.capturedAt,
        ranges: payload?.ranges,
        intent, destinationChoice: payload?.destinationChoice,
      });
    } catch (error) {
      return coded('MP_EDIT_CAPTURE_FAILED', String(error?.message || error));
    }
    if (!captured || captured.ok !== true) return failureOf(captured, 'MP_EDIT_CAPTURE_FAILED', '选区已失效');
    const selectionId = captured.value && typeof captured.value.selectionId === 'string' ? captured.value.selectionId : '';
    if (!selectionId) return coded('MP_EDIT_CAPTURE_FAILED', '宿主没有返回选区标识');
    const ranges = Array.isArray(payload?.ranges) ? payload.ranges : [];
    const selectionText = ranges.map((range) => String(range?.text ?? '')).join('\n');
    const nonce = uuid();
    const createdAt = nowMs(now);
    const lineStart = Number.isSafeInteger(payload?.lineStart) ? payload.lineStart : 0;
    const lineEnd = Number.isSafeInteger(payload?.lineEnd) ? payload.lineEnd : lineStart;
    const record = {
      nonce,
      rpcId: EDIT_RPC_PREFIX + nonce,
      sessionId,
      path,
      displayPath: typeof payload?.displayPath === 'string' && payload.displayPath ? payload.displayPath : path,
      intent,
      destination: captured.value.destination,
      selectionText,
      ranges: ranges.map(({from,to,text}) => ({from,to,text})),
      baseRevision: captured.value.originRevision,
      direct: payload.mode === "direct",
      editorClient: payload.editorClient,
      lineStart,
      lineEnd,
      explicitReference: payload?.explicitReference === true,
      selectionId,
      status: 'held',
      armed: false,
      payload: '',
      meta: null,
      result: null,
      error: null,
      createdAt,
      startedAt: null,
      endedAt: null,
      expiresAt: createdAt + RECORD_TTL_MS,
      persistedUser: false,
      persistedResult: false,
      persistError: null,
      controller: new AbortController(),
    };
    records.set(nonce, record);
    return {
      ok: true,
      value: {
        nonce,
        rpcId: record.rpcId,
        marker: markerText(nonce),
        destination: record.destination,
        selectionId,
        explicitReference: record.explicitReference,
        expiresAt: record.expiresAt,
      },
    };
  }

  async function arm(payload) {
    const record = recordFor(payload?.nonce);
    if (!record) return coded('MP_EDIT_EXPIRED', '修改请求已失效');
    if (record.status !== 'held') return coded('MP_EDIT_USED', '修改请求已被处理');
    const text = typeof payload?.text === 'string' ? payload.text : '';
    if (!text.trim()) return coded('MP_EDIT_INVALID', '修改指令为空');
    if (text.length > MAX_PAYLOAD_CHARS) return coded('MP_EDIT_INVALID', '修改指令过长');
    if (!text.includes(record.selectionId)) return coded('MP_EDIT_INVALID', '修改指令没有绑定本次选区');
    record.payload = text;
    record.meta = payload?.meta && typeof payload.meta === 'object' ? payload.meta : null;
    record.armed = true;
    record.expiresAt = nowMs(now) + RECORD_TTL_MS;
    return { ok: true, value: { nonce: record.nonce } };
  }

  function status(payload) {
    prune();
    const record = recordFor(payload?.nonce);
    if (!record) return { ok: true, value: { status: 'missing' } };
    return {
      ok: true,
      value: {
        nonce: record.nonce,
        status: record.status,
        selectionId: record.selectionId,
        explicitReference: record.explicitReference,
        result: record.result,
        error: record.error,
        persistError: record.persistError,
      },
    };
  }

  function abort(payload) {
    const record = recordFor(payload?.nonce);
    if (!record) return { ok: true, value: { status: 'missing' } };
    if (record.status === 'held' || record.status === 'running') {
      finish(record, 'cancelled', undefined, { code: 'MP_EDIT_CANCELLED', message: '已停止修改' });
    }
    return { ok: true, value: { status: record.status } };
  }

  async function persistUser(record, agent) {
    if (record.persistedUser) return true;
    try {
      const head = agent.session.surface?.nodes?.[0];
      if (head === undefined || agent.session.eventAt?.(head)?.type !== 'system/message') {
        // The first regular turn owns the protected system head. Store this
        // edit under the waking inbox marker in the plugin's own database.
        await saveReceipt(record, {phase: 'request', text: record.intent});
        record.logOnly = true;
        record.persistedUser = true;
        return true;
      }
      agent.session.append('user/message', {
        id: 'mp-edit-user-' + record.nonce,
        role: 'user',
        content: [{ type: 'text', text: instructionText(record) }],
        source: { kind: 'user', rpcId: record.rpcId },
      }, { surfaceOp: 'append' });
      record.persistedUser = true;
      return true;
    } catch (error) {
      record.persistError = String(error?.message || error);
      return false;
    }
  }

  async function persistResult(record, agent, text) {
    if (!record.persistedUser || record.persistedResult) return true;
    const body = typeof text === 'string' && text.trim() ? text.trim() : '修改流程已结束。';
    // This is a plugin receipt emitted in pre-step, before the host opens a model step.
    try {
      const reasoning = record.reasoning ? {reasoning: record.reasoning, reasoningTruncated: !!record.reasoningTruncated} : {};
      if (record.logOnly) {
        await saveReceipt(record, {phase: 'result', text: body, ...reasoning});
        record.persistedResult = true;
        return true;
      }
      agent.session.append('user/message', {
        id: 'mp-edit-result-' + record.nonce,
        role: 'user',
        content: [{ type: 'text', text: body }],
        source: { kind: 'markpilot-edit-result', form: 'notice', summary: body.slice(0, 120) },
      }, { surfaceOp: 'append' });
      record.persistedResult = true;
      if (record.reasoning) await saveReceipt(record, {phase: 'reasoning', ...reasoning});
      return true;
    } catch (error) {
      record.persistError = String(error?.message || error);
      return false;
    }
  }

  async function run(record, payload, signal) {
    if (!record.armed || !record.payload) return coded('MP_EDIT_NOT_ARMED', '修改请求尚未就绪');
    const llm = getService('llm');
    if (!llm || typeof llm.stream !== 'function') {
      return coded('MP_EDIT_LLM_UNAVAILABLE', '宿主没有可用的模型服务（隔离修改需要 ctx.llm）');
    }
    const agent = payload?.agent;
    if (!agent || !agent.session) return coded('MP_EDIT_NO_AGENT', '修改请求没有可用的会话');
    if (String(agent.id) !== record.sessionId) {
      return coded('MP_EDIT_SESSION', '选区属于另一个对话，已拒绝');
    }
    const selection = payload?.modelSelection && typeof payload.modelSelection === 'object' ? payload.modelSelection : {};
    if (!selection.provider || !selection.model) {
      return coded('MP_EDIT_NO_MODEL', '当前对话没有选择模型');
    }
    const timeout = new AbortController();
    const timer = setTimeout(() => {
      try { timeout.abort(new Error('edit-timeout')); } catch { /* 已停 */ }
    }, EDIT_TIMEOUT_MS);
    timer.unref?.();
    const runSignal = combinedSignal(signal, record.controller.signal, timeout.signal);
    try {
      const base = await options.documents.readReviewBuffer(record.path);
      if (base.revision !== record.baseRevision) return coded('MP_EDIT_STALE', '选区已经改变，请重新选中原文');
      const messages = [];
      if (record.explicitReference) {
        const query = [record.intent, record.selectionText, record.path].join('\n');
        let excerpt = { text: '', count: 0, truncated: false, matched: false };
        try {
          excerpt = extractDiscussionExcerpt(agent.session.deriveMessages(), query, {});
        } catch (error) {
          if (log && typeof log.warn === 'function') log.warn('%s: discussion excerpt failed: %s', 'dsh-markdown-editor-typora', String(error?.message || error));
        }
        if (excerpt.text) messages.push({ role: 'user', content: [{ type: 'text', text: referenceBlock(excerpt) }] });
        if (!excerpt.text) {
          // Never let the model guess at a discussion it did not receive.
          return coded('MP_EDIT_REFERENCE_EMPTY', '没有找到与本次修改相关的最近讨论');
        }
      }
      messages.push({ role: 'user', content: [{ type: 'text', text: JSON.stringify({
        instruction: record.intent, selectedMarkdown: record.ranges.map(r => r.text),
        insertionDestination: record.destination?.title || null,
      }) }] });
      const request = {
        provider: selection.provider, model: selection.model, system: PROPOSAL_PROMPT,
        messages, tools: [], signal: runSignal, sessionId: agent.id,
      };
      if (selection.reasoningEffort !== undefined) request.reasoningEffort = selection.reasoningEffort;
      if (Number.isSafeInteger(agent.options?.maxTokens) && agent.options.maxTokens > 0) request.maxTokens = agent.options.maxTokens;
      const streamed = await streamOnce(llm, request, runSignal, record);
      if (!streamed.ok) return streamed;
      if (runSignal?.aborted) return coded('MP_EDIT_CANCELLED', '已停止修改');
      if (streamed.attemptedTool) return coded('MP_EDIT_FORMAT', '模型返回了工具调用，未执行');
      const raw = streamed.text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, '$1');
      let response;
      try { response = JSON.parse(raw); } catch { return coded('MP_EDIT_FORMAT', '模型没有返回可审阅的修改建议'); }
      let ranges;
      if (record.destination && typeof response?.append === 'string') {
        const d = record.destination;
        const change = planDocumentInsertion(base.text, { position: d.position, ...(d.id ? {heading:d.title} : {}), newString:response.append }, d.id);
        ranges = [{ from:change.from, to:change.to, text:'', replacement:change.insert }];
      } else if (!record.destination && Array.isArray(response?.replacements) && response.replacements.length === record.ranges.length && response.replacements.every(r => typeof r === 'string')) {
        ranges = record.ranges.map((r,i) => ({ ...r, replacement: response.replacements[i].replace(/\r\n?/g,'\n') }));
      } else return coded('MP_EDIT_FORMAT', '建议与选区数量或目标位置不符');
      const staged = await options.proposals.stage({
        path: record.path, requestId: record.nonce, baseText: base.text, baseRevision: base.revision,
        ranges, direct: record.direct, signal: runSignal, editorClient: record.editorClient,
      });
      if (!staged.ok) return staged;
      const pending = staged.value.items.some(item => item.id.startsWith(record.nonce + ':'));
      let message = '选区无需修改。';
      if (staged.value.applied) message = '修改已应用到正文。';
      else if (pending) message = record.direct
        ? '原文在生成期间有变化，建议已保留，请在正文中审阅。'
        : '修改建议已就绪，可在正文中逐项审阅。';
      return { ok: true, value: { message }, text: message };
    } finally {
      clearTimeout(timer);
    }
  }

  async function streamOnce(llm, request, signal, record) {
    const reasoning = createEditReasoning();
    record.liveReasoning = reasoning;
    let attemptedTool = false;
    let finish;
    let text = '';
    let deltaText = '';
    try {
      for await (const chunk of llm.stream(request)) {
        if (!chunk || typeof chunk !== 'object') continue;
        if (reasoning.read(chunk)) {
          publishProgress(record, true);
          continue;
        }
        if (chunk.type === 'text-delta') {
          deltaText += String(chunk.text || '');
          if (!record.previewClipped && record.status === 'running') {
            record.previewRaw = deltaText.slice(0, 16384);
            record.previewClipped = deltaText.length > 16384;
            publishProgress(record, true);
          }
          continue;
        }
        if (chunk.type === 'tool-call-delta') {
          attemptedTool = true;
          continue;
        }
        if (chunk.type === 'block-end') {
          const block = chunk.block;
          if (block && block.type === 'tool-call') {
            attemptedTool = true;
          } else if (block && block.type === 'text' && typeof block.text === 'string') {
            text += block.text;
          }
          continue;
        }
        if (chunk.type === 'finish') finish = chunk.reason;
      }
    } catch (error) {
      if (signal && signal.aborted) return { ok: false, cancelled: true, error: { code: 'MP_EDIT_CANCELLED', message: '已停止修改' } };
      return coded('MP_EDIT_LLM', String(error?.message || error));
    } finally {
      Object.assign(record, reasoning.finish());
      record.liveReasoning = null;
      if (record.progressTimer) publishProgress(record);
    }
    if (finish && finish.kind === 'aborted') {
      return { ok: false, cancelled: true, error: { code: 'MP_EDIT_CANCELLED', message: '已停止修改' } };
    }
    if (finish && finish.kind === 'error') {
      const failure = finish.failure && typeof finish.failure === 'object' ? finish.failure : {};
      return coded(failure.code || 'MP_EDIT_LLM', failure.message || '模型调用失败');
    }
    return { ok: true, attemptedTool, text: text || deltaText };
  }

  async function preStep(payload, next) {
    let decision;
    try {
      decision = await next();
    } catch (error) {
      for (const message of Array.isArray(payload?.messages) ? payload.messages : []) {
        const info = markerInfo(message);
        if (info) {
          const record = recordFor(info.nonce);
          if (record && (record.status === 'held' || record.status === 'running')) {
            finish(record, 'failed', undefined, { code: 'MP_EDIT_STEP_FAILED', message: String(error?.message || error) });
          }
        }
      }
      throw error;
    }

    const claimed = Array.isArray(payload?.messages) ? payload.messages : [];
    const agentId = String(payload?.agent?.id || '');
    const at = nowMs(now);
    prune();

    // A reject discards the claimed batch. Mark our held records blocked and
    // leave the decision exactly as the permission/downstream hook made it.
    if (decision.kind === 'reject') {
      for (const message of claimed) {
        const info = markerInfo(message);
        if (!info) continue;
        const record = recordFor(info.nonce);
        if (record && record.sessionId === agentId && (record.status === 'held' || record.status === 'running')) {
          finish(record, 'failed', undefined, { code: 'MP_EDIT_BLOCKED', message: '修改请求被宿主的安全策略拒绝' });
        }
      }
      return decision;
    }

    const approvedIds = new Set((Array.isArray(decision.messages) ? decision.messages : [])
      .map((message) => message && message.id).filter(Boolean));

    // Only markers we can prove are ours participate:
    //   · an rpc-id marker is ours by construction (and is dropped fail-safe if
    //     its record is gone/expired/wrong-session);
    //   · a text-only marker is ours only when a held record exists for this
    //     session and its text exactly matches the armed marker or legacy payload;
    //   · `next()` must still have admitted the marker message (approvedIds).
    const owners = [];
    const valid = [];
    for (const message of claimed) {
      const info = markerInfo(message);
      if (!info) continue;
      const record = recordFor(info.nonce);
      if (info.via === 'rpc') {
        owners.push(message);
        if (!record) continue;
        if (record.sessionId !== agentId) {
          finish(record, 'failed', undefined, { code: 'MP_EDIT_SESSION', message: '选区属于另一个对话，已拒绝' });
          continue;
        }
        if (record.status !== 'held' || record.expiresAt <= at) {
          if (record.status === 'held') finish(record, 'failed', undefined, { code: 'MP_EDIT_EXPIRED', message: '修改请求已超时' });
          continue;
        }
        if (!record.armed) {
          finish(record, 'failed', undefined, { code: 'MP_EDIT_NOT_ARMED', message: '修改请求尚未就绪' });
          continue;
        }
        if (!approvedIds.has(message.id)) {
          finish(record, 'failed', undefined, { code: 'MP_EDIT_FILTERED', message: '修改请求被宿主过滤' });
          continue;
        }
        valid.push({ message, record });
        continue;
      }
      // Text-only marker: never consume forged user text.
      if (!record) continue;
      if (record.sessionId !== agentId) continue;
      if (record.status !== 'held' || record.expiresAt <= at || !record.armed) continue;
      if (info.text.trimEnd() !== markerText(info.nonce).trimEnd() && info.text !== markerText(info.nonce) + record.payload) continue;
      owners.push(message);
      if (!approvedIds.has(message.id)) {
        finish(record, 'failed', undefined, { code: 'MP_EDIT_FILTERED', message: '修改请求被宿主过滤' });
        continue;
      }
      valid.push({ message, record });
    }
    if (!owners.length) return decision;

    const ownerIds = new Set(owners.map((message) => message && message.id).filter(Boolean));
    const remaining = Array.isArray(decision.messages)
      ? decision.messages.filter((message) => !ownerIds.has(message && message.id))
      : [];
    // A runtime-context/provider message added by next() must not wake the
    // parent model on its own. Keep the decision only when a real user message
    // remains; otherwise this isolated turn completes with no model call.
    const hasRealUser = remaining.some((message) => message && message.role === 'user'
      && message.source && message.source.kind === 'user');
    const noMarkers = () => (hasRealUser ? { ...decision, messages: remaining } : { ...decision, messages: [] });

    let primary = null;
    for (const entry of valid) {
      if (!primary) { primary = entry; continue; }
      finish(entry.record, 'failed', undefined, { code: 'MP_EDIT_SUPERSEDED', message: '同一轮有多个修改请求，后一个未执行' });
    }
    if (!primary) return noMarkers();
    const record = primary.record;
    // agent-loop computes `const step = phase.step + 1` before preStep, so a
    // fresh turn's first callback carries step=1. Only step > 1 is a later step
    // inside a running turn; consuming the marker there would let the loop open
    // a step with no messages and fall back to the parent history.
    if (Number.isSafeInteger(payload?.step) && payload.step > 1) {
      finish(record, 'failed', undefined, {
        code: 'MP_EDIT_ACTIVE_TURN',
        message: '当前轮次进行中，隔离修改未启动；请等本轮结束后重试',
      });
      return hasRealUser ? { ...decision, messages: remaining } : { kind: 'reject' };
    }

    const agent = payload?.agent;
    if (!await persistUser(record, agent)) {
      finish(record, 'failed', undefined, {
        code: 'MP_EDIT_PERSIST',
        message: '修改指令未能写入当前对话',
      });
      return noMarkers();
    }
    record.status = 'running';
    record.turn = payload.turn;
    record.startedAt = nowMs(now);
    publishProgress(record);
    let outcome;
    try {
      outcome = await run(record, payload, payload?.signal);
    } catch (error) {
      if (payload?.signal && payload.signal.aborted) {
        finish(record, 'cancelled', undefined, { code: 'MP_EDIT_CANCELLED', message: '已停止修改' });
        await persistResult(record, agent, cancelText());
        throw error;
      }
      outcome = coded(error?.code || 'MP_EDIT_FAILED', String(error?.message || error));
    }
    if (outcome.ok === true) {
      await persistResult(record, agent, successText(outcome));
      finish(record, 'done', outcome.value, null);
    } else if (outcome.cancelled === true || outcome.error?.code === 'MP_EDIT_CANCELLED') {
      await persistResult(record, agent, cancelText());
      finish(record, 'cancelled', undefined, outcome.error || { code: 'MP_EDIT_CANCELLED', message: '已停止修改' });
    } else {
      const error = outcome.error || { code: 'MP_EDIT_FAILED', message: '修改失败' };
      const text = error.code === 'MP_EDIT_REFERENCE_EMPTY'
        ? '没有找到与本次修改相关的最近讨论，未执行修改；请补充要参考的内容，或直接在指令里说明修改要求。'
        : failureText(error);
      await persistResult(record, agent, text);
      finish(record, 'failed', undefined, error);
    }
    return noMarkers();
  }

  function install() {
    if (installed) return () => {};
    if (!ctx || typeof ctx.on !== 'function') return () => {};
    installed = true;
    const dispose = ctx.on('agent/pre-step', (payload, next) => preStep(payload, next), { prepend: true });
    return () => {
      installed = false;
      try { if (typeof dispose === 'function') dispose(); } catch { /* 已清理 */ }
    };
  }

  return {
    version: EDIT_ISOLATION_VERSION,
    prepare,
    arm,
    status,
    subscribeProgress,
    abort,
    preStep,
    install,
    get installed() { return installed; },
    _records: records,
  };
}
