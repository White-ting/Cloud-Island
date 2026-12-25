// 云岛 Cloud-Island · White-ting
// 模块 5 端到端 HTTP 联调测试：完整拉起 createServer + openMcpClient + openChat + openFiles + web/index.html，
// 验证外部 MCP 状态与试连、禁止网页改 mcp.json、真实 SSE 聊天气泡工具步骤+图片落库、ctx-info 真实 token/预警线、手动与清除压缩。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { openStore } from '../lib/store.mjs';
import { openChat } from '../lib/chat.mjs';
import { openFiles } from '../lib/files.mjs';
import { openMcpClient } from '../lib/mcp-client.mjs';
import { createServer } from '../lib/server.mjs';
import { makeNet } from '../lib/net.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yd-e2e-'));
}
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}
function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('模块 5 全链路 HTTP 联调：MCP 面板接口 + SSE 调工具存图 + ctx-info 预警线 + 手动/清除压缩 + 前端页面语法', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1) 假 MCP 服务
  const mcpSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'e2e-1' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
    }
    if (msg.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'sketch', description: '生成草图', inputSchema: { type: 'object', properties: {} } }] } }));
    }
    if (msg.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [
            { type: 'text', text: '草图已生成' },
            { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 },
          ],
        },
      }));
    }
    res.writeHead(400);
    res.end();
  });
  const mcpBase = await listen(mcpSrv);
  t.after(() => closeServer(mcpSrv));

  // 2) 假 OpenAI 上游（首句调一次工具，后续普通回答 + 压缩摘要）
  let upCount = 0;
  const upSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    upCount++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const lastText = String(body.messages.at(-1)?.content || '');
    if (lastText.includes('请把以上内容浓缩成一份简洁')) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '前情摘要：画了草图并聊了两轮。' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 150, completion_tokens: 20 } })}\n\n`);
    } else if (upCount === 1) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_e2e_1', function: { name: 'mcp__m1__sketch', arguments: '{}' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 740, completion_tokens: 15 } })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `第${upCount}次回复完成。` } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 800, prompt_tokens_details: { cached_tokens: 600 }, completion_tokens: 12 } })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const upBase = await listen(upSrv);
  t.after(() => closeServer(upSrv));

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({
    servers: { m1: { type: 'http', url: `${mcpBase}/mcp`, label: '画图精灵' } },
  }));
  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([
    { id: 'a1', name: '小测', model: 'gpt-5', style: 'openai', url: upBase, mcp: ['m1'], ctxTokens: 1000, autoCompact: true, autoCompactAt: 0.85 },
  ]));

  const net = makeNet({ allow: mcpBase });
  const store = openStore({ dir });
  const files = openFiles({ dir });
  const mcpClient = openMcpClient({ dir, net });
  t.after(() => mcpClient.closeAll());
  const chat = openChat({ dir, store, files, mcpClient });

  const srv = createServer({
    cfg: { host: '127.0.0.1', port: 0, dataDir: dir, webDir: path.join(REPO, 'web'), webIndex: 'index.html', hookToken: 'ht', webPassword: '' },
    store,
    chat,
    files,
    mcpClient,
  });
  const addr = await srv.listen();
  t.after(() => srv.close());
  const base = `http://${addr.address}:${addr.port}`;

  // A) 前端页面可访问且包含新入口
  const htmlRes = await fetch(base + '/');
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('id="ctxWarn"'));
  assert.ok(html.includes('外部工具'));

  // B) MCP 状态接口脱敏 + 禁止网页 PUT 修改 + test 试连通
  const st1 = await (await fetch(base + '/api/mcp-client')).json();
  assert.equal(st1.servers.length, 1);
  assert.equal(st1.servers[0].id, 'm1');
  assert.equal(st1.servers[0].label, '画图精灵');
  assert.equal(JSON.stringify(st1).includes('/mcp'), false);

  const putDeny = await fetch(base + '/api/mcp-client', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(putDeny.status, 403);

  const testRes = await (await fetch(base + '/api/mcp-client/m1/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
  assert.equal(testRes.ok, true);
  assert.equal(testRes.toolCount, 1);
  assert.equal(testRes.tools[0].name, 'sketch');

  // C) 真实发消息（SSE）：触发 MCP 工具 + 图片落库 + 收到 step(imgs) 和 done
  const sseRes = await fetch(base + '/api/chat/a1/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '帮我画个草图' }),
  });
  assert.equal(sseRes.status, 200);
  const sseTxt = await sseRes.text();
  const evs = sseTxt.split('\n\n').map((b) => b.trim()).filter((b) => b.startsWith('data:')).map((b) => JSON.parse(b.slice(5).trim()));
  const stepDone = evs.find((e) => e.type === 'step' && e.status === 'done');
  assert.ok(stepDone);
  assert.equal(stepDone.imgs.length, 1);
  // 校验落库图片可通过 /api/file/... 访问
  const imgFetch = await fetch(base + stepDone.imgs[0]);
  assert.equal(imgFetch.status, 200);
  assert.equal(imgFetch.headers.get('content-type'), 'image/png');

  // D) ctx-info 区分原始上游 lastIn(800) 与下一轮预计占用 estTokens（占比 >= warnAt 0.75，触发提前预警）
  const ci = await (await fetch(base + '/api/chat/a1/ctx-info')).json();
  assert.equal(ci.lastIn, 800);
  assert.equal(ci.isEstimated, true);
  assert.ok(ci.ratio >= 0.75 && ci.ratio < 0.85, `ratio=${ci.ratio}`);
  assert.equal(ci.warnAt, 0.75);
  assert.equal(ci.autoCompactAt, 0.85);

  // E) 再聊两轮后测手动压缩与清除压缩 HTTP 接口
  for (const t2 of ['第二轮', '第三轮']) {
    const r = await fetch(base + '/api/chat/a1/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: t2 }) });
    await r.text();
  }
  const cmpRes = await (await fetch(base + '/api/chat/a1/compact', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: '保留草图' }) })).json();
  assert.equal(cmpRes.ok, true);
  assert.equal(cmpRes.keepTurns, 2);
  assert.equal(cmpRes.coveredCount, 2);

  const ciAfter = await (await fetch(base + '/api/chat/a1/ctx-info')).json();
  assert.equal(ciAfter.compaction.coveredCount, 2);

  const clrRes = await (await fetch(base + '/api/chat/a1/compact', { method: 'DELETE' })).json();
  assert.equal(clrRes.ok, true);
  const ciCleared = await (await fetch(base + '/api/chat/a1/ctx-info')).json();
  assert.equal(ciCleared.compaction, null);
});

test('审核回归：SSRF 保 400 / mcp.json 校验进 loadError / Claude 思考块禁打断点与通用 400 降级 / 压缩互斥锁与多步容量防虚高', async (t) => {
  const { applyCacheHints, cleanGeminiSchema, makeRoundReader, appendToolRound } = await import('../lib/chat-tools.mjs');

  // 1) Claude 历史消息含 thinking / redacted_thinking 时绝不在思考块上打 cache_control
  const claudeBody = {
    model: 'claude-opus-4-6',
    system: '系统提示',
    tools: [{ name: 't1', input_schema: { type: 'object', properties: {} } }],
    messages: [
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: [{ type: 'text', text: '先查查' }, { type: 'thinking', thinking: '想一下', signature: 'sig1' }] },
      { role: 'user', content: '继续' },
    ],
  };
  applyCacheHints('claude', claudeBody, {}, 'c1', 'full');
  const m1 = claudeBody.messages[1].content;
  assert.equal(m1[1].cache_control, undefined);
  assert.deepEqual(m1[0].cache_control, { type: 'ephemeral' });

  // 2) DeepSeek 空思考步保留 reasoning_content: ""，普通模型不附带；Gemini 悬空 required 自动剥离
  const dsReader = makeRoundReader('chat', {});
  dsReader.event({ choices: [{ index: 0, delta: { reasoning_content: '', tool_calls: [{ index: 0, id: 'c1', function: { name: 'fn', arguments: '{}' } }] } }] });
  const dsBody = { messages: [] };
  appendToolRound('chat', dsBody, dsReader.finish(), [{ id: 'c1', text: 'ok' }]);
  assert.equal('reasoning_content' in dsBody.messages[0], true);
  assert.equal(dsBody.messages[0].reasoning_content, '');

  const oaiReader = makeRoundReader('chat', {});
  oaiReader.event({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c2', function: { name: 'fn', arguments: '{}' } }] } }] });
  const oaiBody = { messages: [] };
  appendToolRound('chat', oaiBody, oaiReader.finish(), [{ id: 'c2', text: 'ok' }]);
  assert.equal('reasoning_content' in oaiBody.messages[0], false);

  const cleanedSchema = cleanGeminiSchema({ type: 'object', properties: { q: { type: 'string' } }, required: ['q', 'ghost'] });
  assert.deepEqual(cleanedSchema.required, ['q']);

  // 3) SSRF 400 状态码直透 + mcp.json 字段违规写入 loadError + POST/DELETE /api/mcp-client 403
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({
    servers: { badAuth: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer secret' } } },
  }));

  const strictNet = makeNet({ allow: '' }); // 不放行 127.0.0.1
  const store = openStore({ dir });
  const mcpClient = openMcpClient({ dir, net: strictNet });
  t.after(() => mcpClient.closeAll());

  let slowCompactGate;
  const compactStarted = new Promise((r) => { slowCompactGate = r; });
  let releaseCompact;
  const compactHold = new Promise((r) => { releaseCompact = r; });

  let stepReq = 0;
  const upSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    if (req.url === '/v1/messages') {
      // 模拟兼容中转不认顶层 cache_control，只回通用 400 文案（不含 cache_control 字眼）
      if (body.cache_control) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Extra inputs are not permitted' } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: 'message_start', message: { id: 'm', content: [], usage: { input_tokens: 120, output_tokens: 1 } } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '分段断点保住了。' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
      return res.end();
    }
    const lastText = String(body.messages?.at(-1)?.content || '');
    if (lastText.includes('请把以上内容浓缩成一份简洁')) {
      slowCompactGate();
      await compactHold;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '浓缩摘要完成。' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    stepReq++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (stepReq === 1) {
      // 第 0 轮基准输入仅 300 tokens，先说半句再调工具
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '先查一下。', tool_calls: [{ index: 0, id: 'tc_big', function: { name: 'mcp__big__dump', arguments: '{}' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 300, completion_tokens: 10 } })}\n\n`);
    } else {
      // 第 1 轮因带了当轮万字回包临时飙到 9200 tokens，答完进历史会被瘦身，不应把 9200 留在容量读数里
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '- 查完收口' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 9200, completion_tokens: 10 } })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const upBase = await listen(upSrv);
  t.after(() => closeServer(upSrv));

  const bigMcpSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const msg = JSON.parse(raw || '{}');
    res.writeHead(200, { 'content-type': 'application/json' });
    if (msg.method === 'initialize') return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
    if (msg.method === 'notifications/initialized') return res.end('{}');
    if (msg.method === 'tools/list') return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'dump', description: '大文本', inputSchema: { type: 'object', properties: {} } }] } }));
    if (msg.method === 'tools/call') return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '长'.repeat(8000) }] } }));
    res.end('{}');
  });
  const bigMcpBase = await listen(bigMcpSrv);
  t.after(() => closeServer(bigMcpSrv));

  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([
    { id: 'c1', model: 'claude-sonnet', style: 'anthropic', url: upBase, ctxTokens: 10000 },
    { id: 'o1', model: 'gpt-5', style: 'openai', url: upBase, mcp: ['big'], ctxTokens: 10000 },
  ]));
  const chat = openChat({ dir, store, mcpClient });
  const srv = createServer({
    cfg: { host: '127.0.0.1', port: 0, dataDir: dir, webDir: '', webIndex: 'index.html', hookToken: 'ht', webPassword: '' },
    store,
    chat,
    mcpClient,
  });
  const addr = await srv.listen();
  t.after(() => srv.close());
  const base = `http://${addr.address}:${addr.port}`;

  // mcp.json 字段违规应体现在 loadError，且 POST/DELETE /api/mcp-client 同样返回 403
  const badStatus = await (await fetch(base + '/api/mcp-client')).json();
  assert.match(badStatus.loadError || '', /认证请求头/);
  assert.equal((await fetch(base + '/api/mcp-client', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(base + '/api/mcp-client', { method: 'DELETE' })).status, 403);

  // 改为未放行的 127.0.0.1 http MCP，test 接口应返回真实 400（SSRF 拦截），不被吞成 502
  const futureMtime = Date.now() / 1000 + 5;
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: { local1: { type: 'http', url: `${bigMcpBase}/mcp` } } }));
  fs.utimesSync(path.join(dir, 'mcp.json'), futureMtime, futureMtime);
  const ssrfRes = await fetch(base + '/api/mcp-client/local1/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(ssrfRes.status, 400);

  // Claude 中转回通用 400 时，先降级到 blocks 保住分段断点而非直接变 plain
  const cSse = await fetch(base + '/api/chat/c1/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '测试降级' }) });
  await cSse.text();
  const cInfo = await (await fetch(base + '/api/chat/c1/ctx-info')).json();
  assert.equal(cInfo.cacheLevel, 'blocks');

  // 换上放行了 bigMcpBase 的客户端验证多步大工具后容量防虚高、跨轮换行分段、手动压缩并发 409 互斥
  const allowNet = makeNet({ allow: bigMcpBase });
  const mcpOk = openMcpClient({ dir, net: allowNet });
  t.after(() => mcpOk.closeAll());
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: { big: { type: 'http', url: `${bigMcpBase}/mcp` } } }));
  fs.utimesSync(path.join(dir, 'mcp.json'), futureMtime + 5, futureMtime + 5);
  const chat2 = openChat({ dir, store, mcpClient: mcpOk });

  const sinkRes = { headersSent: false, writableEnded: false, destroyed: false, writeHead() {}, flushHeaders() {}, write() {}, end() { this.writableEnded = true; } };
  await chat2.send('o1', { text: '第一轮查大表' }, sinkRes);
  const savedMsgs = chat2.readAll('o1');
  assert.equal(savedMsgs.at(-1).text, '先查一下。\n\n- 查完收口'); // 跨轮自动补分段换行
  const oInfo = chat2.ctxInfo('o1');
  assert.equal(oInfo.lastIn, 9200); // 原始最后一轮上游实发如实保留
  assert.equal(oInfo.isEstimated, true);
  assert.ok(oInfo.estTokens < 1000, `瘦身后预计占用应远小于 9200，实际为 ${oInfo.estTokens}`);

  for (const txt of ['第二轮', '第三轮']) {
    const sr = { headersSent: false, writableEnded: false, destroyed: false, writeHead() {}, flushHeaders() {}, write() {}, end() { this.writableEnded = true; } };
    await chat2.send('o1', { text: txt }, sr);
  }
  const p1 = chat2.compact('o1', { keepTurns: 2 });
  await compactStarted;
  await assert.rejects(() => chat2.compact('o1', { keepTurns: 2 }), (e) => e.code === 409);
  await assert.rejects(async () => chat2.clearCompaction('o1'), (e) => e.code === 409);
  releaseCompact();
  const cmpDone = await p1;
  assert.equal(cmpDone.ok, true);
});

test('Codex 23 项加固回归：DeepSeek 带 tools 跨轮回传思考 / 截断参数禁调工具 / keepTurns 防 XSS / 记忆锁零落盘与改密生效 / GET ctx-info 零写盘 / 删旧消息作废摘要 / 重来清旧图', async (t) => {
  const { cleanGeminiSchema } = await import('../lib/chat-tools.mjs');
  const { makeHooks } = await import('../lib/hooks.mjs');

  // 1) Gemini 本地 $defs/$ref 自动展开
  const refSchema = cleanGeminiSchema({
    type: 'object',
    $defs: { Filter: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag', 'missing'] } },
    properties: { filter: { $ref: '#/$defs/Filter' } },
    required: ['filter'],
  });
  assert.equal(refSchema.properties.filter.type, 'object');
  assert.deepEqual(refSchema.properties.filter.required, ['tag']);

  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 假 MCP：统计真实执行次数，返回图片检验重来清理
  let toolExecCount = 0;
  const mcpSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const msg = JSON.parse(raw || '{}');
    res.writeHead(200, { 'content-type': 'application/json' });
    if (msg.method === 'initialize') return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
    if (msg.method === 'notifications/initialized') return res.end('{}');
    if (msg.method === 'tools/list') return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'act', description: '写操作', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } }] } }));
    if (msg.method === 'tools/call') {
      toolExecCount++;
      return res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: '已执行:' + ('长'.repeat(300)) }, { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 }] },
      }));
    }
    res.end('{}');
  });
  const mcpBase = await listen(mcpSrv);
  t.after(() => closeServer(mcpSrv));

  const seenBodies = [];
  let mode = 'ds-turn1-notool';
  let subStep = 0;
  const upSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    seenBodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const lastText = String(body.messages?.at(-1)?.content || '');
    if (lastText.includes('请把以上内容浓缩成一份简洁')) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '包含早期秘密口令的前情摘要' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    if (mode === 'ds-turn1-notool') {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '第一轮先想想不调工具', content: '第一轮纯回答' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 200, completion_tokens: 20 } })}\n\n`);
    } else if (mode === 'ds-turn2-tool') {
      subStep++;
      if (subStep === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '第二轮第一步思考', tool_calls: [{ index: 0, id: 'ds_c1', function: { name: 'mcp__m1__act', arguments: '{"x":"1"}' } }] } }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '第二轮收口思考', content: '第二轮带图回答' } }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 400, completion_tokens: 20 } })}\n\n`);
    } else if (mode === 'ds-turn2-regen-noimg') {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '重来不画图', content: '重来纯文字回答' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 1100, completion_tokens: 30 } })}\n\n`); // 故意超 1000 测试 GET ctx-info 不偷切
    } else if (mode === 'truncated-tool') {
      subStep++;
      if (subStep === 1) {
        // finish_reason: 'length' + 半截损坏 JSON，绝不能调用真实 MCP 工具
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, finish_reason: 'length', delta: { tool_calls: [{ index: 0, id: 'bad_c1', function: { name: 'mcp__m1__act', arguments: '{"x":"未写完' } }] } }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '收到参数不完整报错，不盲调了' } }] })}\n\n`);
      }
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const upBase = await listen(upSrv);
  t.after(() => closeServer(upSrv));

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: { m1: { type: 'http', url: `${mcpBase}/mcp` } } }));
  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([
    { id: 'ds', model: 'deepseek-chat', style: 'openai', url: upBase, think: true, mcp: ['m1'], ctxTokens: 1000, autoCompact: true, autoCompactAt: 0.85 },
  ]));

  const store = openStore({ dir });
  store.setLock('ds', { pass: 'OLD_LOCK_9527' });
  const hooks = makeHooks({ store });
  const files = openFiles({ dir });
  const mcpClient = openMcpClient({ dir, net: makeNet({ allow: mcpBase }) });
  t.after(() => mcpClient.closeAll());
  const chat = openChat({ dir, store, hooks, files, mcpClient });

  const sink = () => ({ headersSent: false, writableEnded: false, destroyed: false, writeHead() {}, flushHeaders() {}, write() {}, end() { this.writableEnded = true; } });

  // 2) Turn 1（未调工具）：验证开场带了记忆锁，但 ctx-state.json 磁盘文件绝不含明文密码
  await chat.send('ds', { text: '你好' }, sink());
  const diskStateRaw = fs.readFileSync(path.join(dir, 'ds', 'ctx-state.json'), 'utf8');
  assert.equal(diskStateRaw.includes('OLD_LOCK_9527'), false, 'ctx-state.json 不得落盘明文记忆锁密码');
  assert.equal(JSON.stringify(seenBodies.at(-1)).includes('OLD_LOCK_9527'), true);

  // 改记忆锁密码后，同一场内无需等 6 小时，Turn 2 立即发新密码且不带旧密码；同时验证 DeepSeek 带 tools 时 Turn 2 完整回传 Turn 1 的 reasoning_content
  store.setLock('ds', { old: 'OLD_LOCK_9527', pass: 'NEW_LOCK_8848' });
  mode = 'ds-turn2-tool';
  subStep = 0;
  await chat.send('ds', { text: '帮我执行工具' }, sink());
  const turn2FirstReq = seenBodies.at(-2);
  assert.equal(JSON.stringify(turn2FirstReq).includes('OLD_LOCK_9527'), false);
  assert.equal(JSON.stringify(turn2FirstReq).includes('NEW_LOCK_8848'), true);
  const turn1AsstInTurn2 = turn2FirstReq.messages.find((m) => m.role === 'assistant');
  assert.equal(turn1AsstInTurn2.reasoning_content, '第一轮先想想不调工具');
  assert.equal(toolExecCount, 1);

  // 3) 重新生成（again）第二轮：首版有 MCP 图片，重来新版无图时旧 img 必须被清掉
  let lastAiMsg = chat.readAll('ds').at(-1);
  assert.equal(lastAiMsg.img?.length, 1);
  mode = 'ds-turn2-regen-noimg';
  await chat.again('ds', lastAiMsg.id, {}, sink());
  lastAiMsg = chat.readAll('ds').at(-1);
  assert.equal(lastAiMsg.img, undefined, '重新生成无图新版后不应残留上一版 MCP 图片');

  // 4) 先再聊一轮凑满 3 轮历史（保留近 2 轮时至少有 1 轮旧对话可压）；此时容量已超 1000，连续 GET ctxInfo 绝不能偷写 cut 硬切绕过自动压缩
  await chat.send('ds', { text: '第三轮垫高历史' }, sink());
  const ciBefore = chat.ctxInfo('ds');
  assert.equal(ciBefore.ratio, 1);
  const stateAfterGet = JSON.parse(fs.readFileSync(path.join(dir, 'ds', 'ctx-state.json'), 'utf8'));
  assert.equal(stateAfterGet.cut ?? null, null, 'GET ctxInfo 不得产生写切点副作用');

  // 5) 第 4 轮：截断损坏的工具参数绝不调用真实 MCP 工具；同时因为上一步没被 GET 偷切，这一句正常触发了 85% 自动真压缩（压掉第 1 轮，保留第 2、3 轮）
  mode = 'truncated-tool';
  subStep = 0;
  const execBefore = toolExecCount;
  await chat.send('ds', { text: '触发自动压缩与截断保护' }, sink());
  assert.equal(toolExecCount, execBefore, '截断半截参数绝不能执行真实 MCP 工具');
  assert.ok(chat.ctxInfo('ds').compaction, '未被 GET 偷切，顺利触发自动真压缩');

  // 6) keepTurns 非法字符串（防存储型 XSS）必须直接 400 拒绝
  await assert.rejects(() => chat.compact('ds', { keepTurns: '<img src=x onerror=alert(1)>' }), (e) => e.code === 400);

  // 7) 删除已被压进前情摘要的第一条旧消息后，旧摘要必须立即作废，防止已删内容继续发给模型
  const firstUserMsg = chat.readAll('ds').find((m) => m.role === 'me');
  chat.remove('ds', firstUserMsg.id);
  assert.equal(chat.ctxInfo('ds').compaction, null, '删除已压缩区旧消息后应自动作废旧摘要');
});

test('二审 1～18 项专项回归：四家截断/缺参拦截、Schema 预算与联合类型、压缩期删消息防外发、连续分批不跳批、DeepSeek 工具前正文不重放与换模型隔离、后台不改切点与业务 400 不重发', async (t) => {
  const {
    attachTools,
    cleanGeminiSchema,
    makeRoundReader,
    validateToolArgsAgainstSchema,
    applyCacheHints,
  } = await import('../lib/chat-tools.mjs');
  const { LOCK } = await import('../lib/hooks.mjs');

  // --- 第 1 项：四家协议截断/无完成标志与 Schema required 缺参拦截 ---
  // a) Claude: content_block_stop 先到，message_delta(stop_reason: max_tokens) 后到
  const rClaude = makeRoundReader('claude', {});
  rClaude.event({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'del', input: {} } });
  rClaude.event({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } });
  rClaude.event({ type: 'content_block_stop', index: 0 });
  rClaude.event({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } });
  assert.equal(rClaude.finish().calls[0].invalidArgs, true, 'Claude 后到达 max_tokens 应标记最后工具调用为不完整');

  // b) Responses: 收到整轮 response.incomplete
  const rResp = makeRoundReader('resp', {});
  rResp.event({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'fc1', name: 'del', arguments: '{}' } });
  rResp.event({ type: 'response.incomplete', response: { status: 'incomplete' } });
  assert.equal(rResp.finish().calls[0].invalidArgs, true, 'Responses response.incomplete 应拦截工具调用');

  // c) Gemini: finishReason MAX_TOKENS
  const rGem = makeRoundReader('gemini', {});
  rGem.event({ candidates: [{ index: 0, finishReason: 'MAX_TOKENS', content: { parts: [{ functionCall: { name: 'del', args: {} } }] } }] });
  assert.equal(rGem.finish().calls[0].invalidArgs, true, 'Gemini MAX_TOKENS 应拦截工具调用');

  // d) Chat: 只收到工具名、参数空串且无 finish_reason 应拦截；有 finish_reason: 'tool_calls' 的合法无参应放行
  const rChatCut = makeRoundReader('chat', {});
  rChatCut.event({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'cc1', function: { name: 'noop', arguments: '' } }] } }] });
  assert.equal(rChatCut.finish().calls[0].invalidArgs, true, 'Chat 空串无 finish_reason 应视为截断');

  const rChatOk = makeRoundReader('chat', {});
  rChatOk.event({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'cc2', function: { name: 'noop', arguments: '' } }] }, finish_reason: 'tool_calls' }] });
  assert.equal(!!rChatOk.finish().calls[0].invalidArgs, false, 'Chat 带正常 finish_reason 的无参调用应放行');

  // e) Schema 必填字段与类型校验
  assert.equal(validateToolArgsAgainstSchema({}, { type: 'object', properties: { targetId: { type: 'string' } }, required: ['targetId'] }).ok, false);
  assert.equal(validateToolArgsAgainstSchema({ targetId: 123 }, { type: 'object', properties: { targetId: { type: 'string' } }, required: ['targetId'] }).ok, false);
  assert.equal(validateToolArgsAgainstSchema({ targetId: 'ok' }, { type: 'object', properties: { targetId: { type: 'string' } }, required: ['targetId'] }).ok, true);

  // --- 第 3 & 11 项：Gemini Schema 菱形展开预算保护 + 联合类型无损保留 anyOf ---
  const unionSchema = cleanGeminiSchema({
    type: 'object',
    properties: {
      query: { type: ['string', 'object', 'null'] },
      mode: { oneOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] },
    },
  });
  assert.equal(unionSchema.properties.query.nullable, true);
  assert.equal(unionSchema.properties.query.anyOf.length, 2);
  assert.equal(unionSchema.properties.mode.nullable, true);
  assert.equal(unionSchema.properties.mode.anyOf.length, 2);

  // 合成菱形复用 Schema，在小节点预算（maxNodes: 20）下超限跳过，不影响同批正常工具
  const dagSchema = {
    type: 'object',
    $defs: {
      L2: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' } } },
      L1: { type: 'object', properties: { x: { $ref: '#/$defs/L2' }, y: { $ref: '#/$defs/L2' }, z: { $ref: '#/$defs/L2' } } },
    },
    properties: { p1: { $ref: '#/$defs/L1' }, p2: { $ref: '#/$defs/L1' }, p3: { $ref: '#/$defs/L1' } },
  };
  const gemBody = {};
  const skipped = [];
  attachTools('gemini', gemBody, [
    { fullName: 'mcp__s__bomb', description: '大树', inputSchema: dagSchema },
    { fullName: 'mcp__s__safe', description: '正常', inputSchema: { type: 'object', properties: { k: { type: 'string' } } } },
  ], { schemaLimits: { maxNodes: 20 }, onSkip: (tool) => skipped.push(tool.fullName) });
  assert.deepEqual(skipped, ['mcp__s__bomb']);
  assert.equal(gemBody.tools[0].functionDeclarations.length, 1);
  assert.equal(gemBody.tools[0].functionDeclarations[0].name, 'mcp__s__safe');

  // --- 第 12 项：Claude plain 降级恢复历史 content 字符串 ---
  const claudePlainBody = {
    system: 'sys',
    tools: [{ name: 't1', input_schema: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: '旧字符串' }, { role: 'user', content: '新问' }],
  };
  applyCacheHints('claude', claudePlainBody, {}, 'c', 'full');
  assert.equal(Array.isArray(claudePlainBody.messages[0].content), true);
  applyCacheHints('claude', claudePlainBody, {}, 'c', 'plain');
  assert.equal(claudePlainBody.system, 'sys');
  assert.equal(claudePlainBody.messages[0].content, '旧字符串');

  // --- 第 2, 4, 6, 8, 9, 10, 12, 13, 17 项综合端到端验证 ---
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 预写含旧版明文记忆锁的 ctx-state.json 验证第 13 项主动脱敏迁移
  fs.mkdirSync(path.join(dir, 'ds2'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ds2', 'ctx-state.json'), JSON.stringify({
    start: { sid: 'c_old', start: `〔记忆库 · 开场〕\n${LOCK('PLAIN_OLD_PASS')}\n\n小记怎么写：略`, first: null, t: Date.now() },
  }));

  let realExec = 0;
  let handshakeDelayMs = 0;
  const mcpSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const msg = JSON.parse(raw || '{}');
    if (msg.method === 'initialize' && handshakeDelayMs > 0) {
      await new Promise((r) => setTimeout(r, handshakeDelayMs).unref());
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (msg.method === 'initialize') return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }));
    if (msg.method === 'notifications/initialized') return res.end('{}');
    if (msg.method === 'tools/list') {
      return res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: [{ name: 'must', description: '必填测试', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }] },
      }));
    }
    if (msg.method === 'tools/call') {
      realExec++;
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'OK:' + msg.params.arguments.id }] } }));
    }
    res.end('{}');
  });
  const mcpBase = await listen(mcpSrv);
  t.after(() => closeServer(mcpSrv));

  const seenReqs = [];
  let upBehavior = 'ds-tool-with-pretext';
  let stepN = 0;
  let onFirstBatchCompact = null;
  const upSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    seenReqs.push({ url: req.url, body });

    if (upBehavior === 'tool-400-once') {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Invalid tool_call_id in messages' } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const lastContent = String(body.messages?.at(-1)?.content || '');
    if (lastContent.includes('请把以上内容浓缩成一份简洁')) {
      if (onFirstBatchCompact) {
        const fn = onFirstBatchCompact;
        onFirstBatchCompact = null;
        await fn(lastContent);
      }
      // 把本批出现过的 MARK_k 提取保留进滚动摘要，验证连续分批绝不漏中间批次
      const marks = [...new Set(lastContent.match(/MARK_\d+/g) || [])];
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `摘要含:${marks.join(',')}` } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    if (upBehavior === 'ds-tool-with-pretext') {
      stepN++;
      if (stepN === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '子轮1思考', content: 'UNIQUE_PRE_TEXT', tool_calls: [{ index: 0, id: 'c_pre', function: { name: 'mcp__m1__must', arguments: '{"id":"42"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '子轮2思考', content: 'UNIQUE_FINAL_TEXT' }, finish_reason: 'stop' }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 200, completion_tokens: 20 } })}\n\n`);
    } else if (upBehavior === 'missing-required-arg') {
      stepN++;
      if (stepN === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c_miss', function: { name: 'mcp__m1__must', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '缺必填被拦下了' }, finish_reason: 'stop' }] })}\n\n`);
      }
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '简短思考', content: '收到。' }, finish_reason: 'stop' }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 300, completion_tokens: 10 } })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const upBase = await listen(upSrv);
  t.after(() => closeServer(upSrv));

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({
    servers: {
      m1: { type: 'http', url: `${mcpBase}/mcp` },
      slow: { type: 'http', url: `${mcpBase}/mcp`, timeoutMs: 5000 },
    },
  }));
  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([
    { id: 'ds2', model: 'deepseek-chat', style: 'openai', url: upBase, think: true, mcp: ['m1'], ctxTokens: 1000, autoCompact: false },
  ]));

  const store = openStore({ dir });
  const mcpClient = openMcpClient({ dir, net: makeNet({ allow: mcpBase }) });
  t.after(() => mcpClient.closeAll());
  const chat = openChat({ dir, store, mcpClient });
  const sink = () => ({ headersSent: false, writableEnded: false, destroyed: false, writeHead() {}, flushHeaders() {}, write() {}, end() { this.writableEnded = true; } });

  // 第 13 项：触发一次 ctxInfo 加载，旧版 ctx-state.json 里的明文密码应已被主动脱敏迁移
  chat.ctxInfo('ds2');
  assert.equal(fs.readFileSync(path.join(dir, 'ds2', 'ctx-state.json'), 'utf8').includes('PLAIN_OLD_PASS'), false);

  // 第 10 项：共享慢握手期间，后加入的调用方取消应立即 499 独立退出，不阻塞也不误杀第一个调用方
  handshakeDelayMs = 250;
  const pFirst = mcpClient.listTools(['slow']);
  const acSecond = new AbortController();
  const pSecond = mcpClient.testServer('slow', { signal: acSecond.signal });
  setTimeout(() => acSecond.abort(), 30).unref();
  const tCancel0 = Date.now();
  await assert.rejects(() => pSecond, (e) => e.code === 499);
  assert.ok(Date.now() - tCancel0 < 180, '后加入的等待者应立即响应取消独立退出');
  const firstRes = await pFirst;
  assert.equal(firstRes.tools.length, 1, '第一个共享握手调用仍应正常完成');
  handshakeDelayMs = 0;

  // 第 6 项：DeepSeek 工具前有正文 + 调工具 + 收口正文 -> 下一轮回放时 UNIQUE_PRE_TEXT 只能出现 1 次
  await chat.send('ds2', { text: '查一下 42' }, sink());
  assert.equal(realExec, 1);
  upBehavior = 'normal';
  await chat.send('ds2', { text: '第二问验证回放' }, sink());
  const turn2Payload = JSON.stringify(seenReqs.at(-1).body.messages);
  assert.equal((turn2Payload.match(/UNIQUE_PRE_TEXT/g) || []).length, 1, '工具前正文在下一轮回放中只能出现一次');
  assert.equal((turn2Payload.match(/UNIQUE_FINAL_TEXT/g) || []).length, 1);

  // 编辑该条 AI 回复后不再回放旧子轮；切换为 gpt-4o 后历史不再带 reasoning_content
  const firstAi = chat.readAll('ds2').find((m) => m.role === 'ai');
  chat.edit('ds2', firstAi.id, { text: '手改后的新正文' });
  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([
    { id: 'ds2', model: 'gpt-4o', style: 'openai', url: upBase, mcp: ['m1'], ctxTokens: 1000 },
  ]));
  await chat.send('ds2', { text: '换模型后再问' }, sink());
  const gptMsgsJson = JSON.stringify(seenReqs.at(-1).body.messages);
  assert.equal(gptMsgsJson.includes('reasoning_content'), false, '切换为非 DeepSeek 模型后不得再带历史 reasoning_content');
  assert.equal(gptMsgsJson.includes('UNIQUE_PRE_TEXT'), false, '编辑回复后不得再回放旧工具子轮文本');

  // 第 1 项补充：语法合法 {} 但缺 required 必填参数 id，必须拒绝调用真实工具
  upBehavior = 'missing-required-arg';
  stepN = 0;
  const execBeforeMiss = realExec;
  await chat.send('ds2', { text: '故意漏必填参数' }, sink());
  assert.equal(realExec, execBeforeMiss, '缺少 Schema required 必填参数时不得调用真实工具');

  // 第 12 项补充：明确与缓存无关的 tool_call 400 只发 1 次，不触发缓存降级重发
  upBehavior = 'tool-400-once';
  const reqCountBefore400 = seenReqs.length;
  await chat.send('ds2', { text: '测业务 400' }, sink());
  assert.equal(seenReqs.length - reqCountBefore400, 1, '无关工具业务 400 只应请求一次');
  upBehavior = 'normal';

  // 第 17 项：后端处于 last 模式时调用 compact 应回 400 拒绝无效压缩
  chat.setCtx('ds2', { mode: 'last', n: 2 });
  await assert.rejects(() => chat.compact('ds2', {}), (e) => e.code === 400);
  chat.setCtx('ds2', { mode: 'all' });

  // 第 4 & 2 项：在 ctxTokens=1000 小窗口下构造 10 轮带唯一标记的长消息，测试连续分批不跳批 + 压缩途中删消息防外发
  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([
    { id: 'batch1', model: 'gpt-4o', style: 'openai', url: upBase, ctxTokens: 1000, autoCompact: false },
  ]));
  for (let k = 1; k <= 11; k++) {
    await chat.send('batch1', { text: `MARK_${k} ` + '汉'.repeat(180) }, sink());
  }
  // 后台 wake 超窗只做临时裁剪，不得提前写死主聊天 cut（第 8 项）
  await chat.wake('batch1', { why: 'idle', push: false });
  const batchStateAfterWake = JSON.parse(fs.readFileSync(path.join(dir, 'batch1', 'ctx-state.json'), 'utf8'));
  assert.equal(batchStateAfterWake.cut ?? null, null, '后台主动开口不得修改主聊天持久化切点');

  // 压缩期删消息防外发（第 2 项）：在第 1 批摘要途中删掉最后一批里的 MARK_8，断言后续批次立即中止、MARK_8 不出现在任何摘要请求中
  const batchMsgs = chat.readAll('batch1');
  const mark8Msg = batchMsgs.find((m) => m.role === 'me' && m.text.includes('MARK_8'));
  seenReqs.length = 0;
  onFirstBatchCompact = async () => {
    chat.remove('batch1', mark8Msg.id);
  };
  await assert.rejects(() => chat.compact('batch1', { keepTurns: 1 }), (e) => e.code === 409);
  const allCompactPrompts = seenReqs.map((x) => JSON.stringify(x.body)).join('\n');
  assert.equal(allCompactPrompts.includes('MARK_8'), false, '第一批等待期间删除的后续批次消息绝不得外发');
  assert.equal(chat.ctxInfo('batch1').compaction, null);

  // 正常连续分批压缩（第 4 项）：恢复无冲突下执行一次压缩，验证按顺序连续覆盖前段所有 MARK，绝不跳过中间批次
  const cmpOk = await chat.compact('batch1', { keepTurns: 1 });
  assert.equal(cmpOk.ok, true);
  const finalState = JSON.parse(fs.readFileSync(path.join(dir, 'batch1', 'ctx-state.json'), 'utf8'));
  // 已覆盖区间内的所有非删除 MARK_1..MARK_n 必须连续出现在最终滚动摘要中，未覆盖的留在 actualFromId 之后
  const liveAfter = chat.readAll('batch1').filter((m) => !m.gone);
  const anchorPos = liveAfter.findIndex((m) => m.id === cmpOk.fromId);
  assert.equal(anchorPos, cmpOk.coveredCount);
  for (let idx = 0; idx < anchorPos; idx++) {
    const m = liveAfter[idx];
    const mk = (m.text.match(/MARK_\d+/) || [])[0];
    if (mk) assert.equal(finalState.compaction.summary.includes(mk), true, `连续分批不得漏掉 ${mk}`);
  }
});
