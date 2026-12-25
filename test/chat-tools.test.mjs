// 云岛 Cloud-Island · White-ting
// 模块 2 单元测试：四家 API（OpenAI Chat / Responses / Anthropic / Gemini）多步 MCP 工具调用循环、
// 思考签名原样回传、Gemini Schema 清洗、工具报错容错、步数上限收口、用户中途停止与工具清单防抖兜底。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openStore } from '../lib/store.mjs';
import { openChat } from '../lib/chat.mjs';
import { openMcpClient } from '../lib/mcp-client.mjs';
import { cleanGeminiSchema } from '../lib/chat-tools.mjs';
import { makeNet } from '../lib/net.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yd-chat-tools-'));
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function makeFakeRes() {
  const chunks = [];
  return {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead() { this.headersSent = true; },
    flushHeaders() {},
    write(s) { chunks.push(String(s)); },
    end() { this.writableEnded = true; },
    events() {
      return chunks
        .join('')
        .split('\n\n')
        .map((b) => b.trim())
        .filter((b) => b.startsWith('data:'))
        .map((b) => JSON.parse(b.slice(5).trim()));
    },
  };
}

// 启动一个本地假 Streamable HTTP MCP 服务，提供 lookup、fail_tool、slow_tool 三个工具
async function startFakeMcp(t, { failToolsListAfter = Infinity } = {}) {
  let listHits = 0;
  const srv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
    }
    if (msg.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
    if (msg.method === 'tools/list') {
      listHits++;
      if (listHits > failToolsListAfter) { res.writeHead(503); return res.end('temp down'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            {
              name: 'lookup',
              description: '查询记忆',
              inputSchema: {
                $schema: 'http://json-schema.org/draft-07/schema#',
                type: 'object',
                additionalProperties: false,
                properties: {
                  q: { type: ['string', 'null'], default: '', description: '关键词' },
                },
                required: ['q'],
              },
            },
            { name: 'boom', description: '模拟报错工具', inputSchema: { type: 'object', properties: {} } },
            { name: 'slow', description: '模拟耗时工具', inputSchema: { type: 'object', properties: {} } },
          ],
        },
      }));
    }
    if (msg.method === 'tools/call') {
      if (msg.params.name === 'lookup') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: `查到记录:${msg.params.arguments?.q || ''}` }] },
        }));
      }
      if (msg.params.name === 'boom') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { isError: true, content: [{ type: 'text', text: '数据库连接失败' }] },
        }));
      }
      if (msg.params.name === 'slow') {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'done' }] } }));
          }
        }, 5000);
        timer.unref();
        req.on('close', () => clearTimeout(timer));
        return;
      }
    }
    res.writeHead(400);
    res.end();
  });
  const url = await listen(srv);
  t.after(() => closeServer(srv));
  return { url: `${url}/mcp`, baseUrl: url };
}

test('Gemini Schema 清洗：剥掉不支持字段并把数组 type 转为 nullable', () => {
  const cleaned = cleanGeminiSchema({
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    properties: {
      q: { type: ['string', 'null'], default: 'x', description: '查什么' },
      tags: { type: 'array', items: { type: 'string', minLength: 1 } },
    },
    required: ['q'],
  });
  assert.equal('$schema' in cleaned, false);
  assert.equal('additionalProperties' in cleaned, false);
  assert.equal(cleaned.properties.q.type, 'string');
  assert.equal(cleaned.properties.q.nullable, true);
  assert.equal('default' in cleaned.properties.q, false);
  assert.equal(cleaned.properties.tags.items.type, 'string');
  assert.equal('minLength' in cleaned.properties.tags.items, false);
});

test('OpenAI Chat 多步工具循环 + reasoning_content 回传', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mcpSrv = await startFakeMcp(t);

  const reqBodies = [];
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    reqBodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (reqBodies.length === 1) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '先查一下记忆' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_oai_1', function: { name: 'mcp__m1__lookup', arguments: '{"q":' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"苹果"}' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 120, completion_tokens: 20 } })}\n\n`);
      res.write('data: [DONE]\n\n');
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '查到了，是苹果。' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 180, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens: 12 } })}\n\n`);
      res.write('data: [DONE]\n\n');
    }
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: { m1: { type: 'http', url: mcpSrv.url } } }));
  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([{ id: 'a1', model: 'gpt-5', style: 'openai', url: upUrl, mcp: ['m1'] }]));

  const store = openStore({ dir });
  const mcpClient = openMcpClient({ dir, net: makeNet({ allow: mcpSrv.baseUrl }) });
  t.after(() => mcpClient.closeAll());
  const chat = openChat({ dir, store, mcpClient });

  const res = makeFakeRes();
  await chat.send('a1', { text: '帮我查苹果' }, res);

  assert.equal(reqBodies.length, 2);
  assert.equal(reqBodies[0].tools.length, 3);
  const asstMsg = reqBodies[1].messages.find((m) => m.role === 'assistant' && m.tool_calls);
  assert.equal(asstMsg.reasoning_content, '先查一下记忆');
  assert.equal(asstMsg.tool_calls[0].id, 'call_oai_1');
  const toolMsg = reqBodies[1].messages.find((m) => m.role === 'tool');
  assert.equal(toolMsg.tool_call_id, 'call_oai_1');
  assert.equal(toolMsg.content, '查到记录:苹果');

  const evs = res.events();
  assert.ok(evs.some((e) => e.type === 'step' && e.status === 'running' && e.rawName === 'lookup'));
  assert.ok(evs.some((e) => e.type === 'step' && e.status === 'done' && e.result === '查到记录:苹果'));
  assert.equal(evs.at(-1).type, 'done');

  const saved = chat.readAll('a1').find((m) => m.role === 'ai');
  assert.equal(saved.text, '查到了，是苹果。');
  assert.equal(saved.steps[0].result, '查到记录:苹果');
});

test('OpenAI Responses 多步工具循环 + reasoning item 原样回传', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mcpSrv = await startFakeMcp(t);

  const reqBodies = [];
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    reqBodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (reqBodies.length === 1) {
      res.write(`data: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: '查工具' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.output_item.done', item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC_REASON_TOKEN', summary: [{ type: 'summary_text', text: '查工具' }] } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'fc_1', name: 'mcp__m1__lookup', arguments: '{"q":"橙子"}' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 90, output_tokens: 15 } } })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '找到橙子了。' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 150, input_tokens_details: { cached_tokens: 80 }, output_tokens: 10 } } })}\n\n`);
    }
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: { m1: { type: 'http', url: mcpSrv.url } } }));
  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([{ id: 'r1', model: 'gpt-5', style: 'responses', think: true, url: upUrl, mcp: ['m1'] }]));

  const store = openStore({ dir });
  const mcpClient = openMcpClient({ dir, net: makeNet({ allow: mcpSrv.baseUrl }) });
  t.after(() => mcpClient.closeAll());
  const chat = openChat({ dir, store, mcpClient });

  const res = makeFakeRes();
  await chat.send('r1', { text: '查橙子' }, res);

  assert.equal(reqBodies.length, 2);
  assert.ok(reqBodies[1].input.some((it) => it.type === 'reasoning' && it.encrypted_content === 'ENC_REASON_TOKEN'));
  assert.ok(reqBodies[1].input.some((it) => it.type === 'function_call' && it.call_id === 'fc_1'));
  assert.ok(reqBodies[1].input.some((it) => it.type === 'function_call_output' && it.call_id === 'fc_1' && it.output === '查到记录:橙子'));
  assert.equal(chat.readAll('r1').find((m) => m.role === 'ai').text, '找到橙子了。');
});

test('Anthropic 思考模式 + signature / redacted_thinking 原样回传 + 工具报错喂回模型', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mcpSrv = await startFakeMcp(t);

  const reqBodies = [];
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    reqBodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (reqBodies.length === 1) {
      res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 100 } } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '我要调两个工具' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG_PART_1_' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG_PART_2' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'REDACTED_BLOB' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu_1', name: 'mcp__m1__lookup', input: {} } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"q":"海盐"}' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 2 })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'tu_2', name: 'mcp__m1__boom', input: {} } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 3 })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 40 } })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 50, cache_read_input_tokens: 250, cache_creation_input_tokens: 0 } } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '海盐查到了，另一个工具报错已处理。' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 20 } })}\n\n`);
    }
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: { m1: { type: 'http', url: mcpSrv.url } } }));
  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([{ id: 'c1', model: 'claude-opus-4-6', style: 'anthropic', think: true, url: upUrl, mcp: ['m1'] }]));

  const store = openStore({ dir });
  const mcpClient = openMcpClient({ dir, net: makeNet({ allow: mcpSrv.baseUrl }) });
  t.after(() => mcpClient.closeAll());
  const chat = openChat({ dir, store, mcpClient });

  const res = makeFakeRes();
  await chat.send('c1', { text: '查海盐并测报错' }, res);

  assert.equal(reqBodies.length, 2);
  const assistantBlocks = reqBodies[1].messages.at(-2).content;
  assert.deepEqual(assistantBlocks[0], { type: 'thinking', thinking: '我要调两个工具', signature: 'SIG_PART_1_SIG_PART_2' });
  assert.deepEqual(assistantBlocks[1], { type: 'redacted_thinking', data: 'REDACTED_BLOB' });
  assert.equal(assistantBlocks[2].type, 'tool_use');
  assert.equal(assistantBlocks[3].type, 'tool_use');

  const toolResults = reqBodies[1].messages.at(-1).content;
  assert.deepEqual(toolResults[0], { type: 'tool_result', tool_use_id: 'tu_1', content: '查到记录:海盐' });
  assert.deepEqual(toolResults[1], { type: 'tool_result', tool_use_id: 'tu_2', content: '数据库连接失败', is_error: true });

  const saved = chat.readAll('c1').find((m) => m.role === 'ai');
  assert.equal(saved.text, '海盐查到了，另一个工具报错已处理。');
  assert.equal(saved.steps[1].isError, true);
});

test('Gemini 思考模式 + thoughtSignature 原样回传 + Schema 清洗', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mcpSrv = await startFakeMcp(t);

  const reqBodies = [];
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    reqBodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (reqBodies.length === 1) {
      res.write(`data: ${JSON.stringify({
        candidates: [{
          index: 0,
          content: {
            role: 'model',
            parts: [
              { thought: true, text: '先去查一下' },
              { functionCall: { name: 'mcp__m1__lookup', args: { q: '星图' } }, thoughtSignature: 'GEM_THOUGHT_SIG_XYZ' },
            ],
          },
        }],
        usageMetadata: { promptTokenCount: 110, candidatesTokenCount: 15, thoughtsTokenCount: 10 },
      })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({
        candidates: [{
          index: 0,
          content: { role: 'model', parts: [{ text: '星图已经找到。' }] },
        }],
        usageMetadata: { promptTokenCount: 160, cachedContentTokenCount: 90, candidatesTokenCount: 10, thoughtsTokenCount: 0 },
      })}\n\n`);
    }
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: { m1: { type: 'http', url: mcpSrv.url } } }));
  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([{ id: 'g1', model: 'gemini-2.5-pro', style: 'gemini', think: true, url: upUrl, mcp: ['m1'] }]));

  const store = openStore({ dir });
  const mcpClient = openMcpClient({ dir, net: makeNet({ allow: mcpSrv.baseUrl }) });
  t.after(() => mcpClient.closeAll());
  const chat = openChat({ dir, store, mcpClient });

  const res = makeFakeRes();
  await chat.send('g1', { text: '查星图' }, res);

  assert.equal(reqBodies.length, 2);
  // 校验 Gemini tools Schema 已清洗
  const decl = reqBodies[0].tools[0].functionDeclarations.find((d) => d.name === 'mcp__m1__lookup');
  assert.equal('$schema' in decl.parameters, false);
  assert.equal(decl.parameters.properties.q.nullable, true);
  // 校验 thoughtSignature 完整回传
  const modelParts = reqBodies[1].contents.at(-2).parts;
  assert.equal(modelParts.find((p) => p.functionCall)?.thoughtSignature, 'GEM_THOUGHT_SIG_XYZ');
  assert.equal(reqBodies[1].contents.at(-1).parts[0].functionResponse.response.result, '查到记录:星图');
  assert.equal(chat.readAll('g1').find((m) => m.role === 'ai').text, '星图已经找到。');
});

test('步数上限收口 + 中途停止慢工具 + 工具清单刷新抖动兜底', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mcpSrv = await startFakeMcp(t, { failToolsListAfter: 1 });

  let mode = 'loop';
  const reqBodies = [];
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    reqBodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (mode === 'loop') {
      if (body.tools) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `c_${reqBodies.length}`, function: { name: 'mcp__m1__lookup', arguments: '{"q":"k"}' } }] } }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '达到上限，直接总结给你。' } }] })}\n\n`);
      }
    } else if (mode === 'slow') {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c_slow', function: { name: 'mcp__m1__slow', arguments: '{}' } }] } }] })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: { m1: { type: 'http', url: mcpSrv.url } } }));
  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([{ id: 'l1', model: 'gpt-5', style: 'openai', maxToolRounds: 2, url: upUrl, mcp: ['m1'] }]));

  const store = openStore({ dir });
  let clock = 1_000_000;
  const mcpClient = openMcpClient({ dir, net: makeNet({ allow: mcpSrv.baseUrl }), now: () => clock, toolsCacheMs: 100 });
  t.after(() => mcpClient.closeAll());
  const chat = openChat({ dir, store, mcpClient });

  // 1) maxToolRounds=2：跑 2 轮工具后第 3 次自动摘掉 tools 收口
  const r1 = makeFakeRes();
  await chat.send('l1', { text: '一直查' }, r1);
  assert.equal(reqBodies.length, 3);
  assert.equal('tools' in reqBodies[2], false);
  assert.equal(chat.readAll('l1').find((m) => m.role === 'ai').text, '达到上限，直接总结给你。');

  // 2) 缓存过期后上游 tools/list 抖动 503：仍沿用上次工具清单，不丢失工具也不打穿模型缓存
  clock += 500;
  const fallbackList = await mcpClient.listTools(['m1']);
  assert.equal(fallbackList.tools.length, 3);
  assert.equal(fallbackList.errors.length, 0);

  // 3) 调慢工具中途 chat.stop('l1') 立刻中止不悬挂
  mode = 'slow';
  const r2 = makeFakeRes();
  const sendP = chat.send('l1', { text: '慢查询' }, r2);
  setTimeout(() => { chat.stop('l1'); }, 120);
  await sendP;
  assert.equal(r2.events().at(-1).cut, true);
});
