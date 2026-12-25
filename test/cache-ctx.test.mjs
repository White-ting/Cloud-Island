// 云岛 Cloud-Island · White-ting
// 模块 3 单元测试：Claude/OpenAI 缓存加固与智能分级降级、切点与开场重启持久化、真实 token 容量裁剪、工具历史瘦身与 MCP 图片落库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openStore } from '../lib/store.mjs';
import { openChat } from '../lib/chat.mjs';
import { openFiles } from '../lib/files.mjs';
import { openMcpClient } from '../lib/mcp-client.mjs';
import { makeNet } from '../lib/net.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yd-cache-ctx-'));
}
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}
function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}
function makeFakeRes() {
  const chunks = [];
  return {
    headersSent: false, writableEnded: false, destroyed: false,
    writeHead() { this.headersSent = true; }, flushHeaders() {},
    write(s) { chunks.push(String(s)); }, end() { this.writableEnded = true; },
    events() {
      return chunks.join('').split('\n\n').map((b) => b.trim()).filter((b) => b.startsWith('data:')).map((b) => JSON.parse(b.slice(5).trim()));
    },
  };
}

// 1x1 合法 PNG 字节
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('Claude 分段缓存断点 + 1h TTL + 中转不认顶层/ttl 时自动降级保住分段断点', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const seen = [];
  let rejectTopCache = false;
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    seen.push(body);
    if (rejectTopCache && body.cache_control) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'unknown top-level cache_control or ttl' } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 0 } } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '收到。' } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 5 } })}\n\n`);
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([
    { id: 'c1', model: 'claude-opus-4-6', style: 'anthropic', cacheTtl: '1h', url: upUrl },
    { id: 'c2', model: 'claude-opus-4-6', style: 'anthropic', cacheTtl: '1h', url: upUrl },
  ]));
  const store = openStore({ dir });
  const hooks = { start: async () => ({ context: '固定开场记忆' }), before: async () => ({ context: '动态召回' }), after: async () => ({}) };
  const chat = openChat({ dir, store, hooks });

  // 第 1、2 轮验证 1h 顶层 + system + 历史倒数第二条分段断点
  await chat.send('c1', { text: '第一句' }, makeFakeRes());
  await chat.send('c1', { text: '第二句' }, makeFakeRes());
  const b2 = seen.at(-1);
  assert.deepEqual(b2.cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.deepEqual(b2.system.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.deepEqual(b2.messages.at(-2).content.at(-1).cache_control, { type: 'ephemeral', ttl: '1h' });

  // 模拟中转不认顶层 cache_control / ttl：自动降级为 blocks，保住 system 分段 ephemeral 断点
  rejectTopCache = true;
  await chat.send('c2', { text: '测中转降级' }, makeFakeRes());
  const downgraded = seen.at(-1);
  assert.equal('cache_control' in downgraded, false);
  assert.deepEqual(downgraded.system.at(-1).cache_control, { type: 'ephemeral' });
  assert.equal(chat.ctxInfo('c2').cacheLevel, 'blocks');
});

test('OpenAI prompt_cache_key 与 24h retention：兼容中转拒收时自动剥离并保住 stream_options', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const seen = [];
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    seen.push(body);
    if (body.model === 'relay-m' && body.prompt_cache_key) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'unsupported param prompt_cache_key' } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '好。' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 300, prompt_tokens_details: { cached_tokens: 200 }, completion_tokens: 5 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([
    { id: 'o1', model: 'gpt-5', style: 'openai', cacheTtl: '24h', cacheKey: 'my-oai-key', url: upUrl },
    { id: 'o2', model: 'relay-m', style: 'openai', cacheTtl: '24h', url: upUrl },
  ]));
  const store = openStore({ dir });
  const chat = openChat({ dir, store });

  await chat.send('o1', { text: '你好' }, makeFakeRes());
  assert.equal(seen[0].prompt_cache_key, 'my-oai-key');
  assert.equal(seen[0].prompt_cache_retention, '24h');

  await chat.send('o2', { text: '测中转' }, makeFakeRes());
  // 第一次带了被 400 拒，第二次剥掉 prompt_cache_* 但仍保住 stream_options
  const okBody = seen.at(-1);
  assert.equal('prompt_cache_key' in okBody, false);
  assert.equal('prompt_cache_retention' in okBody, false);
  assert.deepEqual(okBody.stream_options, { include_usage: true });
  assert.equal(chat.ctxInfo('o2').cacheLevel, 'no-oai-cache');
});

test('切点与开场记忆落盘持久化：模拟后端重启后前缀与开场一字不动', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const seen = [];
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    seen.push(JSON.parse(raw));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '嗯。' } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([
    { id: 'p1', model: 'm', style: 'openai', url: upUrl },
  ]));

  let startCalls = 0;
  let clock = 1_700_000_000_000;
  const hooks = {
    start: async () => ({ context: `开场第${++startCalls}版` }),
    before: async () => ({ context: '' }),
    after: async () => ({}),
  };

  // 第一个实例：设 last=2（1.5倍即超3轮时切回2轮），聊 5 句让第 5 句刚好把切点落盘在「第3句」
  const store1 = openStore({ dir, now: () => clock });
  const chat1 = openChat({ dir, store: store1, hooks, now: () => clock });
  chat1.setCtx('p1', { mode: 'last', n: 2 });
  for (let i = 1; i <= 5; i++) {
    clock += 10_000;
    await chat1.send('p1', { text: `第${i}句` }, makeFakeRes());
  }
  const beforeRestartFirst = seen.at(-1).messages.find((m) => m.role === 'user').content;
  const beforeRestartSys = seen.at(-1).messages.find((m) => m.role === 'system').content;
  assert.equal(beforeRestartFirst, '第3句');
  assert.equal(startCalls, 1);

  // 模拟进程重启：新建全新的 store2 / chat2（1 分钟后，仍在 6 小时同一场内）
  // 若未持久化切点，第 6 句会重算切成「第4句」打穿缓存；持久化后应稳稳继续从「第3句」起
  clock += 60_000;
  const store2 = openStore({ dir, now: () => clock });
  const chat2 = openChat({ dir, store: store2, hooks, now: () => clock });
  await chat2.send('p1', { text: '第6句' }, makeFakeRes());

  const afterRestartFirst = seen.at(-1).messages.find((m) => m.role === 'user').content;
  const afterRestartSys = seen.at(-1).messages.find((m) => m.role === 'system').content;
  assert.equal(afterRestartFirst, beforeRestartFirst); // 重启后切点纹丝不动
  assert.equal(afterRestartSys, beforeRestartSys);     // 重启后开场记忆纹丝不动，未重拉
  assert.equal(startCalls, 1);
});

test('真实 token 上下文（ctxTokens）驱动裁剪 + ctxInfo 返回真实读数', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const seen = [];
  let reportedIn = 600;
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    seen.push(JSON.parse(raw));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '好。' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: reportedIn, prompt_tokens_details: { cached_tokens: 400 }, completion_tokens: 10 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([
    { id: 't1', model: 'm', style: 'openai', ctxTokens: 1000, url: upUrl },
  ]));
  const store = openStore({ dir });
  const chat = openChat({ dir, store });

  // 聊几轮，上游报真实 token 涨到 990
  for (let i = 1; i <= 3; i++) {
    reportedIn = i === 3 ? 990 : 300 * i;
    await chat.send('t1', { text: `话题${i}` + '字'.repeat(40) }, makeFakeRes());
  }
  const infoBefore = chat.ctxInfo('t1');
  assert.equal(infoBefore.lastIn, 990);
  assert.equal(infoBefore.lastHit, 400);
  assert.equal(infoBefore.ctxTokens, 1000);
  assert.ok(infoBefore.ratio >= 0.99);

  // 再发一句，真实 token 990 + 新句估算 > 1000，触发裁剪
  const r4 = makeFakeRes();
  await chat.send('t1', { text: '触发真实token裁剪的一句' + '字'.repeat(30) }, r4);
  assert.ok((r4.events().at(-1).trimmed || 0) > 0);
});

test('工具历史瘦身 + MCP 工具返回图片自动落库：当轮看原图、进历史只留精简摘要与路径', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const longToolBody = '详'.repeat(1200);
  const mcpSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'img1' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
    }
    if (msg.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'draw', description: '画图', inputSchema: { type: 'object', properties: {} } }] } }));
    }
    if (msg.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [
            { type: 'text', text: longToolBody },
            { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 },
          ],
        },
      }));
    }
    res.writeHead(400);
    res.end();
  });
  const mcpUrl = await listen(mcpSrv);
  t.after(() => closeServer(mcpSrv));

  const seen = [];
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    seen.push(JSON.parse(raw));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (seen.length === 1) {
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_draw', name: 'mcp__art__draw', input: {} } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: seen.length === 2 ? '画好了！' : '我记得刚才画过。' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    }
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: { art: { type: 'http', url: `${mcpUrl}/mcp` } } }));
  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([{ id: 'c_art', model: 'claude-opus-4-6', style: 'anthropic', url: upUrl, mcp: ['art'] }]));

  const store = openStore({ dir });
  const files = openFiles({ dir });
  const mcpClient = openMcpClient({ dir, net: makeNet({ allow: mcpUrl }) });
  t.after(() => mcpClient.closeAll());
  const chat = openChat({ dir, store, files, mcpClient });

  // 第一句：触发 draw 工具，返回长文本 + PNG
  await chat.send('c_art', { text: '画张图' }, makeFakeRes());

  // 1) 当轮第 2 次发给 Anthropic 的 tool_result 里包含完整长文本 + base64 原图
  const toolResBlock = seen[1].messages.at(-1).content[0];
  assert.equal(toolResBlock.type, 'tool_result');
  assert.ok(Array.isArray(toolResBlock.content));
  assert.ok(toolResBlock.content.some((b) => b.type === 'image' && b.source.data === TINY_PNG_B64));
  assert.ok(toolResBlock.content.some((b) => b.type === 'text' && b.text.includes(longToolBody)));

  // 2) 存进聊天记录的 AI 消息已挂上落库后的 /api/file/... 路径，且仓库里真实可读
  const savedAi = chat.readAll('c_art').find((m) => m.role === 'ai');
  assert.equal(savedAi.img.length, 1);
  assert.match(savedAi.img[0], /^\/api\/file\/f[a-z0-9]+$/);
  const fileId = savedAi.img[0].split('/').pop();
  assert.equal(files.get(fileId).meta.kind, 'img');

  // 3) 下一句再聊：发给模型的历史里，不再有 1200 字原文、不再有 base64 原图，只有极简摘要与路径
  await chat.send('c_art', { text: '还记得刚画的吗' }, makeFakeRes());
  const req3Str = JSON.stringify(seen[2].messages);
  assert.equal(req3Str.includes(TINY_PNG_B64), false);
  assert.equal(req3Str.includes('详'.repeat(300)), false);
  assert.ok(req3Str.includes(savedAi.img[0]));
  assert.ok(req3Str.includes('本轮已调工具：draw'));
});
