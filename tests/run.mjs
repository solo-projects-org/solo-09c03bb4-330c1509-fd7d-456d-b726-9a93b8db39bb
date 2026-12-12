// tests/run.mjs —— 引擎一致性 / 语义 / 错误处理测试
// 运行：node tests/run.mjs
import assert from 'node:assert/strict';
import { BeadEngine, normalizeColor } from '../site/parser.js';

const enc = new TextEncoder();
let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.error('  ✗ ' + name);
    console.error(e);
    process.exitCode = 1;
  }
}

// 按指定切分把字节喂给引擎；opAt 字节处（喂完该字节后）执行一次 opFn
function feedWithSplits(bytes, splits, opAt = null, opFn = null, opts = {}) {
  const e = new BeadEngine({ width: opts.width ?? 24, height: opts.height ?? 24, autoSize: !!opts.autoSize });
  if (opts.listener) e.listener = opts.listener;
  let off = 0, i = 0;
  let opDone = opAt == null;
  while (off < bytes.length) {
    const s = splits[i++ % splits.length];
    let end = Math.min(bytes.length, off + s);
    if (!opDone && off < opAt && end > opAt) end = opAt;
    e.feedBytes(bytes.subarray(off, end));
    off = end;
    if (!opDone && off >= opAt) { opFn(e); opDone = true; }
    if (e.status === 'error') break;
  }
  if (!opDone) { opFn(e); opDone = true; }
  e.finish();
  return e;
}
const snap = (e) => JSON.stringify(e.snapshot());

// 含中文 id、注释、PI、DOCTYPE、CDATA、先引用后定义的样例
const DOC = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg>
<!-- 拼豆图纸：先引用后定义 -->
<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20">
  <defs>
    <g id="花">
      <rect x="1" y="0" width="3" height="1" fill="#ec7063"/>
      <rect x="0" y="1" width="5" height="3" fill="#ec7063"/>
      <rect x="2" y="2" width="1" height="1" fill="#f9e79f"/>
      <rect x="1" y="4" width="3" height="1" fill="#ec7063"/>
    </g>
    <g id="叶">
      <rect x="0" y="0" width="2" height="1" fill="#58d68d"/>
      <rect x="0" y="1" width="1" height="1" fill="#58d68d"/>
    </g>
  </defs>
  <use href="#花" x="2" y="3"/>
  <use href="#藤" x="0" y="10"/>
  <use href="#花" x="12" y="6"/>
  <use href="#叶" x="4" y="9"/>
  <![CDATA[   ]]>
  <use href="#藤" x="8" y="14"/>
  <defs>
    <g id="藤">
      <rect x="0" y="0" width="6" height="1" fill="#27ae60"/>
      <rect x="2" y="1" width="2" height="2" fill="#7dcea0"/>
    </g>
  </defs>
  <use href="#叶" x="9" y="14"/>
</svg>
`;
const DOC_BYTES = enc.encode(DOC);
const SPLITS = [[1], [2], [3], [4], [5], [7], [8], [13], [64], [256], [Number.MAX_SAFE_INTEGER]];

console.log('1. 任意切分（含逐字节）与整块读入结果一致');
{
  const base = snap(feedWithSplits(DOC_BYTES, [Number.MAX_SAFE_INTEGER], null, null, { width: 20, height: 20 }));
  assert.equal(feedWithSplits(DOC_BYTES, [1]).status, 'official');
  for (const sp of SPLITS) {
    const e = feedWithSplits(DOC_BYTES, sp, null, null, { width: 20, height: 20 });
    assert.equal(snap(e), base, `切分 ${sp} 与整块读入不一致`);
  }
  // 叠放顺序抽查：叶(9,14) 在 藤(8,14) 之后 → 叶盖住藤
  const e = feedWithSplits(DOC_BYTES, [Number.MAX_SAFE_INTEGER], null, null, { width: 20, height: 20 });
  assert.equal(e.topColorAt(9, 14), '#58d68d');
  assert.equal(e.topColorAt(8, 14), '#27ae60');
  assert.equal(e.topColorAt(10, 15), '#7dcea0'); // 藤的第二块未被盖
  passed++; console.log('  ✓ 11 种切分结果一致，叠放顺序正确');
}

console.log('2. 相同字节位置做同样操作，任意切分结果一致');
{
  // 第一个 use 闭合的字节位置
  const charPos = DOC.indexOf('<use href="#花"');
  const closePos = DOC.indexOf('/>', charPos) + 2;
  const P = enc.encode(DOC.slice(0, closePos)).length;
  const op = (e) => {
    // 找第一个已覆盖的格子，选中并换色
    let target = -1;
    for (let i = 0; i < e.cellDef.length; i++) if (e.cellDef[i] !== -1) { target = i; break; }
    assert.ok(target >= 0, '操作点应已有格子');
    const info = e.selectCell(target % e.W, Math.floor(target / e.W));
    assert.equal(info.empty, false);
    const res = e.confirmRecolor('#112233');
    assert.ok(res.ok);
  };
  const base = snap(feedWithSplits(DOC_BYTES, [Number.MAX_SAFE_INTEGER], P, op, { width: 20, height: 20 }));
  for (const sp of SPLITS) {
    const e = feedWithSplits(DOC_BYTES, sp, P, op, { width: 20, height: 20 });
    assert.equal(snap(e), base, `切分 ${sp} 下同位置操作结果不一致`);
  }
  passed++; console.log('  ✓ 同一字节位置选中+换色，11 种切分结果一致');
}

console.log('3. 先引用后定义 & 严格按原文顺序叠放');
{
  // 多个不同字节位置做操作，结果仍与切分无关
  const op = (e) => {
    let target = -1;
    for (let i = 0; i < e.cellDef.length; i++) if (e.cellDef[i] !== -1) { target = i; break; }
    if (target >= 0) {
      e.selectCell(target % e.W, Math.floor(target / e.W));
      e.confirmRecolor('#334455');
    }
  };
  for (let k = 0; k < 25; k++) {
    const P = 1 + Math.floor((DOC_BYTES.length - 1) * (k * 37 % 25) / 25);
    const base = snap(feedWithSplits(DOC_BYTES, [Number.MAX_SAFE_INTEGER], P, op, { width: 20, height: 20 }));
    for (const sp of [[1], [3], [7], [64]]) {
      const e = feedWithSplits(DOC_BYTES, sp, P, op, { width: 20, height: 20 });
      assert.equal(snap(e), base, `字节位置 ${P} 切分 ${sp} 不一致`);
    }
  }
  passed++; console.log('  ✓ 25 个字节位置 × 5 种切分，操作结果全部一致');
}
{
  // #a 先引用后定义；#b 定义在后但 use 顺序在后 → #b 盖 #a
  const doc = `<svg><use href="#a" x="0" y="0"/><use href="#b" x="0" y="0"/>` +
    `<defs><g id="b"><rect x="0" y="0" width="1" height="1" fill="#0000ff"/></g>` +
    `<g id="a"><rect x="0" y="0" width="1" height="1" fill="#ff0000"/></g></defs></svg>`;
  const e = feedWithSplits(enc.encode(doc), [3]);
  assert.equal(e.status, 'official');
  assert.equal(e.topColorAt(0, 0), '#0000ff');
  assert.equal(e.counts.get('#0000ff'), 1);
  assert.equal(e.counts.get('#ff0000'), undefined);
  // 交错定义：use#x(待定) → defs#y → use#y → defs#x；最终上层是后写的 #y
  const doc2 = `<svg><use href="#x" x="0" y="0"/>` +
    `<defs><g id="y"><rect x="0" y="0" width="1" height="1" fill="#111111"/></g></defs>` +
    `<use href="#y" x="0" y="0"/>` +
    `<defs><g id="x"><rect x="0" y="0" width="1" height="1" fill="#222222"/></g></defs></svg>`;
  const e2 = feedWithSplits(enc.encode(doc2), [1]);
  assert.equal(e2.status, 'official');
  assert.equal(e2.topColorAt(0, 0), '#111111');
  passed++; console.log('  ✓ 前向引用按 use 原文顺序叠放');
}

console.log('4. 换色作用于所有实例，包括后续引用');
{
  const part1 = `<svg><defs><g id="a"><rect x="0" y="0" width="2" height="1" fill="#ff0000"/></g></defs><use href="#a" x="0" y="0"/>`;
  const part2 = `<use href="#a" x="5" y="5"/></svg>`;
  const bytes = enc.encode(part1 + part2);
  const P = enc.encode(part1).length;
  const e = feedWithSplits(bytes, [7], P, (eng) => {
    const info = eng.selectCell(0, 0);
    assert.equal(info.color, '#ff0000');
    const res = eng.confirmRecolor('#00ff00');
    assert.ok(res.ok);
  });
  assert.equal(e.status, 'official');
  assert.equal(e.counts.get('#00ff00'), 4); // 两个实例 × 2 格
  assert.equal(e.counts.get('#ff0000'), undefined);
  assert.equal(e.topColorAt(5, 5), '#00ff00'); // 后续引用也是新色
  passed++; console.log('  ✓ 后续引用同样换新色');
}

console.log('5. 选中格被盖住：提醒且不改到新矩形');
{
  const part1 = `<svg><defs><g id="a"><rect x="0" y="0" width="2" height="1" fill="#ff0000"/></g></defs><use href="#a" x="0" y="0"/>`;
  const part2 = `<defs><g id="b"><rect x="0" y="0" width="1" height="1" fill="#0000ff"/></g></defs><use href="#b" x="0" y="0"/></svg>`;
  const bytes = enc.encode(part1 + part2);
  const P = enc.encode(part1).length;
  let coveredSeen = false;
  const e = new BeadEngine({ width: 24, height: 24 });
  e.listener = (t) => { if (t === 'covered' && e.covered) coveredSeen = true; };
  e.feedBytes(bytes.subarray(0, P));
  const info = e.selectCell(0, 0);
  assert.equal(info.gId, 'a');
  e.feedBytes(bytes.subarray(P));
  e.finish();
  assert.equal(e.status, 'official');
  assert.ok(coveredSeen, '应触发 covered 提醒');
  assert.ok(e.covered, '选中格应处于被盖状态');
  const res = e.confirmRecolor('#111111');
  assert.ok(res.ok && res.covered, '确认时应告知该格已被覆盖');
  assert.equal(e.topColorAt(0, 0), '#0000ff'); // 新矩形不变色
  assert.equal(e.topColorAt(1, 0), '#111111'); // 原 rect 露出部分已换色
  assert.equal(e.counts.get('#111111'), 1);
  assert.equal(e.counts.get('#0000ff'), 1);
  passed++; console.log('  ✓ 覆盖提醒 + 只改原矩形');
}

console.log('6. 错误处理：报错并保留草图');
{
  // 6.1 非法 UTF-8：合法前缀已画，报错后草图保留
  const good = `<svg><defs><g id="a"><rect x="0" y="0" width="2" height="2" fill="#ff0000"/></g></defs><use href="#a" x="1" y="1"/>`;
  const bad = new Uint8Array([...enc.encode(good), 0xff, 0xfe]);
  const e = feedWithSplits(bad, [Number.MAX_SAFE_INTEGER]);
  assert.equal(e.status, 'error');
  assert.match(e.error, /UTF-8/);
  assert.equal(e.counts.get('#ff0000'), 4); // 草图保留
  // 非法字节位置与切分无关
  const e1 = feedWithSplits(bad, [1]);
  assert.equal(snap(e1), snap(e), '非法字节的报错结果应与切分无关');
  // 6.2 结尾多字节字符截断
  const e2 = feedWithSplits(enc.encode('<svg><!-- 花'), [Number.MAX_SAFE_INTEGER]);
  assert.equal(e2.status, 'error');
  assert.match(e2.error, /UTF-8|断尾/);
  // 6.3 标签写到一半
  const e3 = feedWithSplits(enc.encode('<svg><defs><g id="a"><rect x="1" y="2" width="3" hei'), [5]);
  assert.equal(e3.status, 'error');
  assert.match(e3.error, /断尾/);
  // 6.4 元素未闭合
  const e4 = feedWithSplits(enc.encode('<svg><defs><g id="a">'), [Number.MAX_SAFE_INTEGER]);
  assert.equal(e4.status, 'error');
  assert.match(e4.error, /断尾|未闭合/);
  // 6.5 标签不配对
  const e5 = feedWithSplits(enc.encode('<svg><defs></svg>'), [2]);
  assert.equal(e5.status, 'error');
  assert.match(e5.error, /不配对/);
  // 6.6 读完仍缺定义
  const e6 = feedWithSplits(enc.encode('<svg><use href="#ghost"/></svg>'), [Number.MAX_SAFE_INTEGER]);
  assert.equal(e6.status, 'error');
  assert.match(e6.error, /缺花样定义|缺定义/);
  // 6.7 未知元素
  const e7 = feedWithSplits(enc.encode('<svg><circle r="1"/></svg>'), [Number.MAX_SAFE_INTEGER]);
  assert.equal(e7.status, 'error');
  assert.match(e7.error, /未知元素/);
  // 6.8 重复定义
  const e8 = feedWithSplits(enc.encode('<svg><defs><g id="a"/><g id="a"/></defs></svg>'), [Number.MAX_SAFE_INTEGER]);
  assert.equal(e8.status, 'error');
  assert.match(e8.error, /重复定义/);
  // 6.9 非空白文本
  const e9 = feedWithSplits(enc.encode('<svg>hello</svg>'), [Number.MAX_SAFE_INTEGER]);
  assert.equal(e9.status, 'error');
  assert.match(e9.error, /空白/);
  // 6.10 非法数字
  const e10 = feedWithSplits(enc.encode('<svg><defs><g id="a"><rect x="0" y="0" width="abc" height="1"/></g></defs></svg>'), [Number.MAX_SAFE_INTEGER]);
  assert.equal(e10.status, 'error');
  assert.match(e10.error, /数字/);
  // 6.11 外部 href
  const e11 = feedWithSplits(enc.encode('<svg><use href="ext.svg#a"/></svg>'), [Number.MAX_SAFE_INTEGER]);
  assert.equal(e11.status, 'error');
  assert.match(e11.error, /#id/);
  // 6.12 出错后 finish 不改变状态，也不再是正式用量
  assert.equal(e.finish(), 'error');
  passed++; console.log('  ✓ 12 类错误均报错且保留草图');
}

console.log('7. 颜色规范化与默认值');
{
  assert.equal(normalizeColor('#ABC'), '#aabbcc');
  assert.equal(normalizeColor('#ABCDEF'), '#abcdef');
  assert.equal(normalizeColor('rgb(255, 0, 0)'), '#ff0000');
  assert.equal(normalizeColor('none'), null);
  assert.equal(normalizeColor('Red'), 'red');
  const doc = `<svg><defs>` +
    `<g id="a"><rect x="0" y="0" width="1" height="1"/></g>` +
    `<g id="b"><rect x="0" y="0" width="1" height="1" fill="#FFF"/></g>` +
    `<g id="c"><rect x="0" y="0" width="1" height="1" fill="rgb(1, 2, 3)"/></g>` +
    `<g id="d"><rect x="0" y="0" width="1" height="1" fill="none"/></g>` +
    `<g id="e"><rect x="0" y="0" width="1" height="1" fill="Red"/></g>` +
    `</defs><use href="#a" x="0" y="0"/><use href="#b" x="1" y="0"/><use href="#c" x="2" y="0"/>` +
    `<use href="#d" x="3" y="0"/><use href="#e" x="4" y="0"/></svg>`;
  const e = feedWithSplits(enc.encode(doc), [Number.MAX_SAFE_INTEGER]);
  assert.equal(e.status, 'official');
  assert.equal(e.counts.get('#000000'), 1); // 默认黑
  assert.equal(e.counts.get('#ffffff'), 1);
  assert.equal(e.counts.get('#010203'), 1);
  assert.equal(e.counts.get('red'), 1);
  assert.equal(e.topColorAt(3, 0), null); // fill=none 不覆盖
  passed++; console.log('  ✓ 默认黑 / #abc / rgb() / none / 颜色名');
}

console.log('8. 结构杂项：成对闭合 / xlink / 实体 / svg 尺寸');
{
  const doc = `<?xml version="1.0"?><svg>` +
    `<defs><g id="a&amp;b"><rect x="0" y="0" width="1" height="1" fill="#123456"></rect></g><g id="empty"/></defs>` +
    `<use href="#a&amp;b" x="0" y="0"></use>` +
    `<use xlink:href="#a&amp;b" x="1" y="0" xmlns:xlink="http://www.w3.org/1999/xlink"/>` +
    `<use href="#empty" x="5" y="5"/>` +
    `</svg>`;
  const e = feedWithSplits(enc.encode(doc), [1]);
  assert.equal(e.status, 'official');
  assert.equal(e.counts.get('#123456'), 2);
  // svg 尺寸自动采用
  const sized = feedWithSplits(enc.encode('<svg width="5" height="7"></svg>'), [Number.MAX_SAFE_INTEGER], null, null, { autoSize: true });
  assert.equal(sized.W, 5);
  assert.equal(sized.H, 7);
  assert.equal(sized.status, 'official');
  passed++; console.log('  ✓ 成对闭合 / xlink:href / 实体 / 空花样 / svg 尺寸');
}

console.log('9. 内存不随 use 数量增长（网格数组尺寸恒定、无积压）');
{
  let doc = '<svg><defs><g id="a"><rect x="0" y="0" width="1" height="1" fill="#ff0000"/></g></defs>';
  for (let i = 0; i < 500; i++) doc += `<use href="#a" x="${i % 25}" y="${Math.floor(i / 25)}"/>`;
  doc += '</svg>';
  const e = feedWithSplits(enc.encode(doc), [64], null, null, { width: 30, height: 30 });
  assert.equal(e.status, 'official');
  assert.equal(e.pending.length, 0);
  assert.equal(e.cellDef.length, 30 * 30);
  assert.equal(e.cellRect.length, 30 * 30);
  assert.equal(e.counts.get('#ff0000'), 500);
  passed++; console.log('  ✓ 500 个 use 后无积压，计数正确');
}

console.log('10. 读完无误才标正式用量；之后的输入被忽略');
{
  const doc = '<svg><defs><g id="a"><rect x="0" y="0" width="1" height="1" fill="#ff0000"/></g></defs><use href="#a"/></svg>';
  const e = feedWithSplits(enc.encode(doc), [Number.MAX_SAFE_INTEGER]);
  assert.equal(e.status, 'official');
  const before = snap(e);
  e.feedBytes(enc.encode('<use href="#a" x="3" y="3"/>'));
  assert.equal(snap(e), before, 'official 后应忽略后续输入');
  passed++; console.log('  ✓ 正式用量冻结');
}

console.log(`\n共 ${passed} 项测试${process.exitCode ? '，存在失败' : '，全部通过'}`);
