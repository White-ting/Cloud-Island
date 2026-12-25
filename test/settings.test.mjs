// 直接跑网页里的设置逻辑，模拟延迟的请求和表单，不访问模型或外部服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { setImmediate } from 'node:timers/promises';

const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const start = html.indexOf('function settingsHere('), end = html.indexOf('const REPO =', start);
assert.ok(start >= 0 && end > start);
const settings = new vm.Script(html.slice(start, end));

function page() {
  const fields = new Map(), draws = [], cache = new Map();
  function $(key) {
    if (!fields.has(key)) fields.set(key, { value: '', isConnected: true });
    return fields.get(key);
  }
  const ctx = vm.createContext({
    $, draws, cache, subOn: true, subCur: '开屏字幕', LIVE: true, AI: 'A',
    AIS: [{ id: 'a' }, { id: 'b' }], aiCur: 0, esc: String, toast() {},
    sub: { querySelectorAll: () => [...fields.values()] },
    subOpen: title => draws.push(title),
    get: k => k === 'fe-aicur' ? ctx.AIS[ctx.aiCur].id : cache.get(k),
    set: (k, v) => cache.set(k, v),
  });
  settings.runInContext(ctx);
  return ctx;
}
const click = key => ({ target: { closest: selector => selector === key ? { isConnected: true } : null } });

test('开屏字幕：A 的草稿晚到不重画 B，切回 A 才能看到', async () => {
  const p = page();
  p.api = async () => ({ words: null });
  await p.lwPull('a');
  await p.lwPull('b');
  p.draws.length = 0;
  p.api = async () => ({ words: { dawn: ['only A'] } });
  const pending = p.lwClick(click('#lwWrite'));
  p.aiCur = 1;
  await pending;
  assert.deepEqual(p.draws, []);
  assert.doesNotMatch(p.lwBody(), /only A|TA 在写/);
  p.aiCur = 0;
  assert.match(p.lwBody(), /only A/);
});

test('开屏字幕：取失败可以重试，清空要先确认，保存晚到不打开已关闭的页', async () => {
  const p = page();
  p.api = async () => { throw Error('offline'); };
  await p.lwPull('a');
  assert.match(p.lwBody(), /lwRetry/);
  p.api = async () => ({ words: { dawn: ['Hello'] } });
  await p.lwClick(click('#lwRetry'));
  assert.match(p.lwBody(), /Hello/);
  p.draws.length = 0;
  let calls = 0;
  p.api = async (url, opt) => {
    calls++;
    assert.equal(url, '/api/lockwords?ai=a');
    assert.equal(opt.method, 'PUT');
    assert.equal(opt.body.reset, true);
    p.subOn = false;
    return { ok: true, words: null };
  };
  p.dlg = async () => null;
  await p.lwClick(click('#lwSave'));
  assert.equal(calls, 0);
  assert.match(p.cache.get('fe-lockwords'), /Hello/);
  p.dlg = async () => true;
  await p.lwClick(click('#lwSave'));
  assert.equal(calls, 1);
  assert.equal(p.cache.get('fe-lockwords'), null);
  assert.deepEqual(p.draws, []);
});

test('开屏字幕：保存失败保留输入，允许原样重试', async () => {
  const p = page();
  p.api = async () => ({ words: null });
  await p.lwPull('a');
  p.draws.length = 0;
  const dawn = p.$('[data-lw="dawn"]');
  dawn.value = 'Daybreak';
  p.api = async () => { throw Error('offline'); };
  await p.lwClick(click('#lwSave'));
  assert.equal(dawn.value, 'Daybreak');
  assert.equal(dawn.disabled, false);
  assert.deepEqual(p.draws, []);
  p.api = async (url, opt) => ({ words: opt.body.words });
  await p.lwClick(click('#lwSave'));
  assert.match(p.lwBody(), /Daybreak/);
  assert.deepEqual(p.draws, ['开屏字幕']);
});

test('语音：保存完成时已退出、换页、换人或重新编辑，都不覆盖当前界面', async () => {
  for (const change of [p => p.subOn = false, p => p.subCur = '外观', p => p.aiCur = 1,
    p => p.$('#vcVoice').value = 'editing']) {
    const p = page();
    p.subCur = '语音和通话';
    p.vcC.a = {};
    p.$('#vcVoice').value = 'new';
    p.api = async () => ({ own: { voice: 'new' } });
    assert.equal(p.vcClick(click('#vcSave')), true);
    change(p);
    await setImmediate();
    assert.equal(p.vcC.a.own.voice, 'new');
    assert.deepEqual(p.draws, []);
  }
});

test('Markdown 排版：图片说明、链接文字或行内代码带网址时不拆坏标签，普通裸网址仍转链接', () => {
  const mStart = html.indexOf('const sameOrigin ='), mEnd = html.indexOf('const MD_LI =', mStart);
  assert.ok(mStart >= 0 && mEnd > mStart);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const ctx = vm.createContext({ esc, URL, location: { href: 'https://example.test/app/', origin: 'https://example.test' } });
  new vm.Script(html.slice(mStart, mEnd)).runInContext(ctx);
  assert.equal(ctx.mdInline('![看 http://a.com](/x.png)'), '<img class="mdimg" src="/x.png" alt="看 http://a.com">');
  assert.equal(ctx.mdInline('[看 http://a.com](https://b.com)'), '<a class="lk" href="https://b.com">看 http://a.com</a>');
  assert.equal(ctx.mdInline('[`http://a.com`](https://b.com)'), '<a class="lk" href="https://b.com"><code>http://a.com</code></a>');
  assert.equal(ctx.mdInline('`curl https://a.com`'), '<code>curl https://a.com</code>');
  assert.equal(ctx.mdInline('打开 https://a.com/x。'), '打开 <a class="lk" href="https://a.com/x">https://a.com/x</a>。');
});
