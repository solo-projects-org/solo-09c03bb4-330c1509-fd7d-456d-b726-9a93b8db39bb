// app.js —— 页面逻辑：分块读入、画布渲染、选中换色、实时统计
import { BeadEngine } from './parser.js';

const $ = (id) => document.getElementById(id);
const els = {
  fileInput: $('fileInput'), btnSample: $('btnSample'), btnUseText: $('btnUseText'),
  srcText: $('srcText'), chunkSel: $('chunkSel'), chunkNum: $('chunkNum'), speedNum: $('speedNum'),
  inW: $('inW'), inH: $('inH'), btnStart: $('btnStart'), btnStep: $('btnStep'), btnReset: $('btnReset'),
  progressBar: $('progressBar'), progressText: $('progressText'), statusBadge: $('statusBadge'),
  board: $('board'), selInfo: $('selInfo'), warnCovered: $('warnCovered'),
  newColor: $('newColor'), newColorText: $('newColorText'), btnConfirm: $('btnConfirm'),
  btnCancelSel: $('btnCancelSel'), countStatus: $('countStatus'), countTable: $('countTable'),
  totalRow: $('totalRow'), errBox: $('errBox'), log: $('log'),
};

const engine = new BeadEngine({ width: 48, height: 48, autoSize: true });

let bytes = null;      // 图纸字节
let offset = 0;        // 已读字节数
let timer = null;
let renderQueued = false;
let userSized = false; // 店员手动改过画布尺寸后，不再按 svg 宽高自动调整

const SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<!-- 拼豆图纸示例：含先引用后定义（#藤 在使用后才定义） -->
<svg xmlns="http://www.w3.org/2000/svg" width="40" height="24">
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
  <use href="#花" x="22" y="2"/>
  <use href="#叶" x="14" y="12"/>
  <use href="#藤" x="20" y="14"/>
  <defs>
    <g id="藤">
      <rect x="0" y="0" width="8" height="1" fill="#27ae60"/>
      <rect x="3" y="1" width="2" height="2" fill="#7dcea0"/>
    </g>
  </defs>
  <use href="#花" x="30" y="8"/>
  <use href="#叶" x="24" y="14"/>
</svg>
`;

// ---------- 小工具 ----------
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function log(msg, cls = '') {
  const div = document.createElement('div');
  if (cls) div.className = cls;
  div.textContent = msg;
  els.log.appendChild(div);
  while (els.log.children.length > 120) els.log.removeChild(els.log.firstChild);
  els.log.scrollTop = els.log.scrollHeight;
}
const colorCache = new Map();
function cssOf(c) {
  if (c == null) return '#ff00ff';
  let v = colorCache.get(c);
  if (v === undefined) {
    v = (window.CSS && CSS.supports && CSS.supports('color', c)) ? c : '#ff00ff';
    colorCache.set(c, v);
  }
  return v;
}

// ---------- 渲染 ----------
function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(render);
}
function render() {
  renderQueued = false;
  const W = engine.W, H = engine.H;
  const cell = Math.max(3, Math.floor(640 / Math.max(W, H)));
  const cv = els.board;
  if (cv.width !== W * cell) cv.width = W * cell;
  if (cv.height !== H * cell) cv.height = H * cell;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, cv.width, cv.height);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const d = engine.cellDef[i];
      if (d === -1) continue;
      ctx.fillStyle = cssOf(engine.colorOf(d, engine.cellRect[i]));
      ctx.fillRect(x * cell, y * cell, cell, cell);
    }
  }
  ctx.strokeStyle = 'rgba(0,0,0,.07)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x <= W; x++) { ctx.moveTo(x * cell + 0.5, 0); ctx.lineTo(x * cell + 0.5, cv.height); }
  for (let y = 0; y <= H; y++) { ctx.moveTo(0, y * cell + 0.5); ctx.lineTo(cv.width, y * cell + 0.5); }
  ctx.stroke();
  if (engine.selection) {
    ctx.strokeStyle = engine.covered ? '#e67e22' : '#8e44ad';
    ctx.lineWidth = Math.max(2, Math.floor(cell / 4));
    ctx.strokeRect(engine.selection.x * cell + 1, engine.selection.y * cell + 1, cell - 2, cell - 2);
  }
  renderCounts();
  updateSelPanel();
  updateProgress();
}
function renderCounts() {
  const tb = els.countTable.querySelector('tbody');
  const rows = [...engine.counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  let total = 0;
  tb.innerHTML = rows.map(([c, n]) => {
    total += n;
    return `<tr><td><span class="sw" style="background:${cssOf(c)}"></span></td><td>${esc(c)}</td><td class="num">${n}</td></tr>`;
  }).join('');
  els.totalRow.textContent = `合计 ${total} 颗`;
  const official = engine.status === 'official';
  els.countStatus.textContent = engine.status === 'error' ? '出错 · 仅为试算'
    : official ? '正式用量' : '试算';
  els.countStatus.className = 'tag ' + (engine.status === 'error' ? 'bad' : official ? 'ok' : '');
}
function updateSelPanel() {
  const sel = engine.selection;
  if (!sel) {
    els.selInfo.textContent = '未选中格子（点击画布选择）';
    els.warnCovered.classList.add('hidden');
    els.btnConfirm.disabled = true;
    els.btnCancelSel.disabled = true;
    return;
  }
  const color = engine.colorOf(sel.defIdx, sel.rectIdx);
  els.selInfo.innerHTML = `格子 (${sel.x}, ${sel.y}) · 花样 <b>${esc(engine.defList[sel.defIdx].id)}</b>` +
    ` · 第 ${sel.rectIdx + 1} 个 rect · 当前 <span class="sw" style="background:${cssOf(color)}"></span> ${esc(String(color))}`;
  els.warnCovered.classList.toggle('hidden', !engine.covered);
  els.btnConfirm.disabled = false;
  els.btnCancelSel.disabled = false;
}
function updateStatus() {
  const s = engine.status;
  els.statusBadge.textContent = s === 'official' ? '读完无误 · 正式用量'
    : s === 'error' ? '出错 · 保留草图' : '读取中 · 试算';
  els.statusBadge.className = 'badge ' + (s === 'official' ? 'official' : s === 'error' ? 'error' : 'reading');
  if (s === 'error') {
    els.errBox.textContent = '错误：' + engine.error;
    els.errBox.classList.remove('hidden');
  } else {
    els.errBox.classList.add('hidden');
  }
  updateButtons();
  renderCounts();
}
function updateButtons() {
  const canRead = !!bytes && engine.status === 'reading' && offset < bytes.length;
  els.btnStart.disabled = !canRead && !timer;
  els.btnStep.disabled = !canRead || !!timer;
  els.btnStart.textContent = timer ? '暂停' : (canRead && offset > 0 ? '继续' : '开始');
}
function updateProgress() {
  if (!bytes) {
    els.progressText.textContent = '未加载图纸';
    els.progressBar.style.width = '0%';
    return;
  }
  const pct = bytes.length ? Math.round((offset / bytes.length) * 100) : 100;
  els.progressBar.style.width = pct + '%';
  els.progressText.textContent =
    `已读 ${offset} / ${bytes.length} 字节 · use ${engine.stats.uses} 个（待排 ${engine.pending.length}）` +
    ` · 花样 ${engine.stats.defs} 个 · rect ${engine.stats.rects} 个`;
}

// ---------- 引擎事件 ----------
engine.listener = (type, payload) => {
  switch (type) {
    case 'update': queueRender(); break;
    case 'status': updateStatus(); queueRender(); break;
    case 'error': log('错误：' + payload, 'err'); break;
    case 'covered':
      if (payload === true) log('提醒：选中的格子被别的矩形盖住了；换色仍只作用于最初选中的矩形。', 'warnline');
      updateSelPanel();
      queueRender();
      break;
    case 'selection': updateSelPanel(); queueRender(); break;
    case 'recolored': queueRender(); break;
    case 'svgsize':
      els.inW.value = payload.w;
      els.inH.value = payload.h;
      log(`已按 <svg> 宽高把画布设为 ${payload.w}×${payload.h} 格`);
      queueRender();
      break;
  }
};

// ---------- 分块读取 ----------
function chunkSize() {
  const custom = parseInt(els.chunkNum.value, 10);
  if (custom > 0) return custom;
  const v = els.chunkSel.value;
  return v === '0' ? Number.MAX_SAFE_INTEGER : parseInt(v, 10);
}
function feedOne() {
  const n = chunkSize();
  const end = Math.min(bytes.length, offset + n);
  engine.feedBytes(bytes.subarray(offset, end));
  offset = end;
}
function afterFeeds() {
  if (offset >= bytes.length && engine.status === 'reading') engine.finish();
  updateProgress();
  updateButtons();
  if (engine.status !== 'reading' || offset >= bytes.length) stopTimer();
}
function tick() {
  if (!bytes || engine.status !== 'reading') { stopTimer(); return; }
  const per = Math.max(1, parseInt(els.speedNum.value, 10) || 1);
  for (let k = 0; k < per && offset < bytes.length && engine.status === 'reading'; k++) feedOne();
  afterFeeds();
}
function stopTimer() {
  if (timer) { clearInterval(timer); timer = null; }
  updateButtons();
}

// ---------- 交互 ----------
els.btnStart.addEventListener('click', () => {
  if (timer) { stopTimer(); return; }
  if (!bytes || engine.status !== 'reading' || offset >= bytes.length) return;
  timer = setInterval(tick, 30);
  updateButtons();
});
els.btnStep.addEventListener('click', () => {
  if (!bytes || engine.status !== 'reading' || offset >= bytes.length || timer) return;
  feedOne();
  afterFeeds();
});
els.btnReset.addEventListener('click', () => {
  stopTimer();
  offset = 0;
  engine.reset(parseInt(els.inW.value, 10) || 48, parseInt(els.inH.value, 10) || 48);
  engine.autoSize = !userSized;
  log('已重置，可重新读图');
  updateButtons();
  updateProgress();
  updateStatus();
  queueRender();
});

function afterLoad(msg) {
  stopTimer();
  offset = 0;
  engine.reset(parseInt(els.inW.value, 10) || 48, parseInt(els.inH.value, 10) || 48);
  engine.autoSize = !userSized;
  log(msg);
  updateButtons();
  updateProgress();
  updateStatus();
  queueRender();
  if (bytes && bytes.length === 0) engine.finish();
}
els.fileInput.addEventListener('change', async () => {
  const f = els.fileInput.files[0];
  if (!f) return;
  bytes = new Uint8Array(await f.arrayBuffer());
  afterLoad(`已加载文件「${f.name}」，共 ${bytes.length} 字节`);
});
els.btnUseText.addEventListener('click', () => {
  bytes = new TextEncoder().encode(els.srcText.value);
  afterLoad(`已载入文本，共 ${bytes.length} 字节（UTF-8）`);
});
els.btnSample.addEventListener('click', () => {
  els.srcText.value = SAMPLE;
  bytes = new TextEncoder().encode(SAMPLE);
  afterLoad(`已载入示例，共 ${bytes.length} 字节（UTF-8）`);
});

function onSizeInput() {
  userSized = true;
  engine.autoSize = false;
  stopTimer();
  offset = 0;
  engine.reset(Math.max(1, parseInt(els.inW.value, 10) || 48), Math.max(1, parseInt(els.inH.value, 10) || 48));
  log(`画布设为 ${engine.W}×${engine.H} 格，请重新读图`);
  updateButtons();
  updateProgress();
  queueRender();
}
els.inW.addEventListener('change', onSizeInput);
els.inH.addEventListener('change', onSizeInput);

els.board.addEventListener('click', (e) => {
  const r = els.board.getBoundingClientRect();
  const x = Math.floor(((e.clientX - r.left) / r.width) * engine.W);
  const y = Math.floor(((e.clientY - r.top) / r.height) * engine.H);
  const info = engine.selectCell(x, y);
  if (!info) return;
  if (info.empty) log(`格子 (${x}, ${y}) 是空的`);
  updateSelPanel();
  queueRender();
});
els.btnCancelSel.addEventListener('click', () => {
  engine.selection = null;
  engine.covered = false;
  updateSelPanel();
  queueRender();
});
els.btnConfirm.addEventListener('click', () => {
  const txt = els.newColorText.value.trim();
  const col = txt || els.newColor.value;
  if (window.CSS && CSS.supports && !CSS.supports('color', col)) {
    log(`颜色无效：${col}`, 'err');
    return;
  }
  const res = engine.confirmRecolor(col);
  if (!res.ok) { log('换色失败：' + res.reason, 'err'); return; }
  log(`已换色：花样「${res.gId}」第 ${res.rectIdx + 1} 个 rect：${res.oldColor} → ${res.color}` +
    (res.covered ? '（该格已被别的矩形盖住，仍按原矩形处理）' : ''), res.covered ? 'warnline' : 'ok');
  els.newColorText.value = '';
  updateSelPanel();
});
els.newColorText.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !els.btnConfirm.disabled) els.btnConfirm.click();
});

// ---------- 初始化 ----------
els.srcText.value = SAMPLE;
bytes = new TextEncoder().encode(SAMPLE);
log(`已载入示例，共 ${bytes.length} 字节（UTF-8），点击「开始」读图`);
updateStatus();
updateButtons();
updateProgress();
render();
