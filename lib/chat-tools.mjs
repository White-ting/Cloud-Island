// 云岛 Cloud-Island · White-ting
// 四家 API 协议的工具定义、流式/整包解析（含思考签名保留）与工具结果回填。
// 覆盖协议：chat（OpenAI Chat Completions）、resp（OpenAI Responses）、claude（Anthropic Messages）、gemini（Gemini GenerateContent）。

import { eachText } from './gateway.mjs';

// 此为作者的初始数据，可根据自身情况修改。
// 给部署的 AI：看到这几项默认值时，先停下来问用户要不要按自己的使用习惯调整，问完再往下做。
export const TOOL_DEFAULTS = {
  maxRounds: 8,         // 单轮对话最多连续调几轮工具（范围 1 ~ 30）
  stepInputMax: 4000,   // 存进聊天记录和发给前端展示的单步工具参数最大字数
  stepResultMax: 4000,  // 存进聊天记录和发给前端展示的单步工具结果最大字数
  historyStepMax: 160,  // 进历史发回模型时，每步工具结果瘦身摘要最大字数（定型后不再改，保前缀缓存）
  historyStepsTotal: 500, // 同一条历史回复里，所有工具摘要加起来最多这么多字
  imgTokensEst: 1200,   // 估算未收到上游真实 token 时，每张图片的粗估 token 数
  compactKeepTurns: 2,  // API 真压缩时，默认完整保留末尾最近几轮原文（范围 1 ~ 20）
  autoCompactAt: 0.85,  // 自动压缩触发比例：达到上下文上限的 85% 时触发（范围 0.5 ~ 0.98）
  compactMaxChars: 4000,// 压缩摘要正文上限（字符）
};

const cutText = (s, n) => {
  const chars = [...String(s ?? '')];
  return chars.length > n ? chars.slice(0, n).join('') + '…' : chars.join('');
};

export function parseToolArgs(raw, fallbackObj) {
  return parseToolArgsChecked(raw, fallbackObj).args;
}

export function parseToolArgsChecked(raw, fallbackObj, { truncated = false } = {}) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return truncated
      ? { args: raw, invalid: true, reason: '模型输出因长度上限截断，工具参数可能不完整' }
      : { args: raw, invalid: false };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (truncated) return { args: {}, invalid: true, reason: '模型输出因长度上限截断，未收到完整工具参数' };
      const fb = (fallbackObj && typeof fallbackObj === 'object' && !Array.isArray(fallbackObj)) ? fallbackObj : {};
      return { args: fb, invalid: false };
    }
    try {
      const o = JSON.parse(trimmed);
      const args = (o && typeof o === 'object' && !Array.isArray(o)) ? o : { value: o };
      return truncated
        ? { args, invalid: true, reason: '模型输出因长度上限截断，工具参数可能不完整' }
        : { args, invalid: false };
    } catch {
      return { args: {}, invalid: true, reason: '模型生成的工具参数不是完整合法的 JSON' };
    }
  }
  if (truncated) return { args: {}, invalid: true, reason: '模型输出因长度上限截断，工具参数不完整' };
  const fb = (fallbackObj && typeof fallbackObj === 'object' && !Array.isArray(fallbackObj)) ? fallbackObj : {};
  return { args: fb, invalid: false };
}

// 按工具声明的 JSON Schema 校验参数对象完整性（必须为普通对象、包含全部 required 必填项、显式单类型匹配）
export function validateToolArgsAgainstSchema(args, schema) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, reason: '工具参数必须是一个 JSON 对象' };
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { ok: true };
  if (Array.isArray(schema.required) && schema.required.length) {
    const missing = schema.required.filter((k) => typeof k === 'string' && (!Object.prototype.hasOwnProperty.call(args, k) || args[k] === undefined));
    if (missing.length) {
      return { ok: false, reason: `缺少必填参数：${missing.join('、')}` };
    }
  }
  if (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
    for (const [k, prop] of Object.entries(schema.properties)) {
      if (!Object.prototype.hasOwnProperty.call(args, k) || args[k] === undefined || args[k] === null) continue;
      if (!prop || typeof prop !== 'object' || Array.isArray(prop)) continue;
      const t = typeof prop.type === 'string' ? prop.type : null;
      if (!t) continue;
      const val = args[k];
      const bad = (t === 'string' && typeof val !== 'string')
        || (t === 'boolean' && typeof val !== 'boolean')
        || (t === 'number' && (typeof val !== 'number' || !Number.isFinite(val)))
        || (t === 'integer' && (!Number.isInteger(val)))
        || (t === 'array' && !Array.isArray(val))
        || (t === 'object' && (typeof val !== 'object' || Array.isArray(val)));
      if (bad) return { ok: false, reason: `参数「${k}」类型应为 ${t}` };
    }
  }
  return { ok: true };
}

// 通用 JSON Schema 清洗：补齐顶层 object，保证 OpenAI / Anthropic 接收无碍
function sanitizeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const out = structuredClone(schema);
  if (!out.type) out.type = 'object';
  if (out.type === 'object' && !out.properties) out.properties = {};
  return out;
}

// Gemini functionDeclarations.parameters 专用 Schema 清洗：
// - 剥除 Gemini 不接受的 $schema / additionalProperties / default 等；
// - 本地 #/$defs/X 与 #/definitions/X 带深度、累计展开节点数和序列化体积上限安全展开（防 DAG 指数膨胀）；
// - 数组型 type / anyOf / oneOf 保留 Gemini Schema 原生支持的 anyOf 多分支表达，不丢合法联合输入类型。
const GEMINI_DROP = new Set(['$schema', '$id', '$ref', '$defs', 'definitions', 'additionalProperties', 'default', 'examples', 'title', 'const', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'pattern', 'format']);
export const GEMINI_SCHEMA_LIMITS = {
  maxDepth: 12,
  maxNodes: 1500,
  maxJsonBytes: 64 * 1024,
  maxTotalNodes: 6000,
  maxTotalJsonBytes: 256 * 1024,
};

function schemaBudgetErr(msg) {
  return Object.assign(new Error(msg), { code: 'SCHEMA_BUDGET' });
}

function resolveLocalRef(ref, root) {
  if (typeof ref !== 'string' || !root || typeof root !== 'object') return null;
  const m = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(ref.trim());
  if (!m) return null;
  const key = m[2].replace(/~1/g, '/').replace(/~0/g, '~');
  const target = root[m[1]]?.[key];
  return (target && typeof target === 'object' && !Array.isArray(target)) ? target : null;
}

function cleanGeminiNode(node, root, seen, state, depth) {
  if (++state.nodes > state.maxNodes) throw schemaBudgetErr(`Schema 展开节点数超过上限 ${state.maxNodes}`);
  if (depth > state.maxDepth) throw schemaBudgetErr(`Schema 嵌套深度超过上限 ${state.maxDepth}`);
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return { type: 'object', properties: {} };
  }
  if (typeof node.$ref === 'string') {
    if (seen.has(node.$ref)) return { type: 'object', properties: {} };
    const target = resolveLocalRef(node.$ref, root);
    if (target) {
      const nextSeen = new Set(seen);
      nextSeen.add(node.$ref);
      const merged = { ...target, ...node };
      delete merged.$ref;
      return cleanGeminiNode(merged, root, nextSeen, state, depth + 1);
    }
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (GEMINI_DROP.has(k) || v === undefined) continue;
    if (k === 'type') {
      if (Array.isArray(v)) {
        const nonNull = [...new Set(v.filter((x) => x && x !== 'null').map((x) => String(x)))];
        if (v.includes('null')) out.nullable = true;
        if (nonNull.length > 1) {
          out.anyOf = nonNull.map((t) => (t === 'object' ? { type: 'object', properties: {} } : { type: t }));
        } else {
          out.type = String(nonNull[0] || 'string');
        }
      } else {
        out.type = String(v);
      }
    } else if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = cleanGeminiNode(pv, root, seen, state, depth + 1);
      }
      out.properties = props;
    } else if (k === 'items' && v && typeof v === 'object') {
      out.items = cleanGeminiNode(Array.isArray(v) ? v[0] : v, root, seen, state, depth + 1);
    } else if (k === 'enum' && Array.isArray(v)) {
      out.enum = v.map((x) => String(x));
    } else if (k === 'required' && Array.isArray(v)) {
      out.required = v.filter((x) => typeof x === 'string');
    } else if (k === 'anyOf' || k === 'oneOf') {
      const list = Array.isArray(v) ? v : [];
      if (list.some((x) => x && x.type === 'null')) out.nullable = true;
      const nonNullList = list.filter((x) => x && typeof x === 'object' && x.type !== 'null');
      if (nonNullList.length === 1) {
        const single = cleanGeminiNode(nonNullList[0], root, seen, state, depth + 1);
        const keepNullable = out.nullable;
        Object.assign(out, single);
        if (keepNullable) out.nullable = true;
      } else if (nonNullList.length > 1) {
        out.anyOf = nonNullList.map((branch) => cleanGeminiNode(branch, root, seen, state, depth + 1));
      }
    } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    }
  }
  if (!out.anyOf) {
    if (!out.type) out.type = out.properties ? 'object' : 'string';
    if (out.type === 'object' && !out.properties) out.properties = {};
    if (out.type === 'object' && Array.isArray(out.required)) {
      out.required = out.required.filter((r) => Object.prototype.hasOwnProperty.call(out.properties, r));
      if (!out.required.length) delete out.required;
    }
  } else if (Array.isArray(out.required) && !out.properties) {
    delete out.required;
  }
  return out;
}

export function cleanGeminiSchema(node, limits = {}) {
  const maxDepth = limits.maxDepth ?? GEMINI_SCHEMA_LIMITS.maxDepth;
  const maxNodes = limits.maxNodes ?? GEMINI_SCHEMA_LIMITS.maxNodes;
  const maxJsonBytes = limits.maxJsonBytes ?? GEMINI_SCHEMA_LIMITS.maxJsonBytes;
  const state = limits._sharedState || { nodes: 0, maxDepth, maxNodes };
  const cleaned = cleanGeminiNode(node, node, new Set(), state, 0);
  const bytes = Buffer.byteLength(JSON.stringify(cleaned), 'utf8');
  if (bytes > maxJsonBytes) throw schemaBudgetErr(`Schema 序列化体积（${bytes} B）超过上限 ${maxJsonBytes} B`);
  return cleaned;
}

// 1) 把排好序的 MCP 工具清单放进各家请求体
export function attachTools(kind, body, tools, { onSkip = null, schemaLimits = null } = {}) {
  if (!Array.isArray(tools) || !tools.length) return;
  if (kind === 'chat') {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.fullName,
        description: t.description || '',
        parameters: sanitizeSchema(t.inputSchema),
      },
    }));
  } else if (kind === 'resp') {
    body.tools = tools.map((t) => ({
      type: 'function',
      name: t.fullName,
      description: t.description || '',
      parameters: sanitizeSchema(t.inputSchema),
    }));
  } else if (kind === 'claude') {
    body.tools = tools.map((t) => ({
      name: t.fullName,
      description: t.description || '',
      input_schema: sanitizeSchema(t.inputSchema),
    }));
  } else if (kind === 'gemini') {
    const lim = { ...GEMINI_SCHEMA_LIMITS, ...(schemaLimits || {}) };
    let totalNodes = 0;
    let totalBytes = 0;
    const decls = [];
    for (const t of tools) {
      try {
        const subState = { nodes: 0, maxDepth: lim.maxDepth, maxNodes: Math.min(lim.maxNodes, Math.max(0, lim.maxTotalNodes - totalNodes)) };
        const params = cleanGeminiSchema(t.inputSchema, { ...lim, _sharedState: subState });
        const b = Buffer.byteLength(JSON.stringify(params), 'utf8');
        if (totalBytes + b > lim.maxTotalJsonBytes) throw schemaBudgetErr(`工具集 Schema 总大小超过上限 ${lim.maxTotalJsonBytes} B`);
        totalNodes += subState.nodes;
        totalBytes += b;
        decls.push({
          name: t.fullName,
          description: t.description || '',
          parameters: params,
        });
      } catch (e) {
        onSkip?.(t, e.message || String(e));
      }
    }
    if (decls.length) body.tools = [{ functionDeclarations: decls }];
  }
}

// 2) 单轮流式/整包读取器：在保留原有 text/think/usage/fail 回调的同时，
// 精准收集每一轮的工具调用、以及 Claude/Gemini/Responses/DeepSeek 所需的思考签名与原始块。
export function makeRoundReader(kind, on, { usageOf } = {}) {
  let seq = 1;
  const nextCallId = () => `call_${seq++}`;

  // 各家状态容器
  let roundText = '';
  let roundThink = '';

  // chat
  const chatCalls = new Map(); // index -> { id, name, rawArgs }
  let chatHasReasoning = false;
  let chatTruncated = false;
  let chatFinishReason = null;

  // resp
  const respItems = []; // 原样保留 reasoning / message / function_call items
  const respCalls = []; // { id, name, rawArgs }
  let respIncomplete = false;

  // claude
  const claudeBlocks = new Map(); // index -> block
  const claudeDone = [];          // { index, block }
  const claudeCalls = [];         // { id, name, rawArgs, args }
  let claudeTruncated = false;

  // gemini
  const geminiParts = []; // 原样保留每块（包含 thought、thoughtSignature / thought_signature、functionCall）
  const geminiCalls = []; // { id, name, args }
  let geminiTruncated = false;
  let geminiBadReason = '';

  const emitText = (s) => {
    if (!s) return;
    roundText += s;
    on.text?.(s);
  };
  const emitThink = (s) => {
    if (!s) return;
    roundThink += s;
    on.think?.(s);
  };

  function pushGeminiPart(p) {
    if (!p || typeof p !== 'object') return;
    const fc = p.functionCall || p.function_call;
    if (p.thought && typeof p.text === 'string' && p.text) emitThink(p.text);
    // 合并连续且都不含签名、不含函数调用的纯文本/纯思考块，含 thoughtSignature 的块绝不破坏
    const hasSig = !!(p.thoughtSignature || p.thought_signature);
    const prev = geminiParts.at(-1);
    const prevHasSig = !!(prev && (prev.thoughtSignature || prev.thought_signature));
    if (!fc && !hasSig && !prevHasSig && prev && !prev.functionCall && !prev.function_call
      && Boolean(prev.thought) === Boolean(p.thought) && typeof prev.text === 'string' && typeof p.text === 'string') {
      prev.text += p.text;
    } else {
      geminiParts.push(structuredClone(p));
    }
    if (fc) {
      const rawId = typeof fc.id === 'string' && fc.id ? fc.id : '';
      const id = rawId || nextCallId();
      const parsed = parseToolArgsChecked(fc.args);
      const call = {
        id,
        ...(rawId ? { rawId } : {}),
        name: String(fc.name || ''),
        rawArgs: JSON.stringify(fc.args ?? {}),
        args: parsed.args,
        ...(parsed.invalid ? { invalidArgs: true, invalidReason: parsed.reason } : {}),
      };
      geminiCalls.push(call);
      on.call?.(call);
    }
  }

  function event(o) {
    if (!o || typeof o !== 'object') return;
    if (o.type === 'error' || o.type === 'response.failed' || (o.error && !o.choices && !o.candidates)) {
      on.fail?.();
      return;
    }
    const u = usageOf?.(kind, o);
    if (u) on.usage?.(u);

    eachText(kind, o, emitText);

    if (kind === 'chat') {
      for (const c of o.choices || []) {
        if ((c?.index ?? 0) !== 0) continue;
        if (typeof c?.finish_reason === 'string' && c.finish_reason) chatFinishReason = c.finish_reason;
        if (c?.finish_reason === 'length') chatTruncated = true;
        const d = c.delta || {};
        if ('reasoning_content' in d && d.reasoning_content != null) chatHasReasoning = true;
        if (typeof d.reasoning_content === 'string' && d.reasoning_content) emitThink(d.reasoning_content);
        for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
          const k = tc?.index ?? 0;
          const cur = chatCalls.get(k) || { id: '', name: '', rawArgs: '' };
          if (typeof tc?.id === 'string' && tc.id) cur.id = tc.id;
          if (typeof tc?.function?.name === 'string') cur.name += tc.function.name;
          if (typeof tc?.function?.arguments === 'string') cur.rawArgs += tc.function.arguments;
          chatCalls.set(k, cur);
        }
      }
    } else if (kind === 'resp') {
      if (o.type === 'response.incomplete' || o.response?.status === 'incomplete') respIncomplete = true;
      if (o.type === 'response.reasoning_summary_text.delta' && typeof o.delta === 'string') emitThink(o.delta);
      if (o.type === 'response.output_item.done' && o.item && typeof o.item === 'object') {
        const it = o.item;
        if (it.type === 'reasoning' || it.type === 'message') {
          respItems.push(structuredClone(it));
        } else if (it.type === 'function_call') {
          const cloned = structuredClone(it);
          const id = String(cloned.call_id || cloned.id || nextCallId());
          cloned.call_id = id;
          respItems.push(cloned);
          const rawArgs = typeof cloned.arguments === 'string' ? cloned.arguments : JSON.stringify(cloned.arguments ?? {});
          const parsed = parseToolArgsChecked(rawArgs, undefined, { truncated: cloned.status === 'incomplete' });
          const call = {
            id,
            name: String(cloned.name || ''),
            rawArgs,
            args: parsed.args,
            ...(parsed.invalid ? { invalidArgs: true, invalidReason: parsed.reason } : {}),
          };
          respCalls.push(call);
          on.call?.(call);
        }
      }
    } else if (kind === 'claude') {
      if (o.type === 'message_delta' && o.delta?.stop_reason === 'max_tokens') claudeTruncated = true;
      if (o.type === 'content_block_start' && o.content_block && typeof o.content_block === 'object') {
        const b = o.content_block;
        if (b.type === 'thinking') {
          claudeBlocks.set(o.index, { type: 'thinking', thinking: String(b.thinking || ''), signature: String(b.signature || '') });
          if (b.thinking) emitThink(b.thinking);
        } else if (b.type === 'redacted_thinking') {
          claudeBlocks.set(o.index, { type: 'redacted_thinking', data: b.data });
        } else if (b.type === 'text') {
          claudeBlocks.set(o.index, { type: 'text', text: String(b.text || '') });
        } else if (b.type === 'tool_use') {
          claudeBlocks.set(o.index, {
            type: 'tool_use',
            id: String(b.id || nextCallId()),
            name: String(b.name || ''),
            rawArgs: '',
            obj: b.input,
          });
        }
      } else if (o.type === 'content_block_delta' && o.delta && typeof o.delta === 'object') {
        const blk = claudeBlocks.get(o.index);
        if (o.delta.type === 'thinking_delta' && typeof o.delta.thinking === 'string') {
          emitThink(o.delta.thinking);
          if (blk && blk.type === 'thinking') blk.thinking += o.delta.thinking;
        } else if (o.delta.type === 'signature_delta' && typeof o.delta.signature === 'string') {
          if (blk && blk.type === 'thinking') blk.signature += o.delta.signature;
        } else if (o.delta.type === 'text_delta' && typeof o.delta.text === 'string') {
          if (blk && blk.type === 'text') blk.text += o.delta.text;
        } else if (o.delta.type === 'input_json_delta' && typeof o.delta.partial_json === 'string') {
          if (blk && blk.type === 'tool_use') blk.rawArgs += o.delta.partial_json;
        }
      } else if (o.type === 'content_block_stop' && claudeBlocks.has(o.index)) {
        const blk = claudeBlocks.get(o.index);
        claudeBlocks.delete(o.index);
        if (blk.type === 'tool_use') {
          const parsed = parseToolArgsChecked(blk.rawArgs, blk.obj, { truncated: claudeTruncated });
          const finalBlock = { type: 'tool_use', id: blk.id, name: blk.name, input: parsed.args };
          claudeDone.push({ index: o.index, block: finalBlock });
          const call = {
            id: blk.id,
            name: blk.name,
            rawArgs: blk.rawArgs || JSON.stringify(parsed.args),
            args: parsed.args,
            ...(parsed.invalid ? { invalidArgs: true, invalidReason: parsed.reason } : {}),
          };
          claudeCalls.push(call);
          on.call?.(call);
        } else {
          claudeDone.push({ index: o.index, block: blk });
        }
      }
    } else if (kind === 'gemini') {
      for (const c of o.candidates || []) {
        if ((c?.index ?? 0) !== 0) continue;
        const fr = c?.finishReason || c?.finish_reason;
        if (fr === 'MAX_TOKENS' || fr === 'MALFORMED_FUNCTION_CALL') {
          geminiTruncated = true;
          geminiBadReason = `Gemini 输出未正常完成（finishReason: ${fr}）`;
        }
        for (const p of c?.content?.parts || []) pushGeminiPart(p);
      }
    }
  }

  // 非流式整包 JSON 响应也支持完整提取工具调用与思考签名
  function whole(o) {
    if (!o || typeof o !== 'object') return;
    const u = usageOf?.(kind, o);
    if (u) on.usage?.(u);

    if (kind === 'chat') {
      const fr = o.choices?.[0]?.finish_reason;
      if (typeof fr === 'string' && fr) chatFinishReason = fr;
      else chatFinishReason = 'stop';
      if (fr === 'length') chatTruncated = true;
      const m = o.choices?.[0]?.message;
      if (!m) return;
      if ('reasoning_content' in m && m.reasoning_content != null) chatHasReasoning = true;
      if (typeof m.reasoning_content === 'string' && m.reasoning_content) emitThink(m.reasoning_content);
      if (typeof m.content === 'string' && m.content) emitText(m.content);
      for (let i = 0; i < (m.tool_calls || []).length; i++) {
        const tc = m.tool_calls[i];
        chatCalls.set(i, {
          id: String(tc?.id || nextCallId()),
          name: String(tc?.function?.name || ''),
          rawArgs: typeof tc?.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc?.function?.arguments ?? {}),
        });
      }
    } else if (kind === 'resp') {
      if (o.status === 'incomplete') respIncomplete = true;
      for (const it of o.output || []) {
        if (it?.type === 'reasoning') {
          respItems.push(structuredClone(it));
          for (const s of it.summary || []) if (typeof s?.text === 'string') emitThink(s.text);
        } else if (it?.type === 'message') {
          respItems.push(structuredClone(it));
          for (const c of it.content || []) if (c?.type === 'output_text' && typeof c.text === 'string') emitText(c.text);
        } else if (it?.type === 'function_call') {
          const cloned = structuredClone(it);
          const id = String(cloned.call_id || cloned.id || nextCallId());
          cloned.call_id = id;
          respItems.push(cloned);
          const rawArgs = typeof cloned.arguments === 'string' ? cloned.arguments : JSON.stringify(cloned.arguments ?? {});
          const parsed = parseToolArgsChecked(rawArgs, undefined, { truncated: respIncomplete || cloned.status === 'incomplete' });
          const call = {
            id,
            name: String(cloned.name || ''),
            rawArgs,
            args: parsed.args,
            ...(parsed.invalid ? { invalidArgs: true, invalidReason: parsed.reason } : {}),
          };
          respCalls.push(call);
          on.call?.(call);
        }
      }
    } else if (kind === 'claude') {
      if (o.stop_reason === 'max_tokens') claudeTruncated = true;
      const blocks = Array.isArray(o.content) ? o.content : [];
      blocks.forEach((b, idx) => {
        if (!b || typeof b !== 'object') return;
        if (b.type === 'thinking') {
          if (b.thinking) emitThink(b.thinking);
          claudeDone.push({ index: idx, block: { type: 'thinking', thinking: String(b.thinking || ''), signature: String(b.signature || '') } });
        } else if (b.type === 'redacted_thinking') {
          claudeDone.push({ index: idx, block: { type: 'redacted_thinking', data: b.data } });
        } else if (b.type === 'text') {
          if (b.text) emitText(b.text);
          claudeDone.push({ index: idx, block: { type: 'text', text: String(b.text || '') } });
        } else if (b.type === 'tool_use') {
          const id = String(b.id || nextCallId());
          const parsed = parseToolArgsChecked(b.input, undefined, { truncated: claudeTruncated });
          claudeDone.push({ index: idx, block: { type: 'tool_use', id, name: String(b.name || ''), input: parsed.args } });
          const call = {
            id,
            name: String(b.name || ''),
            rawArgs: JSON.stringify(parsed.args),
            args: parsed.args,
            ...(parsed.invalid ? { invalidArgs: true, invalidReason: parsed.reason } : {}),
          };
          claudeCalls.push(call);
          on.call?.(call);
        }
      });
    } else if (kind === 'gemini') {
      const list = Array.isArray(o) ? o : [o];
      for (const item of list) {
        const c0 = item?.candidates?.[0];
        const fr = c0?.finishReason || c0?.finish_reason;
        if (fr === 'MAX_TOKENS' || fr === 'MALFORMED_FUNCTION_CALL') {
          geminiTruncated = true;
          geminiBadReason = `Gemini 输出未正常完成（finishReason: ${fr}）`;
        }
        for (const p of c0?.content?.parts || []) {
          if (typeof p?.text === 'string' && !p.thought) emitText(p.text);
          pushGeminiPart(p);
        }
      }
    }
  }

  function finish() {
    if (kind === 'chat') {
      const calls = [...chatCalls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, c]) => {
          const id = c.id || nextCallId();
          const emptyWithoutFinish = !String(c.rawArgs || '').trim() && !chatFinishReason;
          const parsed = parseToolArgsChecked(c.rawArgs, undefined, { truncated: chatTruncated || emptyWithoutFinish });
          const reason = emptyWithoutFinish && !chatTruncated
            ? '流式工具调用未收到完成原因（finish_reason）且参数为空，疑似中途截断'
            : parsed.reason;
          const call = {
            id,
            name: c.name,
            rawArgs: c.rawArgs,
            args: parsed.args,
            ...(parsed.invalid ? { invalidArgs: true, invalidReason: reason } : {}),
          };
          on.call?.(call);
          return call;
        });
      chatCalls.clear();
      return { calls, roundText, roundThink, hasReasoning: chatHasReasoning };
    }
    if (kind === 'resp') {
      if (respIncomplete && respCalls.length) {
        const tail = respCalls.at(-1);
        tail.invalidArgs = true;
        tail.invalidReason = tail.invalidReason || 'Responses 输出因长度上限未完成（response.incomplete），工具参数可能截断';
      }
      return { calls: respCalls, items: respItems, roundText, roundThink };
    }
    if (kind === 'claude') {
      // 未收到 content_block_stop 的残缺 tool_use 块一律标为不完整参数，禁止盲调真实工具
      for (const [idx, blk] of claudeBlocks.entries()) {
        if (blk.type === 'tool_use') {
          const parsed = parseToolArgsChecked(blk.rawArgs, blk.obj, { truncated: true });
          claudeDone.push({ index: idx, block: { type: 'tool_use', id: blk.id, name: blk.name, input: parsed.args } });
          const call = {
            id: blk.id,
            name: blk.name,
            rawArgs: blk.rawArgs || JSON.stringify(parsed.args),
            args: parsed.args,
            invalidArgs: true,
            invalidReason: '工具调用流未正常闭合（可能被截断）',
          };
          claudeCalls.push(call);
          on.call?.(call);
        } else {
          claudeDone.push({ index: idx, block: blk });
        }
      }
      claudeBlocks.clear();
      // content_block_stop 先于 message_delta(stop_reason: max_tokens) 到达：在整轮收口时补标截断的最后一个调用
      if (claudeTruncated && claudeCalls.length) {
        const tail = claudeCalls.at(-1);
        tail.invalidArgs = true;
        tail.invalidReason = tail.invalidReason || '达到 max_tokens 输出上限，工具参数可能不完整';
      }
      const blocks = claudeDone
        .sort((a, b) => a.index - b.index)
        .map((x) => x.block)
        .filter((b) => !(b.type === 'text' && !b.text));
      return { calls: claudeCalls, blocks, roundText, roundThink };
    }
    if (geminiTruncated && geminiCalls.length) {
      for (const c of geminiCalls) {
        c.invalidArgs = true;
        c.invalidReason = c.invalidReason || geminiBadReason || 'Gemini 输出因长度截断，工具参数可能不完整';
      }
    }
    return { calls: geminiCalls, parts: geminiParts, roundText, roundThink };
  }

  return { event, whole, finish };
}

// 3) 把本轮模型输出（含思考签名与工具调用）和工具结果回填到请求体，准备发下一轮
export function appendToolRound(kind, body, roundState, results) {
  if (kind === 'chat') {
    body.messages.push({
      role: 'assistant',
      content: roundState.roundText || null,
      ...((roundState.roundThink || roundState.hasReasoning) ? { reasoning_content: roundState.roundThink || '' } : {}),
      tool_calls: roundState.calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: {
          name: c.name,
          arguments: typeof c.rawArgs === 'string' && c.rawArgs.trim() ? c.rawArgs : JSON.stringify(c.args || {}),
        },
      })),
    });
    for (const r of results) {
      body.messages.push({ role: 'tool', tool_call_id: r.id, content: r.text });
    }
  } else if (kind === 'resp') {
    if (typeof body.input === 'string') body.input = [{ role: 'user', content: body.input }];
    if (Array.isArray(roundState.items) && roundState.items.length) {
      for (const it of roundState.items) body.input.push(it);
    } else {
      for (const c of roundState.calls) {
        body.input.push({
          type: 'function_call',
          call_id: c.id,
          name: c.name,
          arguments: typeof c.rawArgs === 'string' && c.rawArgs.trim() ? c.rawArgs : JSON.stringify(c.args || {}),
        });
      }
    }
    for (const r of results) {
      body.input.push({ type: 'function_call_output', call_id: r.id, output: r.text });
    }
  } else if (kind === 'claude') {
    const blocks = (roundState.blocks || []).filter((b) => {
      if (b.type === 'text') return !!b.text;
      if (b.type === 'thinking') return !!(b.thinking || b.signature);
      return true;
    });
    body.messages.push({ role: 'assistant', content: blocks });
    body.messages.push({
      role: 'user',
      content: results.map((r) => {
        const imgs = Array.isArray(r.images) ? r.images : [];
        if (!imgs.length) {
          return {
            type: 'tool_result',
            tool_use_id: r.id,
            content: r.text,
            ...(r.isError ? { is_error: true } : {}),
          };
        }
        return {
          type: 'tool_result',
          tool_use_id: r.id,
          content: [
            ...(r.text ? [{ type: 'text', text: r.text }] : []),
            ...imgs.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mimeType, data: im.data } })),
          ],
          ...(r.isError ? { is_error: true } : {}),
        };
      }),
    });
  } else if (kind === 'gemini') {
    const parts = (roundState.parts || []).filter(Boolean);
    body.contents.push({ role: 'model', parts });
    const userParts = [];
    for (const r of results) {
      userParts.push({
        functionResponse: {
          ...(r.rawId ? { id: r.rawId } : {}),
          name: r.name,
          response: r.isError ? { error: r.text } : { result: r.text },
        },
      });
      const imgs = Array.isArray(r.images) ? r.images : [];
      if (imgs.length) {
        userParts.push({ text: `〔紧跟工具 ${r.name}${r.rawId ? ` (${r.rawId})` : ''} 返回的 ${imgs.length} 张图片〕` });
        for (const im of imgs) {
          userParts.push({ inlineData: { mimeType: im.mimeType, data: im.data } });
        }
      }
    }
    body.contents.push({ role: 'user', parts: userParts });
  }
}

// 达到工具轮次上限时，提示模型直接基于现有结果收口回复（并摘掉 tools 防止继续调）
export function appendLimitHint(kind, body, maxRounds) {
  delete body.tools;
  const note = `（本轮工具调用已达上限 ${maxRounds} 次，请直接根据上面已拿到的结果回复用户，不要再调用工具。）`;
  if (kind === 'chat') {
    body.messages.push({ role: 'user', content: note });
  } else if (kind === 'resp') {
    if (typeof body.input === 'string') body.input = [{ role: 'user', content: body.input }];
    body.input.push({ role: 'user', content: note });
  } else if (kind === 'claude') {
    const last = body.messages.at(-1);
    if (last?.role === 'user' && Array.isArray(last.content)) {
      last.content.push({ type: 'text', text: note });
    } else {
      body.messages.push({ role: 'user', content: note });
    }
  } else if (kind === 'gemini') {
    const last = body.contents.at(-1);
    if (last?.role === 'user' && Array.isArray(last.parts)) {
      last.parts.push({ text: note });
    } else {
      body.contents.push({ role: 'user', parts: [{ text: note }] });
    }
  }
}

// 格式化存盘与给前端展示的单步工具记录（避免超长撑爆 chat.jsonl 和前端 DOM）
export function formatStepInput(rawOrObj, limit = TOOL_DEFAULTS.stepInputMax) {
  if (typeof rawOrObj === 'string') return cutText(rawOrObj, limit);
  try { return cutText(JSON.stringify(rawOrObj ?? {}), limit); } catch { return ''; }
}
export function formatStepResult(text, limit = TOOL_DEFAULTS.stepResultMax) {
  return cutText(String(text ?? ''), limit);
}

// ---- 4) 缓存加固与分级降级 ----
// Claude：在保留顶层 cache_control（兼容旧测试与官方自动断点）的同时，也在 tools 末尾、system 末尾、历史倒数第二条打标准分段断点；
// OpenAI（chat / resp）：附带稳定 prompt_cache_key（粘性路由）和可选 24h prompt_cache_retention。
// 降级档位（由 upCall 按 400 自动步进）：
// - full：全部开启
// - blocks（仅 claude）：去掉顶层 cache_control 和 ttl，仅留标准分段 ephemeral 断点（兼容只认分段断点的中转）
// - no-oai-cache（仅 chat / resp）：去掉 OAI cache 参数，保住 stream_options
// - plain：全部可选附加项剥离（最保守兼容）
function claudeCacheMark(conf, { withTtl = true } = {}) {
  return withTtl && conf?.cacheTtl === '1h'
    ? { type: 'ephemeral', ttl: '1h' }
    : { type: 'ephemeral' };
}

function stripClaudeBlockMarks(body, { restoreStrings = false } = {}) {
  if (Array.isArray(body.tools)) {
    for (const t of body.tools) if (t && typeof t === 'object') delete t.cache_control;
  }
  if (Array.isArray(body.system)) {
    for (const s of body.system) if (s && typeof s === 'object') delete s.cache_control;
  }
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (restoreStrings && m && Object.prototype.hasOwnProperty.call(m, '_origContentStr')) {
        m.content = m._origContentStr;
      } else if (Array.isArray(m?.content)) {
        for (const b of m.content) if (b && typeof b === 'object') delete b.cache_control;
      }
    }
  }
}

export function applyCacheHints(kind, body, conf, ai, level = 'full') {
  if (kind === 'claude') {
    if (typeof body.system === 'string' && !Object.prototype.hasOwnProperty.call(body, '_origSystemStr')) {
      Object.defineProperty(body, '_origSystemStr', { value: body.system, configurable: true });
    }
    stripClaudeBlockMarks(body, { restoreStrings: level === 'plain' });
    delete body.cache_control;
    if (level === 'plain') {
      if (Object.prototype.hasOwnProperty.call(body, '_origSystemStr')) body.system = body._origSystemStr;
      return;
    }
    const mark = claudeCacheMark(conf, { withTtl: level === 'full' });
    if (level === 'full') body.cache_control = { ...mark };

    // 1) 工具清单末尾打断点（锁定 MCP 工具前缀）
    if (Array.isArray(body.tools) && body.tools.length) {
      body.tools.at(-1).cache_control = { ...mark };
    }
    // 2) system 末尾打断点：
    //    在 blocks 降级档（中转不认顶层 cache_control）、或带 tools / 1h TTL、或 system 本已是数组时按块打标；
    //    普通默认场景保留 string 形态的 system（由顶层 cache_control 自动覆盖，同时兼容已有单测与极简中转）
    const wantSystemBlock = level === 'blocks' || Array.isArray(body.system) || !!body.tools?.length || conf?.cacheTtl === '1h';
    if (wantSystemBlock) {
      if (typeof body.system === 'string' && body.system) {
        body.system = [{ type: 'text', text: body.system, cache_control: { ...mark } }];
      } else if (Array.isArray(body.system) && body.system.length) {
        body.system.at(-1).cache_control = { ...mark };
      }
    }
    // 3) 历史倒数第二条起往前找最后一个非 thinking/redacted_thinking 块打断点（Anthropic 严禁在 thinking 块上打 cache_control）
    if (Array.isArray(body.messages) && body.messages.length >= 2) {
      for (let mi = body.messages.length - 2; mi >= 0; mi--) {
        const m = body.messages[mi];
        if (!m) continue;
        if (typeof m.content === 'string' && m.content) {
          if (!Object.prototype.hasOwnProperty.call(m, '_origContentStr')) {
            Object.defineProperty(m, '_origContentStr', { value: m.content, configurable: true });
          }
          m.content = [{ type: 'text', text: m.content, cache_control: { ...mark } }];
          break;
        }
        if (Array.isArray(m.content) && m.content.length) {
          let marked = false;
          for (let bi = m.content.length - 1; bi >= 0; bi--) {
            const b = m.content[bi];
            if (b && typeof b === 'object' && b.type !== 'thinking' && b.type !== 'redacted_thinking') {
              b.cache_control = { ...mark };
              marked = true;
              break;
            }
          }
          if (marked) break;
        }
      }
    }
    return;
  }

  if (kind === 'chat' || kind === 'resp') {
    if (level === 'plain') {
      delete body.stream_options;
      delete body.prompt_cache_key;
      delete body.prompt_cache_retention;
      return;
    }
    if (level === 'no-oai-cache') {
      delete body.prompt_cache_key;
      delete body.prompt_cache_retention;
      return;
    }
    body.prompt_cache_key = conf?.cacheKey || `cloud-island:${ai}`;
    if (conf?.cacheTtl === '24h' || conf?.cacheRetention === '24h') {
      body.prompt_cache_retention = '24h';
    }
  }
}

export function nextCacheFallback(kind, currentLevel) {
  if (kind === 'claude') {
    if (currentLevel === 'full') return 'blocks';
    if (currentLevel === 'blocks') return 'plain';
    return null;
  }
  if (kind === 'chat' || kind === 'resp') {
    if (currentLevel === 'full') return 'no-oai-cache';
    if (currentLevel === 'no-oai-cache') return 'plain';
    return null;
  }
  return null;
}

// ---- 5) 真实 token 估算与历史工具瘦身 ----
// 仅在没收到上游真实 token 或计算新增消息增量时使用：中文等非 ASCII 约 1.2 token/字，ASCII 约 0.28 token/字符
export function estimateTokens(text, imgCount = 0) {
  const s = String(text || '');
  let nonAscii = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) nonAscii++;
  const ascii = s.length - nonAscii;
  return Math.ceil(nonAscii * 1.2 + ascii * 0.28) + (Number(imgCount) || 0) * TOOL_DEFAULTS.imgTokensEst;
}

// 进历史发回模型的固定工具摘要：当轮看全，进历史后一次性定型且永不再改（既瘦身又不破坏前缀缓存）
export function formatHistorySteps(steps, {
  perStep = TOOL_DEFAULTS.historyStepMax,
  totalMax = TOOL_DEFAULTS.historyStepsTotal,
} = {}) {
  if (!Array.isArray(steps) || !steps.length) return '';
  const items = [];
  for (const st of steps) {
    if (!st || st.kind !== 'tool') continue;
    // 只对真正执行过（有结果或图片）的 MCP 步骤写进历史摘要，避免旧版未执行工具空占位
    if (st.result === undefined && !(Array.isArray(st.imgs) && st.imgs.length)) continue;
    const label = st.rawName || st.name || 'tool';
    const oneLine = String(st.result || '').replace(/\s+/g, ' ').trim();
    const imgNote = Array.isArray(st.imgs) && st.imgs.length ? ` [图片:${st.imgs.join(',')}]` : '';
    const statusTag = st.isError ? '（失败）' : '';
    const body = oneLine ? ` → ${cutText(oneLine, perStep)}` : '';
    items.push(`${label}${statusTag}${body}${imgNote}`);
  }
  if (!items.length) return '';
  return `〔本轮已调工具：${cutText(items.join('；'), totalMax)}〕`;
}

// ---- 6) API 真压缩：精准切分「待压缩旧对话」与「保留最近 N 轮原文」、构造摘要提示词与稳定前情前缀 ----
// 从后往前数 keepTurns 条 role==='me' 的消息作为保留起点；返回 { older, kept, fromId }
export function splitForCompact(liveMsgs, keepTurns = TOOL_DEFAULTS.compactKeepTurns) {
  const n = Math.max(1, Math.min(20, Number(keepTurns) || TOOL_DEFAULTS.compactKeepTurns));
  const list = Array.isArray(liveMsgs) ? liveMsgs : [];
  let seen = 0;
  let cutIdx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === 'me') {
      seen++;
      if (seen === n) {
        cutIdx = i;
        break;
      }
    }
  }
  if (cutIdx <= 0) return { older: [], kept: list, fromId: null };
  return {
    older: list.slice(0, cutIdx),
    kept: list.slice(cutIdx),
    fromId: list[cutIdx]?.id || null,
  };
}

// 单条消息超长时兼顾开头与结尾（保留结尾拍板结论和路径），不让尾部白白截丢
function cutHeadTail(s, headMax = 800, tailMax = 400) {
  const chars = [...String(s ?? '')];
  if (chars.length <= headMax + tailMax + 10) return chars.join('');
  return `${chars.slice(0, headMax).join('')} …（中略 ${chars.length - headMax - tailMax} 字）… ${chars.slice(-tailMax).join('')}`;
}

// 构造给模型做「真压缩」的摘要提示词：合并已有旧摘要 + 新落入旧区的对话，绝不编造
export function buildCompactPrompt({ prevSummary = '', olderMsgs = [], note = '', maxChars = TOOL_DEFAULTS.compactMaxChars } = {}) {
  const lines = [];
  if (prevSummary) {
    lines.push('【更早的前情摘要】', prevSummary.trim(), '');
  }
  lines.push('【待浓缩的对话记录】');
  for (const m of olderMsgs) {
    const who = m.role === 'me' ? '用户' : '助手';
    const parts = [];
    if (m.text && String(m.text).trim()) parts.push(String(m.text).trim());
    if (m.img?.length) parts.push(`（附 ${m.img.length} 张图片）`);
    if (m.files?.length) parts.push(`（附文件：${m.files.map((f) => f.name).join('、')}）`);
    if (m.role === 'ai' && m.steps?.length) {
      const s = formatHistorySteps(m.steps);
      if (s) parts.push(s);
    }
    if (parts.length) lines.push(`${who}：${cutHeadTail(parts.join(' '), 800, 400)}`);
  }
  lines.push(
    '',
    '请把以上内容浓缩成一份简洁、准确的前情交接摘要（中文，控制在 ' + Math.min(maxChars, 1500) + ' 字以内）：',
    '1. 保留关键事实、已经敲定的决定、偏好约定、重要进展、未完成的待办和情绪氛围；',
    '2. 提到的重要文件路径、编号或专有名词请保留原样；',
    '3. 只写上面确实出现过的内容，绝不编造；不要写客套话，直接输出摘要正文。',
  );
  if (note && String(note).trim()) {
    lines.push(`4. 用户特别叮嘱重点保留：${cutText(String(note).trim(), 300)}`);
  }
  return lines.join('\n');
}

// 把压缩摘要包装成稳定不变的一对前情对话（放历史最前、不动 system 与工具清单，保四家前缀缓存且角色严格交替）
export function compactPrefixTurns(compaction) {
  if (!compaction || typeof compaction.summary !== 'string' || !compaction.summary.trim()) return [];
  const head = `〔前情压缩摘要（更早的 ${compaction.coveredCount || 0} 条对话已浓缩如下，随后紧接完整保留的最近原文）〕\n${compaction.summary.trim()}`;
  return [
    { role: 'user', text: head, img: [] },
    { role: 'assistant', text: '好的，我记着这些前情，接着往下聊。', img: [] },
  ];
}
