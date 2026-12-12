// parser.js —— 流式拼豆 SVG 引擎（浏览器 / Node 通用，ESM）
//
// 设计要点：
// 1. 字节流 → 自带 UTF-8 流式解码器：任意分块（含逐字节）与整块读入结果一致，
//    非法字节精确定位，出错前的合法前缀照常解析。
// 2. 字符流 → 增量 XML 解析器：标签可跨块，未完成的标签留在缓冲区，缓冲区
//    只保留未消费的一小段，内存不随文件长度增长。
// 3. use 闭合即入队，严格按原文顺序栅格化；引用的 g 未定义则等待
//   （先引用后定义），g 闭合时按序补画。
// 4. 栅格化直接写入画布格数组：内存 = O(画布格数 + 花样定义 + 待定的前向引用)，
//    不随 use 数量增长。
// 5. 任何错误：进入 error 状态、停止读入、保留已画草图；只有完整读完才把
//    统计标为「正式用量」。

export class BeadError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BeadError';
  }
}

const WS_ONLY = /^\s*$/;

// ---------- 颜色规范化 ----------
// 返回规范后的颜色字符串；fill="none" / 空串返回 null（不覆盖任何格）。
export function normalizeColor(raw) {
  if (raw == null) return null;
  const c0 = String(raw).trim();
  if (c0 === '') return null;
  if (/^none$/i.test(c0)) return null;
  let m = /^#([0-9a-fA-F]{3})$/.exec(c0);
  if (m) return '#' + [...m[1]].map((ch) => ch + ch).join('').toLowerCase();
  m = /^#([0-9a-fA-F]{6})$/.exec(c0);
  if (m) return '#' + m[1].toLowerCase();
  m = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i.exec(c0);
  if (m) {
    const h = (v) => Math.min(255, Math.max(0, Number(v))).toString(16).padStart(2, '0');
    return '#' + h(m[1]) + h(m[2]) + h(m[3]);
  }
  if (/^#(?:[0-9a-fA-F]{4}|[0-9a-fA-F]{8})$/.test(c0)) return c0.toLowerCase();
  return c0.toLowerCase(); // 颜色名等，原样小写化（便于统计去重）
}

// ---------- 流式 UTF-8 解码 ----------
// 逐字节状态机：合法前缀立即输出，第一个非法字节处报错（带绝对字节位置），
// 与分块方式无关。
class Utf8Stream {
  constructor() {
    this.buf = [];   // 未完成的字符字节
    this.need = 0;   // 还缺的后续字节数
    this.absPos = 0; // 已消费字节总数（用于报错定位）
  }
  // 返回 { text, error }；error 为 null 表示正常
  feed(u8) {
    let text = '';
    for (let k = 0; k < u8.length; k++) {
      const b = u8[k];
      this.absPos++;
      if (this.need === 0) {
        if (b < 0x80) { text += String.fromCharCode(b); continue; }
        const L = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0;
        if (L === 0) {
          return { text, error: `第 ${this.absPos} 字节：无效的 UTF-8 起始字节 0x${b.toString(16).padStart(2, '0')}` };
        }
        this.buf = [b];
        this.need = L - 1;
      } else {
        if (b < 0x80 || b > 0xbf) {
          return { text, error: `第 ${this.absPos} 字节：无效的 UTF-8 后续字节 0x${b.toString(16).padStart(2, '0')}` };
        }
        const b0 = this.buf[0];
        if (this.buf.length === 1) {
          if (b0 === 0xe0 && b < 0xa0) return { text, error: `第 ${this.absPos} 字节：UTF-8 过长编码` };
          if (b0 === 0xed && b > 0x9f) return { text, error: `第 ${this.absPos} 字节：UTF-8 代理区编码（非法）` };
          if (b0 === 0xf0 && b < 0x90) return { text, error: `第 ${this.absPos} 字节：UTF-8 过长编码` };
          if (b0 === 0xf4 && b > 0x8f) return { text, error: `第 ${this.absPos} 字节：超出 U+10FFFF` };
        }
        this.buf.push(b);
        this.need--;
        if (this.need === 0) {
          const a = this.buf;
          let cp;
          if (a.length === 2) cp = ((a[0] & 0x1f) << 6) | (a[1] & 0x3f);
          else if (a.length === 3) cp = ((a[0] & 0x0f) << 12) | ((a[1] & 0x3f) << 6) | (a[2] & 0x3f);
          else cp = ((a[0] & 0x07) << 18) | ((a[1] & 0x3f) << 12) | ((a[2] & 0x3f) << 6) | (a[3] & 0x3f);
          text += String.fromCodePoint(cp);
          this.buf = [];
        }
      }
    }
    return { text, error: null };
  }
  end() {
    if (this.need > 0) return '结尾的 UTF-8 字符不完整（断尾）';
    return null;
  }
}

// ---------- XML 实体 ----------
const ENTITY_RE = /&(?:#[xX][0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g;
function decodeEntities(v, posLabel) {
  if (v.indexOf('&') === -1) return v;
  const all = (v.match(/&/g) || []).length;
  const matches = v.match(ENTITY_RE);
  if (!matches || matches.length !== all) {
    throw new BeadError(`位置 ${posLabel}：未识别的实体引用`);
  }
  return v.replace(ENTITY_RE, (m) => {
    const g = m.slice(1, -1);
    if (g[0] === '#') {
      const cp = g[1] === 'x' || g[1] === 'X' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) {
        throw new BeadError(`位置 ${posLabel}：字符引用越界`);
      }
      return String.fromCodePoint(cp);
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[g];
  });
}

// ---------- 主引擎 ----------
export class BeadEngine {
  constructor(opts = {}) {
    this.W = Math.max(1, (opts.width | 0) || 48);
    this.H = Math.max(1, (opts.height | 0) || 48);
    this.autoSize = !!opts.autoSize; // 是否按 <svg width height> 自动调整画布
    this.listener = null;            // (type, payload) => {}
    this._resetState();
  }

  _resetState() {
    // 画布格：每格记录最上层 rect（花样序号 + rect 序号）
    this.cellDef = new Int32Array(this.W * this.H).fill(-1);
    this.cellRect = new Int32Array(this.W * this.H).fill(-1);
    this.defs = new Map();      // id -> def
    this.defList = [];          // idx -> def {id, idx, rects:[{x,y,w,h,fill}]}
    this.overrides = new Map(); // "defIdx:rectIdx" -> 换色后的颜色
    this.counts = new Map();    // 颜色 -> 可见格数
    this.pending = [];          // 等待栅格化的 use（按原文顺序）
    this.seq = 0;               // use 的原文序号
    this.rasterSeq = 0;         // 下一个应栅格化的序号
    this.selection = null;      // {defIdx, rectIdx, x, y}
    this.covered = false;       // 选中格是否已被别的矩形盖住
    this.status = 'reading';    // 'reading' | 'official' | 'error'
    this.error = null;
    this.stats = { bytes: 0, uses: 0, rects: 0, defs: 0 };
    // XML 解析状态
    this.buf = '';
    this.pos = 0;
    this.charBase = 0;
    this.stack = [];
    this.svgSeen = false;
    this.rootClosed = false;
    this.bomChecked = false;
    this.utf8 = new Utf8Stream();
    this.dirty = false;
  }

  reset(width, height) {
    if (width) this.W = Math.max(1, width | 0);
    if (height) this.H = Math.max(1, height | 0);
    this._resetState();
    this._emit('status', this.status);
    this._emit('update');
  }

  _emit(type, payload) {
    if (this.listener) {
      try { this.listener(type, payload); } catch (_) { /* 忽略 UI 异常 */ }
    }
  }

  fail(message) {
    if (this.status === 'error') return;
    this.status = 'error';
    this.error = message;
    this._emit('status', 'error');
    this._emit('error', message);
    this._emit('update');
  }

  // ---------- 输入 ----------
  feedBytes(u8) {
    if (this.status !== 'reading' || !u8 || u8.length === 0) return;
    const r = this.utf8.feed(u8);
    this.stats.bytes = this.utf8.absPos; // 解码器消费的字节数，与分块方式无关
    if (r.text) this._feedString(r.text);
    if (this.status !== 'reading') return; // XML 层已出错
    if (r.error) this.fail('UTF-8 编码错误：' + r.error);
  }

  _feedString(s) {
    if (!s) return;
    if (!this.bomChecked) {
      this.bomChecked = true;
      if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
      if (!s) return;
    }
    this.buf += s;
    try {
      this._parse();
    } catch (e) {
      if (e instanceof BeadError) { this.fail(e.message); return; }
      throw e;
    }
    if (this.dirty) { this.dirty = false; this._emit('update'); }
  }

  finish() {
    if (this.status !== 'reading') return this.status;
    const decErr = this.utf8.end();
    if (decErr) { this.fail('UTF-8 编码错误：' + decErr); return this.status; }
    if (this.pos < this.buf.length) {
      this.fail(`断尾：内容在第 ${this.charBase + this.pos} 个字符附近中断（未完成的标签或声明）`);
      return this.status;
    }
    if (this.stack.length) {
      this.fail(`断尾：元素 <${this.stack[this.stack.length - 1].name}> 未闭合`);
      return this.status;
    }
    if (this.pending.length) {
      const missing = [...new Set(this.pending.filter((u) => !this.defs.has(u.hrefId)).map((u) => '#' + u.hrefId))];
      this.fail(`读完仍缺花样定义：${missing.join('、')}`);
      return this.status;
    }
    this.status = 'official';
    this._emit('status', 'official');
    this._emit('update');
    return this.status;
  }

  // ---------- 增量 XML 解析 ----------
  _parse() {
    for (;;) {
      // 压缩已消费前缀，缓冲区只保留未完成的一小段
      if (this.pos > 4096 && this.pos * 2 > this.buf.length) {
        this.charBase += this.pos;
        this.buf = this.buf.slice(this.pos);
        this.pos = 0;
      }
      const b = this.buf;
      const i = b.indexOf('<', this.pos);
      if (i === -1) {
        const t = b.slice(this.pos);
        if (!WS_ONLY.test(t)) {
          throw new BeadError(`位置 ${this.charBase + this.pos}：元素之间只允许空白字符`);
        }
        this.pos = b.length;
        return;
      }
      const t = b.slice(this.pos, i);
      if (!WS_ONLY.test(t)) {
        throw new BeadError(`位置 ${this.charBase + this.pos}：元素之间只允许空白字符`);
      }
      this.pos = i;
      if (i + 1 >= b.length) return; // 只有 '<'，等更多数据
      const c1 = b[i + 1];
      if (c1 === '?') { if (!this._scanPI(i)) return; continue; }
      if (c1 === '!') { if (!this._scanBang(i)) return; continue; }
      if (c1 === '/') { if (!this._scanEndTag(i)) return; continue; }
      if (!this._scanOpenTag(i)) return; // 标签未完整，等更多数据
    }
  }

  _scanPI(i) {
    const e = this.buf.indexOf('?>', i + 2);
    if (e === -1) return false;
    this.pos = e + 2;
    return true;
  }

  _scanBang(i) {
    const b = this.buf;
    const rest = b.slice(i, i + 9);
    if (rest.length < 4 && '<!--'.startsWith(rest)) return false;
    if (rest.startsWith('<!--')) {
      const e = b.indexOf('-->', i + 4);
      if (e === -1) return false;
      this.pos = e + 3;
      return true;
    }
    if (rest.length < 9 && '<![CDATA['.startsWith(rest)) return false;
    if (rest.startsWith('<![CDATA[')) {
      const e = b.indexOf(']]>', i + 9);
      if (e === -1) return false;
      const content = b.slice(i + 9, e);
      if (!WS_ONLY.test(content)) {
        throw new BeadError(`位置 ${this.charBase + i}：CDATA 内容只允许空白`);
      }
      this.pos = e + 3;
      return true;
    }
    if (rest.length < 9 && '<!DOCTYPE'.startsWith(rest)) return false;
    if (rest.startsWith('<!DOCTYPE')) {
      let j = i + 9;
      let inSubset = false;
      while (j < b.length) {
        const c = b[j];
        if (c === '[') inSubset = true;
        else if (c === ']') inSubset = false;
        else if (c === '>' && !inSubset) { this.pos = j + 1; return true; }
        j++;
      }
      return false;
    }
    throw new BeadError(`位置 ${this.charBase + i}：无法识别的声明 “${rest}…”`);
  }

  _scanEndTag(i) {
    const b = this.buf;
    const e = b.indexOf('>', i + 2);
    if (e === -1) return false;
    const inner = b.slice(i + 2, e);
    const m = /^([^\s>/]+)\s*$/.exec(inner);
    if (!m) throw new BeadError(`位置 ${this.charBase + i}：闭合标签格式错误`);
    this.pos = e + 1;
    this._closeElement(m[1], i);
    return true;
  }

  _scanOpenTag(i) {
    const b = this.buf;
    let j = i + 1;
    let q = null;
    while (j < b.length) {
      const c = b[j];
      if (q) { if (c === q) q = null; }
      else if (c === '"' || c === "'") q = c;
      else if (c === '>') break;
      j++;
    }
    if (j >= b.length) return false; // 标签未完整
    const inner = b.slice(i + 1, j);
    this.pos = j + 1;
    this._openTag(inner, i);
    return true;
  }

  _openTag(inner, at) {
    const posLabel = this.charBase + at;
    if (inner.indexOf('<') !== -1) {
      throw new BeadError(`位置 ${posLabel}：标签内不允许出现 “<”`);
    }
    const n = inner.length;
    let p = 0;
    const isWs = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r';
    const isNameChar = (c) => c !== '' && !isWs(c) && c !== '=' && c !== '/';
    let start = 0;
    while (p < n && isNameChar(inner[p])) p++;
    const name = inner.slice(0, p);
    if (!name) throw new BeadError(`位置 ${posLabel}：标签名缺失`);
    const attrs = {};
    let selfClosing = false;
    for (;;) {
      while (p < n && isWs(inner[p])) p++;
      if (p >= n) break;
      if (inner[p] === '/') {
        if (inner.slice(p + 1).trim() !== '') {
          throw new BeadError(`位置 ${posLabel}：“/” 后只能紧跟 “>”`);
        }
        selfClosing = true;
        break;
      }
      start = p;
      while (p < n && isNameChar(inner[p])) p++;
      const aname = inner.slice(start, p);
      if (!aname) throw new BeadError(`位置 ${posLabel}：属性格式错误`);
      while (p < n && isWs(inner[p])) p++;
      if (p >= n || inner[p] !== '=') {
        throw new BeadError(`位置 ${posLabel}：属性 ${aname} 缺少 “=”`);
      }
      p++;
      while (p < n && isWs(inner[p])) p++;
      const quote = inner[p];
      if (quote !== '"' && quote !== "'") {
        throw new BeadError(`位置 ${posLabel}：属性 ${aname} 的值必须加引号`);
      }
      const e = inner.indexOf(quote, p + 1);
      if (e === -1) throw new BeadError(`位置 ${posLabel}：属性 ${aname} 的引号未闭合`);
      const raw = inner.slice(p + 1, e);
      p = e + 1;
      if (Object.prototype.hasOwnProperty.call(attrs, aname)) {
        throw new BeadError(`位置 ${posLabel}：属性重复：${aname}`);
      }
      attrs[aname] = decodeEntities(raw, posLabel);
    }
    this._element(name, attrs, selfClosing, at);
  }

  // ---------- 元素语义 ----------
  _element(name, attrs, selfClosing, at) {
    const posLabel = this.charBase + at;
    const top = this.stack[this.stack.length - 1];
    const ctx = top ? top.name : (this.svgSeen ? 'none' : 'top');
    switch (name) {
      case 'svg':
        if (this.stack.length || this.svgSeen) {
          throw new BeadError(`位置 ${posLabel}：<svg> 只能作为唯一根元素出现一次`);
        }
        this.svgSeen = true;
        this.stack.push({ name });
        this._maybeAdoptSize(attrs);
        break;
      case 'defs':
        if (ctx !== 'svg' && ctx !== 'top') {
          throw new BeadError(`位置 ${posLabel}：<defs> 只能位于顶层`);
        }
        this.stack.push({ name });
        break;
      case 'g': {
        if (ctx !== 'defs') throw new BeadError(`位置 ${posLabel}：<g> 必须位于 <defs> 内`);
        const id = attrs.id;
        if (!id) throw new BeadError(`位置 ${posLabel}：<g> 缺少 id`);
        this.stack.push({ name, id, rects: [] });
        break;
      }
      case 'rect': {
        if (ctx !== 'g') throw new BeadError(`位置 ${posLabel}：<rect> 必须位于 <g> 内`);
        this.stack.push({ name, rect: this._buildRect(attrs, at) });
        break;
      }
      case 'use': {
        if (ctx !== 'svg' && ctx !== 'top') {
          throw new BeadError(`位置 ${posLabel}：<use> 只能位于顶层`);
        }
        this.stack.push({ name, use: this._buildUse(attrs, at) });
        break;
      }
      default:
        throw new BeadError(`位置 ${posLabel}：未知元素 <${name}>`);
    }
    if (selfClosing) this._closeElement(name, at);
  }

  _closeElement(name, at) {
    const posLabel = this.charBase + at;
    const top = this.stack[this.stack.length - 1];
    if (!top) throw new BeadError(`位置 ${posLabel}：闭合标签 </${name}> 没有对应的开始标签`);
    if (top.name !== name) {
      throw new BeadError(`位置 ${posLabel}：标签不配对：开始 <${top.name}>，闭合 </${name}>`);
    }
    this.stack.pop();
    if (name === 'g') this._registerDef(top);
    else if (name === 'use') this._handleUse(top.use);
    else if (name === 'rect') {
      const g = this.stack[this.stack.length - 1]; // 必为 g（_element 已校验）
      g.rects.push(top.rect);
      this.stats.rects++;
    } else if (name === 'svg') {
      this.rootClosed = true;
    }
  }

  _num(v, label, dflt, at) {
    const posLabel = this.charBase + at;
    if (v === undefined) {
      if (dflt === undefined) throw new BeadError(`位置 ${posLabel}：<rect> 缺少属性 ${label}`);
      return dflt;
    }
    if (String(v).trim() === '') throw new BeadError(`位置 ${posLabel}：属性 ${label} 为空`);
    const n = Number(v);
    if (!Number.isFinite(n)) throw new BeadError(`位置 ${posLabel}：属性 ${label} 不是数字：“${v}”`);
    return Math.round(n); // 坐标和尺寸按整格计
  }

  _buildRect(attrs, at) {
    const x = this._num(attrs.x, 'x', 0, at);
    const y = this._num(attrs.y, 'y', 0, at);
    const w = this._num(attrs.width, 'width', undefined, at);
    const h = this._num(attrs.height, 'height', undefined, at);
    if (w < 0 || h < 0) throw new BeadError(`位置 ${this.charBase + at}：rect 宽高不能为负`);
    let fillRaw = attrs.fill;
    if (fillRaw === undefined && attrs.style) {
      const m = /(?:^|;)\s*fill\s*:\s*([^;]+)/.exec(attrs.style);
      if (m) fillRaw = m[1];
    }
    const fill = fillRaw === undefined ? '#000000' : normalizeColor(fillRaw);
    return { x, y, w, h, fill };
  }

  _buildUse(attrs, at) {
    const posLabel = this.charBase + at;
    const href = attrs.href !== undefined ? attrs.href : attrs['xlink:href'];
    if (href === undefined || href === '') throw new BeadError(`位置 ${posLabel}：<use> 缺少 href`);
    if (href[0] !== '#') throw new BeadError(`位置 ${posLabel}：<use> 的 href 只支持 “#id” 形式`);
    return {
      hrefId: href.slice(1),
      x: this._num(attrs.x, 'x', 0, at),
      y: this._num(attrs.y, 'y', 0, at),
      seq: 0,
    };
  }

  _maybeAdoptSize(attrs) {
    if (!this.autoSize) return;
    if (this.stats.uses > 0 || this.defList.length > 0) return;
    const w = Number(attrs.width);
    const h = Number(attrs.height);
    if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || w > 2000 || h > 2000) return;
    this.W = w;
    this.H = h;
    this.cellDef = new Int32Array(w * h).fill(-1);
    this.cellRect = new Int32Array(w * h).fill(-1);
    this._emit('svgsize', { w, h });
  }

  _registerDef(g) {
    if (this.defs.has(g.id)) throw new BeadError(`花样重复定义：id="${g.id}"`);
    const def = { id: g.id, idx: this.defList.length, rects: g.rects };
    this.defs.set(g.id, def);
    this.defList.push(def);
    this.stats.defs++;
    this._drain();
  }

  _handleUse(u) {
    u.seq = this.seq++;
    this.pending.push(u);
    this.stats.uses++;
    this._drain();
  }

  // 严格按原文顺序栅格化：队首的 g 已定义才出队
  _drain() {
    while (this.pending.length) {
      const u = this.pending[0];
      const def = this.defs.get(u.hrefId);
      if (!def) return;
      this.pending.shift();
      this.rasterSeq++;
      this._rasterize(def, u);
    }
  }

  _rasterize(def, u) {
    for (let i = 0; i < def.rects.length; i++) {
      const r = def.rects[i];
      if (this.colorOf(def.idx, i) === null) continue; // fill="none" 不覆盖
      this._blit(u.x + r.x, u.y + r.y, r.w, r.h, def.idx, i);
    }
  }

  colorOf(defIdx, rectIdx) {
    const ov = this.overrides.get(defIdx + ':' + rectIdx);
    return ov !== undefined ? ov : this.defList[defIdx].rects[rectIdx].fill;
  }

  _blit(rx, ry, w, h, d, r) {
    const x0 = Math.max(rx, 0);
    const y0 = Math.max(ry, 0);
    const x1 = Math.min(rx + w, this.W);
    const y1 = Math.min(ry + h, this.H);
    if (x0 >= x1 || y0 >= y1) return;
    const color = this.colorOf(d, r);
    for (let cy = y0; cy < y1; cy++) {
      const row = cy * this.W;
      for (let cx = x0; cx < x1; cx++) {
        const i = row + cx;
        const od = this.cellDef[i];
        const or = this.cellRect[i];
        if (od === d && or === r) continue; // 同一 rect 再盖一次：颜色不变
        if (od !== -1) {
          const oc = this.colorOf(od, or);
          if (oc !== null) this._decCount(oc);
        }
        this.cellDef[i] = d;
        this.cellRect[i] = r;
        this._incCount(color);
        const sel = this.selection;
        if (sel && sel.x === cx && sel.y === cy) {
          const cov = sel.defIdx !== d || sel.rectIdx !== r;
          if (cov !== this.covered) {
            this.covered = cov;
            this._emit('covered', cov);
          }
        }
      }
    }
    this.dirty = true;
  }

  _incCount(c) { this.counts.set(c, (this.counts.get(c) || 0) + 1); }
  _decCount(c) {
    const n = (this.counts.get(c) || 0) - 1;
    if (n <= 0) this.counts.delete(c);
    else this.counts.set(c, n);
  }

  // ---------- 店员操作 ----------
  // 点一格：选中最上层 rect
  selectCell(x, y) {
    x |= 0; y |= 0;
    if (x < 0 || y < 0 || x >= this.W || y >= this.H) return null;
    const i = y * this.W + x;
    const d = this.cellDef[i];
    if (d === -1) {
      this.selection = null;
      this.covered = false;
      this._emit('selection', null);
      return { empty: true, x, y };
    }
    const r = this.cellRect[i];
    this.selection = { defIdx: d, rectIdx: r, x, y };
    this.covered = false;
    const info = {
      empty: false, x, y,
      gId: this.defList[d].id,
      rectIdx: r,
      color: this.colorOf(d, r),
    };
    this._emit('selection', info);
    return info;
  }

  // 确认换色：只作用于选中的 rect（所有实例 + 后续引用），返回结果
  confirmRecolor(newColorRaw) {
    if (!this.selection) return { ok: false, reason: '尚未选中任何格子' };
    const color = normalizeColor(newColorRaw);
    if (color === null) return { ok: false, reason: '颜色无效（不支持 none 或空值）' };
    const { defIdx: d, rectIdx: r } = this.selection;
    const oldColor = this.colorOf(d, r);
    const coveredNow = this.covered;
    this.overrides.set(d + ':' + r, color);
    if (oldColor !== color) {
      for (let i = 0; i < this.cellDef.length; i++) {
        if (this.cellDef[i] === d && this.cellRect[i] === r) {
          if (oldColor !== null) this._decCount(oldColor);
          this._incCount(color);
        }
      }
    }
    const res = { ok: true, gId: this.defList[d].id, rectIdx: r, oldColor, color, covered: coveredNow };
    this.selection = null;
    this.covered = false;
    this.dirty = true;
    this._emit('update');
    this._emit('recolored', res);
    return res;
  }

  topColorAt(x, y) {
    if (x < 0 || y < 0 || x >= this.W || y >= this.H) return null;
    const i = y * this.W + x;
    const d = this.cellDef[i];
    return d === -1 ? null : this.colorOf(d, this.cellRect[i]);
  }

  cellInfo(x, y) {
    if (x < 0 || y < 0 || x >= this.W || y >= this.H) return null;
    const i = y * this.W + x;
    const d = this.cellDef[i];
    if (d === -1) return null;
    const r = this.cellRect[i];
    return { defIdx: d, rectIdx: r, gId: this.defList[d].id, color: this.colorOf(d, r) };
  }

  // 供测试 / 调试的一致性快照
  snapshot() {
    return {
      status: this.status,
      error: this.error,
      counts: [...this.counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
      defs: this.defList.map((d) => ({ id: d.id, rects: d.rects })),
      cellDef: Array.from(this.cellDef),
      cellRect: Array.from(this.cellRect),
    };
  }
}
