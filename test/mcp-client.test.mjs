// 云岛 Cloud-Island · White-ting
// lib/mcp-client.mjs 单元测试：覆盖配置安全校验、Streamable HTTP、旧版 SSE、本机 stdio、工具稳定排序、脱敏与截断。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  cleanServer,
  parseServersDoc,
  pubServer,
  makeToolFullName,
  normalizeToolResult,
  openMcpClient,
} from '../lib/mcp-client.mjs';
import { makeNet } from '../lib/net.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yd-mcp-test-'));
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      resolve(`http://127.0.0.1:${a.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('配置安全校验：拒绝明文凭据、后端自有口令、危险环境变量，支持多格式与脱敏', () => {
  assert.throws(() => cleanServer('a', { type: 'http', url: 'https://a.example/mcp', headers: { Authorization: 'Bearer raw' } }), /tokenEnv|headerEnv/);
  assert.throws(() => cleanServer('a', { type: 'http', url: 'https://user:pass@a.example/mcp' }), /账号密码/);
  assert.throws(() => cleanServer('a', { type: 'http', url: 'https://a.example/mcp', tokenEnv: 'HOOK_TOKEN' }), /后端自己的口令/);
  assert.throws(() => cleanServer('a', { type: 'http', url: 'https://a.example/mcp', headerEnv: { 'X-Key': 'WEB_PASSWORD' } }), /后端自己的口令/);
  assert.throws(() => cleanServer('a', { type: 'stdio', command: 'node', env: { NODE_OPTIONS: '--inspect' } }), /不允许设置/);
  assert.throws(() => cleanServer('a', { type: 'stdio', command: 'node', env: { MY_API_KEY: 'secret' } }), /envFrom/);
  assert.throws(() => cleanServer('a', { type: 'stdio', command: 'node', envFrom: { X: 'GATEWAY_KEY' } }), /后端自己的口令/);

  const parsed = parseServersDoc({
    $comment: '示例',
    mcpServers: {
      mem: { type: 'streamable-http', url: 'https://mem.example/secret-path?x=1', tokenEnv: 'MEM_TOK', label: '记忆库' },
      elf: { command: 'node', args: ['/secret/elf.mjs'], cwd: '/secret', envFrom: { ELF_KEY: 'ELF_TOK' } },
    },
  });
  assert.equal(parsed.size, 2);
  assert.equal(parsed.get('mem').type, 'http');
  assert.equal(parsed.get('elf').type, 'stdio');

  const pubMem = pubServer(parsed.get('mem'), (k) => (k === 'MEM_TOK' ? 'tok-123456' : ''));
  assert.equal(pubMem.host, 'mem.example');
  assert.equal(pubMem.hasAuth, true);
  assert.deepEqual(pubMem.missingEnv, []);
  assert.equal(JSON.stringify(pubMem).includes('secret-path'), false);
  assert.equal(JSON.stringify(pubMem).includes('tok-123456'), false);

  const pubElf = pubServer(parsed.get('elf'), () => '');
  assert.equal(pubElf.localOnly, true);
  assert.deepEqual(pubElf.missingEnv, ['ELF_TOK']);
  assert.equal(JSON.stringify(pubElf).includes('/secret'), false);
});

test('工具名规范化与结果截断/脱敏：确定性、防碰撞、不超 64 字、抹掉密钥', () => {
  const used1 = new Set();
  const longTool = 'very_long_tool_name_with_special.chars/and:colons_' + 'x'.repeat(60);
  const n1 = makeToolFullName('srv', longTool, used1);
  assert.ok(n1.length <= 64);
  assert.match(n1, /^[A-Za-z0-9_-]+$/);

  // 同一个输入跨实例完全确定
  const n1Again = makeToolFullName('srv', longTool, new Set());
  assert.equal(n1, n1Again);

  // 不同原名清洗后相同时也能唯一不碰撞
  const used2 = new Set();
  const a = makeToolFullName('s', 'a.b', used2);
  const b = makeToolFullName('s', 'a/b', used2);
  assert.notEqual(a, b);

  // 脱敏 + 截断 + 图片/资源归一化
  const res = normalizeToolResult({
    isError: true,
    content: [
      { type: 'text', text: '出错了，密钥是 SUPER_SECRET_999，' + '甲'.repeat(500) },
      { type: 'image', mimeType: 'image/png', data: 'AAAA'.repeat(100) },
      { type: 'resource', resource: { uri: 'mem://1', text: '资源正文' } },
    ],
  }, { maxChars: 200, secrets: ['SUPER_SECRET_999'] });
  assert.equal(res.isError, true);
  assert.equal(res.truncated, true);
  assert.equal(res.text.includes('SUPER_SECRET_999'), false);
  assert.ok(res.text.includes('***'));
  assert.ok(res.text.includes('结果已截断'));
});

test('Streamable HTTP：JSON/SSE 双格式响应、分页、Session 过期 404 自动重握手、脱敏与白名单拦截', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let initCount = 0;
  let activeSid = 'sid-1';
  let forceExpireOnce = true;

  const srv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    assert.equal(req.headers.authorization, 'Bearer HTTP_SECRET_TOKEN');
    assert.equal(req.headers['x-extra'], 'EXTRA_SECRET_VAL');

    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      initCount++;
      activeSid = `sid-${initCount}`;
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': activeSid });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202, { 'mcp-session-id': activeSid });
      return res.end();
    }
    if (msg.method === 'tools/list') {
      assert.equal(req.headers['mcp-session-id'], activeSid);
      if (!msg.params?.cursor) {
        // 第一页用 SSE 流返回，故意乱序
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': activeSid });
        res.write('event: message\n');
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'zeta', description: 'Z 工具' }], nextCursor: 'p2' } })}\n\n`);
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': activeSid });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'alpha', description: 'A 工具' }] } }));
    }
    if (msg.method === 'tools/call') {
      if (forceExpireOnce) {
        forceExpireOnce = false;
        res.writeHead(404);
        return res.end('session expired');
      }
      assert.equal(req.headers['mcp-session-id'], activeSid);
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': activeSid });
      return res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: `ok:${msg.params.name}:${msg.params.arguments.q}:HTTP_SECRET_TOKEN` }] },
      }));
    }
    res.writeHead(400);
    res.end();
  });

  const baseUrl = await listen(srv);
  t.after(() => closeServer(srv));

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({
    servers: {
      remote: {
        type: 'http',
        url: `${baseUrl}/mcp`,
        tokenEnv: 'MY_HTTP_TOK',
        headerEnv: { 'X-Extra': 'MY_EXTRA_TOK' },
      },
      blocked: {
        type: 'http',
        url: 'http://127.0.0.1:19999/mcp',
      },
    },
  }));

  const net = makeNet({ allow: baseUrl });
  const client = openMcpClient({
    dir,
    net,
    keyOf: (k) => ({ MY_HTTP_TOK: 'HTTP_SECRET_TOKEN', MY_EXTRA_TOK: 'EXTRA_SECRET_VAL' }[k] || ''),
  });
  t.after(() => client.closeAll());

  // 工具排序应为 alpha 在 zeta 之前
  const listed = await client.listTools(['remote', 'blocked']);
  assert.equal(listed.tools.length, 2);
  assert.deepEqual(listed.tools.map((x) => x.rawName), ['alpha', 'zeta']);
  assert.equal(listed.errors.length, 1);
  assert.equal(listed.errors[0].serverId, 'blocked');
  assert.match(listed.errors[0].message, /ALLOW_URLS/);

  // 调工具触发 404 Session 过期后自动重握手并成功，返回正文自动脱敏
  const callRes = await client.callTool('remote', 'alpha', { q: 'hi' });
  assert.equal(initCount, 2);
  assert.equal(callRes.isError, false);
  assert.equal(callRes.text, 'ok:alpha:hi:***');

  // 连通性测试接口
  const tested = await client.testServer('remote');
  assert.equal(tested.ok, true);
  assert.equal(tested.toolCount, 2);
});

test('旧版 HTTP+SSE 传输：endpoint 握手与收发正常，且拦住远程下发的内网 SSRF endpoint', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const clients = new Set();
  const sseServer = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      clients.add(res);
      req.on('close', () => clients.delete(res));
      res.write('event: endpoint\ndata: /messages?sid=42\n\n');
      return;
    }
    if (req.method === 'GET' && req.url === '/evil-sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: endpoint\ndata: http://169.254.169.254/latest/meta-data/\n\n');
      return;
    }
    if (req.method === 'POST' && req.url?.startsWith('/messages')) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const msg = JSON.parse(raw);
      res.writeHead(202);
      res.end();
      if (msg.id == null) return;
      let result = {};
      if (msg.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} } };
      else if (msg.method === 'tools/list') result = { tools: [{ name: 'ping', description: '测试' }] };
      else if (msg.method === 'tools/call') result = { content: [{ type: 'text', text: `pong:${msg.params.arguments.n}` }] };
      const frame = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`;
      for (const c of clients) c.write(frame);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const baseUrl = await listen(sseServer);
  t.after(async () => {
    for (const c of clients) c.end();
    await closeServer(sseServer);
  });

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({
    servers: {
      good: { type: 'sse', url: `${baseUrl}/sse` },
      evil: { type: 'sse', url: `${baseUrl}/evil-sse` },
    },
  }));

  const net = makeNet({ allow: baseUrl });
  const client = openMcpClient({ dir, net });
  t.after(() => client.closeAll());

  const { tools } = await client.listTools(['good']);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].rawName, 'ping');

  const call = await client.callTool('good', 'ping', { n: 7 });
  assert.equal(call.text, 'pong:7');

  // evil 下发了跨源的 169.254.169.254，必须被同源保护或 net.check 直接拦住不发凭据
  await assert.rejects(() => client.testServer('evil'), /(不同源|ALLOW_URLS)/);
});

test('本机 stdio 传输：环境隔离、杂音容忍、稳定排序、超时/取消与优雅关闭', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeScript = path.join(dir, 'fake-mcp.mjs');
  fs.writeFileSync(fakeScript, `
import readline from 'node:readline';
// 故意吐一行非 JSON 杂音，检验客户端容忍度
process.stdout.write('booting fake mcp...\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id == null) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} } });
  if (msg.method === 'tools/list') {
    return reply({ tools: [
      { name: 'b_tool', description: 'B' },
      { name: 'a_tool', description: 'A' },
    ] });
  }
  if (msg.method === 'tools/call') {
    if (msg.params.name === 'a_tool' && msg.params.arguments?.slow) {
      setTimeout(() => reply({ content: [{ type: 'text', text: 'late' }] }), 5000);
      return;
    }
    return reply({
      content: [{
        type: 'text',
        text: JSON.stringify({
          gotSecret: process.env.MY_LOCAL_SECRET || '',
          leakedBackend: process.env.HOOK_TOKEN || '',
          mode: process.env.MODE || '',
        }),
      }],
    });
  }
});
`);

  // 模拟后端 process.env 里有敏感变量
  const prevHook = process.env.HOOK_TOKEN;
  process.env.HOOK_TOKEN = 'BACKEND_SUPER_SECRET_DO_NOT_LEAK';
  t.after(() => {
    if (prevHook === undefined) delete process.env.HOOK_TOKEN;
    else process.env.HOOK_TOKEN = prevHook;
  });

  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({
    servers: {
      s_local: {
        type: 'stdio',
        command: process.execPath,
        args: [fakeScript],
        env: { MODE: 'safe' },
        envFrom: { MY_LOCAL_SECRET: 'LOCAL_ELF_KEY' },
        timeoutMs: 2000,
      },
    },
  }));

  const client = openMcpClient({
    dir,
    keyOf: (k) => (k === 'LOCAL_ELF_KEY' ? 'ELF_SECRET_VALUE' : ''),
  });
  t.after(() => client.closeAll());

  const { tools, byFullName } = await client.listTools(['s_local']);
  assert.deepEqual(tools.map((x) => x.rawName), ['a_tool', 'b_tool']);
  assert.ok(byFullName.has('mcp__s_local__a_tool'));

  // 验证：1) 后端 HOOK_TOKEN 未泄露进子进程；2) envFrom 的密钥虽传给子进程，但在返回正文里自动脱敏成 ***
  const out = await client.callTool('s_local', 'a_tool', {});
  assert.equal(out.text.includes('BACKEND_SUPER_SECRET_DO_NOT_LEAK'), false);
  assert.equal(out.text.includes('ELF_SECRET_VALUE'), false);
  const parsedOut = JSON.parse(out.text);
  assert.equal(parsedOut.leakedBackend, '');
  assert.equal(parsedOut.gotSecret, '***');
  assert.equal(parsedOut.mode, 'safe');

  // 外部 AbortSignal 中途取消
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 80);
  await assert.rejects(() => client.callTool('s_local', 'a_tool', { slow: true }, { signal: ac.signal }), /已取消/);

  // 取消后同一子进程仍能继续正常工作
  const afterAbort = await client.callTool('s_local', 'b_tool', {});
  assert.equal(afterAbort.isError, false);

  await client.closeAll();
});
