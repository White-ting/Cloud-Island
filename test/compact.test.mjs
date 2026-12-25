// 云岛 Cloud-Island · White-ting
// 模块 4 单元测试：API 真压缩（手动 + 自动触发、精准保留最近两轮原文、压缩时释放旧图、增量二次压缩、失败安全回退、重启后前缀稳定）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openStore } from '../lib/store.mjs';
import { openChat } from '../lib/chat.mjs';
import { openFiles } from '../lib/files.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yd-compact-'));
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

const TINY_PNG_BUF = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('手动真压缩：精准保留最近两轮原文、释放更早旧图、保留最近两轮图片、原始记录零丢失且支持二次增量压缩', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const seen = [];
  let compactN = 0;
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    seen.push(body);
    const lastText = String(body.messages.at(-1)?.content || '');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (lastText.includes('请把以上内容浓缩成一份简洁')) {
      compactN++;
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `摘要第${compactN}版：记住了前面的约定与进展。` } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 120, completion_tokens: 30 } })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '收到，继续。' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: 200, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens: 10 } })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([{ id: 'm1', model: 'gpt-5', style: 'openai', url: upUrl }]));
  const store = openStore({ dir });
  const files = openFiles({ dir });
  const chat = openChat({ dir, store, files });

  // 不足 2 轮时压缩应友好跳过
  await chat.send('m1', { text: '第1轮：聊聊猫' }, makeFakeRes());
  const tooShort = await chat.compact('m1');
  assert.equal(tooShort.ok, false);
  assert.equal(tooShort.skipped, true);

  // 存两张图：第 2 轮（将被压进摘要的旧图）和第 4 轮（保留在最近两轮原文里的新图）
  const oldImg = files.saveBuf(TINY_PNG_BUF, 'old.png');
  const newImg = files.saveBuf(TINY_PNG_BUF, 'new.png');

  await chat.send('m1', { text: '第2轮：看老图', img: [oldImg.url] }, makeFakeRes());
  await chat.send('m1', { text: '第3轮：定下方糖主题' }, makeFakeRes());
  await chat.send('m1', { text: '第4轮：看新图', img: [newImg.url] }, makeFakeRes());

  // 手动压缩（默认保留最近 2 轮：第 3 轮 + 第 4 轮）
  const comp1 = await chat.compact('m1', { note: '记住猫和老图' });
  assert.equal(comp1.ok, true);
  assert.equal(comp1.keepTurns, 2);
  assert.equal(comp1.coveredCount, 4); // 第 1、2 轮共 4 条消息
  assert.ok(comp1.summary.includes('摘要第1版'));

  // 确认原始聊天记录一字未删（共 8 条）
  assert.equal(chat.readAll('m1').length, 8);

  // 发第 5 轮：检查发给模型的消息结构
  await chat.send('m1', { text: '第5轮：接着聊' }, makeFakeRes());
  const sent5 = seen.at(-1).messages.filter((m) => m.role !== 'system');
  // 开头应是摘要前缀对 + 第3轮(user/ai) + 第4轮(user带图/ai) + 第5轮(user)
  assert.ok(String(sent5[0].content).includes('前情压缩摘要'));
  assert.ok(String(sent5[0].content).includes('摘要第1版'));
  assert.equal(sent5[1].role, 'assistant');
  assert.equal(sent5[2].content, '第3轮：定下方糖主题');
  // 第 1、2 轮和旧图不再发给模型，但第 4 轮的新图原样保留
  const sent5Json = JSON.stringify(sent5);
  assert.equal(sent5Json.includes('第1轮：聊聊猫'), false);
  assert.equal(sent5Json.includes('第2轮：看老图'), false);
  assert.ok(Array.isArray(sent5[4].content) && sent5[4].content.some((p) => p.type === 'image_url'));

  // 重启后端后，摘要前缀依然稳定生效，不丢不重算
  const store2 = openStore({ dir });
  const chat2 = openChat({ dir, store: store2, files });
  assert.equal(chat2.ctxInfo('m1').compaction.coveredCount, 4);
  await chat2.send('m1', { text: '第6轮：重启后继续' }, makeFakeRes());
  const sent6 = seen.at(-1).messages.filter((m) => m.role !== 'system');
  assert.ok(String(sent6[0].content).includes('摘要第1版'));
  assert.equal(sent6[2].content, '第3轮：定下方糖主题');

  // 二次压缩：应增量带上「摘要第1版」+ 第 3、4 轮，保留最近 2 轮（第 5、6 轮）
  const comp2 = await chat2.compact('m1');
  assert.equal(comp2.ok, true);
  assert.equal(comp2.coveredCount, 8);
  const compactPrompt2 = seen.at(-1).messages.at(-1).content;
  assert.ok(compactPrompt2.includes('摘要第1版'));
  assert.ok(compactPrompt2.includes('第3轮：定下方糖主题'));
  assert.equal(compactPrompt2.includes('第1轮：聊聊猫'), false); // 不会重复喂已压过的第 1 轮

  // 清除压缩后恢复正常
  chat2.clearCompaction('m1');
  assert.equal(chat2.ctxInfo('m1').compaction, null);
});

test('自动真压缩：达到 85% 自动先摘要压缩再回答，失败时安静回退普通裁剪绝不丢对话', async (t) => {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const seen = [];
  let failCompact = false;
  let reportedIn = 200;
  const up = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    seen.push(body);
    const lastText = String(body.messages.at(-1)?.content || '');
    if (lastText.includes('请把以上内容浓缩成一份简洁')) {
      if (failCompact) {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'temporary compact failure' } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '自动压缩摘要：前两轮已收拢。' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '正常回答。' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ usage: { prompt_tokens: reportedIn, completion_tokens: 10 } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const upUrl = await listen(up);
  t.after(() => closeServer(up));

  fs.writeFileSync(path.join(dir, 'ais.json'), JSON.stringify([
    { id: 'auto1', model: 'gpt-5', style: 'openai', ctxTokens: 1000, autoCompact: true, autoCompactAt: 0.85, compactKeepTurns: 2, url: upUrl },
    { id: 'auto2', model: 'gpt-5', style: 'openai', ctxTokens: 1000, autoCompact: true, autoCompactAt: 0.85, compactKeepTurns: 2, url: upUrl },
  ]));
  const store = openStore({ dir });
  const chat = openChat({ dir, store });

  // 1) auto1：前 4 轮逐渐把真实 token 推到 880（≥ 85%），第 5 轮应自动先做真压缩，并向前端推 compact 事件
  for (let i = 1; i <= 4; i++) {
    reportedIn = i === 4 ? 880 : 200 * i;
    await chat.send('auto1', { text: `第${i}轮内容` }, makeFakeRes());
  }
  const r5 = makeFakeRes();
  await chat.send('auto1', { text: '第5轮触发自动压缩' }, r5);
  const ev5 = r5.events();
  assert.ok(ev5.some((e) => e.type === 'compact' && e.keepTurns === 2 && e.coveredCount === 4));
  assert.equal(ev5.at(-1).type, 'done');
  assert.ok(String(seen.at(-1).messages.find((m) => m.role === 'user').content).includes('自动压缩摘要'));

  // 2) auto2：模拟自动压缩请求 500 失败 -> 必须安静回退，用户第 5 轮照常收到回复，不丢话
  failCompact = true;
  for (let i = 1; i <= 4; i++) {
    reportedIn = i === 4 ? 950 : 200 * i;
    await chat.send('auto2', { text: `B第${i}轮内容` }, makeFakeRes());
  }
  const rb5 = makeFakeRes();
  await chat.send('auto2', { text: 'B第5轮即使压缩失败也要正常回' }, rb5);
  assert.equal(rb5.events().at(-1).type, 'done');
  assert.equal(chat.readAll('auto2').at(-1).text, '正常回答。');
});
