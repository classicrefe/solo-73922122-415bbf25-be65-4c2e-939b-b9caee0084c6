// 量测功能端到端实测：node tests/e2e_measure.mjs [baseURL]
// 使用含透明像素的 RGBA 底片 tests/fixtures/measureA.png / measureB.png
// （对齐偏移 dx=4, dy=2），对页面真实操作并校验读数口径。
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import zlib from 'node:zlib';

const base = process.argv[2] || 'http://localhost:5199';
const here = path.dirname(fileURLToPath(import.meta.url));
const fix = (name) => path.join(here, 'fixtures', name);

let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`PASS  ${name}`);
}

// --- 在 Node 侧独立解码 RGBA PNG，作为读数的独立参照（不依赖页面代码） ---
function readPngRGBA(file) {
  const buf = readFileSync(file);
  assert.equal(buf.readUInt32BE(0), 0x89504e47, 'PNG 签名');
  let w = 0;
  let h = 0;
  let idat = Buffer.alloc(0);
  for (let p = 8; p < buf.length;) {
    const len = buf.readUInt32BE(p);
    const tag = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (tag === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      assert.equal(data[8], 8, '8 bit');
      assert.equal(data[9], 6, 'RGBA');
    } else if (tag === 'IDAT') {
      idat = Buffer.concat([idat, data]);
    } else if (tag === 'IEND') {
      break;
    }
    p += 12 + len;
  }
  const raw = zlib.inflateSync(idat);
  const bpp = 4;
  const stride = w * bpp;
  const out = Buffer.alloc(h * stride);
  let rp = 0;
  for (let y = 0; y < h; y += 1) {
    const filter = raw[rp++];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const rawV = raw[rp++];
      const left = x >= bpp ? out[rowStart + x - bpp] : 0;
      const up = y > 0 ? out[rowStart - stride + x] : 0;
      const upLeft = y > 0 && x >= bpp ? out[rowStart - stride + x - bpp] : 0;
      let v;
      if (filter === 0) v = rawV;
      else if (filter === 1) v = rawV + left;
      else if (filter === 2) v = rawV + up;
      else if (filter === 3) v = rawV + ((left + up) >> 1);
      else {
        const pp = left + up - upLeft;
        const pa = Math.abs(pp - left);
        const pb = Math.abs(pp - up);
        const pc = Math.abs(pp - upLeft);
        const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        v = rawV + pred;
      }
      out[rowStart + x] = v & 0xff;
    }
  }
  return { width: w, height: h, data: new Uint8Array(out) };
}

function grayAt(im, x, y) {
  const i = (y * im.width + x) * 4;
  return (im.data[i] + im.data[i + 1] + im.data[i + 2]) / 3;
}

// 参照实现：与页面口径完全一致的配对取样
function referencePaired(imA, imB, ax0, ay0, ax1, ay1, dx, dy) {
  let sumA = 0;
  let sumB = 0;
  let n = 0;
  for (let ay = ay0; ay < ay1; ay += 1) {
    const by = ay - dy;
    if (by < 0 || by >= imB.height) continue;
    for (let ax = ax0; ax < ax1; ax += 1) {
      const bx = ax - dx;
      if (bx < 0 || bx >= imB.width) continue;
      const ia = (ay * imA.width + ax) * 4;
      const ib = (by * imB.width + bx) * 4;
      if (imA.data[ia + 3] !== 255 || imB.data[ib + 3] !== 255) continue;
      sumA += grayAt(imA, ax, ay);
      sumB += grayAt(imB, bx, by);
      n += 1;
    }
  }
  return { n, meanA: n ? sumA / n : null, meanB: n ? sumB / n : null };
}

const imA = readPngRGBA(fix('measureA.png'));
const imB = readPngRGBA(fix('measureB.png'));
console.log(`参照解码：A ${imA.width}x${imA.height}，B ${imB.width}x${imB.height}`);

// 框坐标（A 原片坐标）
const BG = { x: 40, y: 180, w: 30, h: 24 };
const S1 = { x: 114, y: 94, w: 12, h: 12 };
const S2 = { x: 205, y: 145, w: 10, h: 10 };
const DX = 4;
const DY = 2;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on('pageerror', (err) => { console.error('页面脚本错误:', err.message); process.exitCode = 1; });

await page.goto(base, { waitUntil: 'networkidle' });
await page.waitForSelector('#view');

// 1. 载入含透明像素的两张 RGBA 底片
await page.setInputFiles('#fileA', fix('measureA.png'));
await page.setInputFiles('#fileB', fix('measureB.png'));
await page.click('#btnLoad');
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('已切换到新片'),
  null, { timeout: 10000 },
);
ok('载入含透明像素的 RGBA 底片成功');

await page.fill('#dx', String(DX));
await page.press('#dx', 'Tab');
await page.fill('#dy', String(DY));
await page.press('#dy', 'Tab');
ok('填入对齐偏移 dx=4, dy=2');

// 2. 在 A 片上拖出三个框（背景、S1、S2）
await page.click('#btnBlink'); // 暂停闪视
await page.click('#btnShowA');
await page.click('#btnFit');

// 通过移动鼠标读取 #readout 里的 A 原片坐标，标定屏幕→A 坐标的仿射变换。
// 视图可能因适配/换片变化，calibrator 每次调用都按当前视图重新取两点标定。
async function readoutA(sx, sy) {
  await page.mouse.move(sx, sy);
  await page.waitForFunction(() => {
    const t = document.getElementById('readout').textContent;
    return /A：-?\d+, -?\d+ ｜ B：/.test(t);
  });
  const txt = await page.locator('#readout').textContent();
  const m = txt.match(/A：(-?\d+), (-?\d+)/);
  return { x: Number(m[1]), y: Number(m[2]) };
}

async function makeCalibrator() {
  const b = await page.locator('#view').boundingBox();
  const p1 = { sx: b.x + b.width * 0.3, sy: b.y + b.height * 0.3 };
  const p2 = { sx: b.x + b.width * 0.7, sy: b.y + b.height * 0.7 };
  const a1 = await readoutA(p1.sx, p1.sy);
  const a2 = await readoutA(p2.sx, p2.sy);
  const kx = (a2.x - a1.x) / (p2.sx - p1.sx);
  const ky = (a2.y - a1.y) / (p2.sy - p1.sy);
  return (ax, ay) => ({
    x: p1.sx + (ax - a1.x) / kx,
    y: p1.sy + (ay - a1.y) / ky,
  });
}

async function dragBoxA(rect) {
  // 每次拖框按当前视图重新标定（适配/换片后旧标定会失效）
  const aToScreen = await makeCalibrator();
  // 取像素中心，避免落在整数坐标边界上被 floor/ceil 多算一行一列
  const c0 = aToScreen(rect.x + 0.5, rect.y + 0.5);
  const c1 = aToScreen(rect.x + rect.w - 0.5, rect.y + rect.h - 0.5);
  await page.mouse.move(c0.x, c0.y);
  await page.mouse.down();
  await page.mouse.move(c1.x, c1.y, { steps: 4 });
  await page.mouse.up();
}

async function lastMarkCoords() {
  const rows = await page.locator('#marksBody tr').all();
  const cells = await rows.at(-1).locator('td').allTextContents();
  return { plate: cells[1], x: Number(cells[2]), y: Number(cells[3]), w: Number(cells[4]), h: Number(cells[5]) };
}

async function ensureMark(rect) {
  const before = await page.locator('#marksBody tr').count();
  await dragBoxA(rect);
  await page.waitForFunction(
    (n) => document.querySelectorAll('#marksBody tr').length === n + 1,
    before, { timeout: 3000 },
  );
  const c = await lastMarkCoords();
  // readout 用 floor 坐标标定，量化误差可能让落框整体偏 1px；尺寸必须精确
  const drift = Math.abs(c.x - rect.x) + Math.abs(c.y - rect.y);
  if (c.plate !== 'A' || drift > 1 || c.w !== rect.w || c.h !== rect.h) {
    throw new Error(`拖框坐标不符：期望 ${JSON.stringify(rect)}，实际 ${JSON.stringify(c)}`);
  }
  return c; // 返回实际落框坐标，参照值按实际坐标计算
}

const bgMark = await ensureMark(BG);
const s1Mark = await ensureMark(S1);
const s2Mark = await ensureMark(S2);
assert.equal(await page.locator('#marksBody tr').count(), 3, '应有 3 个标记');
ok('在 A 片拖出背景框与两个亮斑框，尺寸精确、位置偏差不超过 1px');

// 参照期望值按实际落框坐标计算（拖框可能有 1px 量化偏移）
const ref = {};
for (const [name, r] of [['bg', bgMark], ['s1', s1Mark], ['s2', s2Mark]]) {
  ref[name] = referencePaired(imA, imB, r.x, r.y, r.x + r.w, r.y + r.h, DX, DY);
}
const exp = {
  bgN: ref.bg.n,
  s1: {
    n: ref.s1.n,
    vA: ref.s1.meanA - ref.bg.meanA,
    vB: ref.s1.meanB - ref.bg.meanB,
    diff: (ref.s1.meanB - ref.bg.meanB) - (ref.s1.meanA - ref.bg.meanA),
  },
  s2: {
    n: ref.s2.n,
    vA: ref.s2.meanA - ref.bg.meanA,
    vB: ref.s2.meanB - ref.bg.meanB,
    diff: (ref.s2.meanB - ref.bg.meanB) - (ref.s2.meanA - ref.bg.meanA),
  },
};
console.log('参照期望值：', JSON.stringify(exp));
assert.ok(exp.bgN > 0, '背景框应有可用像素');
assert.ok(exp.s2.n < s2Mark.w * s2Mark.h, 'S2 含透明像素，可用数应少于框内像素总数');

// 3. 分配量测角色
async function rowOf(rect) {
  const rows = await page.locator('#marksBody tr').all();
  for (let i = 0; i < rows.length; i += 1) {
    const tds = await rows[i].locator('td').allTextContents();
    if (Number(tds[2]) === rect.x && Number(tds[3]) === rect.y
      && Number(tds[4]) === rect.w && Number(tds[5]) === rect.h) {
      return i;
    }
  }
  throw new Error(`找不到标记行：${JSON.stringify(rect)}`);
}
async function setRole(rectOrIndex, role) {
  const idx = typeof rectOrIndex === 'number' ? rectOrIndex : await rowOf(rectOrIndex);
  await page.locator('#marksBody tr').nth(idx)
    .locator('button', { hasText: role }).first().click();
}
await setRole(bgMark, '背景');
await setRole(s1Mark, '亮斑');
await setRole(s2Mark, '亮斑');
await page.waitForFunction(() => document.querySelectorAll('#measureBody tr').length === 2);
ok('选定 1 个背景框与 2 个亮斑框');

// 4. 等待读数并逐项与参照实现核对
async function readMeasureRows() {
  const rows = await page.locator('#measureBody tr').all();
  return Promise.all(rows.map(async (tr) => {
    const tds = await tr.locator('td').allTextContents();
    return { name: tds[0], n: Number(tds[1]), vA: tds[2], vB: tds[3], diff: tds[4], note: tds[5] };
  }));
}
await page.waitForFunction(
  () => {
    const rows = document.querySelectorAll('#measureBody tr');
    if (rows.length !== 2) return false;
    return [...rows].every((tr) => tr.lastChild.textContent !== '计算中…');
  },
  null, { timeout: 15000 },
);
let measureRows = await readMeasureRows();
const approx1 = (a, b) => Math.abs(a - b) <= 0.11;
assert.equal(measureRows[0].n, exp.s1.n, 'S1 可用像素数与参照一致');
assert.ok(approx1(Number(measureRows[0].vA), exp.s1.vA), `S1 A 值 ${measureRows[0].vA} ≈ ${exp.s1.vA.toFixed(1)}`);
assert.ok(approx1(Number(measureRows[0].vB), exp.s1.vB), `S1 B 值 ${measureRows[0].vB} ≈ ${exp.s1.vB.toFixed(1)}`);
assert.ok(approx1(Number(measureRows[0].diff), exp.s1.diff), `S1 B-A ${measureRows[0].diff} ≈ ${exp.s1.diff.toFixed(1)}`);
assert.equal(measureRows[1].n, exp.s2.n, 'S2 可用像素数（透明像素被剔除）与参照一致');
assert.ok(approx1(Number(measureRows[1].vA), exp.s2.vA), 'S2 A 值');
assert.ok(approx1(Number(measureRows[1].vB), exp.s2.vB), 'S2 B 值');
assert.ok(approx1(Number(measureRows[1].diff), exp.s2.diff), 'S2 B-A');
ok('逐框 A/B 背景扣除值与 B−A 差值和独立参照一致（透明像素已剔除）');

const summary = await page.locator('#measureSummary').textContent();
assert.ok(summary.includes(`可用对应像素 ${exp.bgN}`), `背景摘要应含像素数：${summary}`);
assert.ok(summary.includes('背景均值 A='), `背景摘要应含双侧均值：${summary}`);
ok('背景摘要展示可用像素数与 A/B 背景均值');

// 5. 量测过程中改一次偏移：读数先撤下，再按新依据更新；旧结果不补回
const rowsBefore = measureRows;
// 同步触发 change 并在同一微任务之前检查 DOM：读数应已立即撤下（依据变化同步重渲染）
const withdrawn = await page.evaluate(() => {
  const dx = document.getElementById('dx');
  dx.value = '6';
  dx.dispatchEvent(new Event('change', { bubbles: true }));
  // change 监听器为同步执行，返回时撤下渲染应已完成
  const summary = document.querySelector('#measureSummary').textContent;
  const rows = [...document.querySelectorAll('#measureBody tr')].map(
    (tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent),
  );
  return {
    summarySampling: summary.includes('取样中'),
    rowsComputing: rows.some((r) => r[5] === '计算中…'),
    rowsBlank: rows.every((r) => r[2] === '—' && r[4] === '—'),
  };
});
assert.ok(withdrawn.summarySampling || withdrawn.rowsComputing, '改偏移后应立即进入取样/计算状态');
assert.ok(withdrawn.rowsBlank, '改偏移后旧读数应立即撤下（数值变 —）');
ok('改偏移后读数立即撤下并进入重算');

// 新偏移下的参照值（按实际落框坐标）
const ref6 = {};
for (const [name, r] of [['bg', bgMark], ['s1', s1Mark], ['s2', s2Mark]]) {
  ref6[name] = referencePaired(imA, imB, r.x, r.y, r.x + r.w, r.y + r.h, 6, DY);
}
const exp6 = {
  s1: {
    n: ref6.s1.n,
    diff: (ref6.s1.meanB - ref6.bg.meanB) - (ref6.s1.meanA - ref6.bg.meanA),
  },
};
await page.waitForFunction(
  () => [...document.querySelectorAll('#measureBody tr')].every((tr) => tr.lastChild.textContent !== '计算中…'),
  null, { timeout: 15000 },
);
measureRows = await readMeasureRows();
assert.equal(measureRows[0].n, exp6.s1.n, '新偏移下像素数按新配对更新');
assert.ok(approx1(Number(measureRows[0].diff), exp6.s1.diff), '新偏移下 B-A 按新依据更新');
assert.notEqual(measureRows[0].diff, rowsBefore[0].diff, '读数确实被新结果替换，旧结果未补回');
ok('改偏移后按新依据重新取样并更新读数（迟到旧结果未补回）');

// 6. 亮斑上限 12
// 当前已有 2 个亮斑，再连选 10 个（共 12 个）应成功；第 13 个标记尝试设亮斑应被拒
// 先再拖 11 个标记
for (let i = 0; i < 11; i += 1) {
  await ensureMark({ x: 10 + i * 8, y: 200, w: 4, h: 4 });
}
assert.equal(await page.locator('#marksBody tr').count(), 14, '共 14 个标记');
for (let i = 3; i <= 12; i += 1) {
  await setRole(i, '亮斑');
}
await page.waitForFunction(() => document.querySelectorAll('#measureBody tr').length === 12);
ok('亮斑框达到 12 个上限');
await setRole(13, '亮斑'); // 第 13 个
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('至多 12'),
  null, { timeout: 3000 },
);
assert.equal(await page.locator('#measureBody tr').count(), 12, '第 13 个亮斑被拒绝');
ok('超过 12 个亮斑框时拒绝并提示');

// 7. 背景框删除 -> 全部读数撤下
await page.locator('#marksBody tr').first().locator('button', { hasText: '删除' }).click();
await page.waitForFunction(() => document.querySelector('#measureSummary').textContent.includes('尚未选择背景框')
  || document.querySelector('#measureSummary').textContent.includes('请再选'));
const rowsAfterBgDel = await readMeasureRows();
assert.ok(rowsAfterBgDel.every((r) => r.vA === '—' && r.diff === '—'), '背景删除后所有读数撤下');
ok('背景框被删后撤下全部读数');

// 8. 无可用像素的亮斑单独提示：把一个亮斑拖到 A 片透明边（x<8），再设为亮斑
// 先恢复一个背景框（S1 标记仍在，且不是任何角色）
await setRole(s1Mark, '背景');
const transparentMark = await ensureMark({ x: 0, y: 40, w: 6, h: 6 }); // A 左 8px 全透明
await setRole(transparentMark, '亮斑');
await page.waitForFunction(
  () => [...document.querySelectorAll('#measureBody tr')].some((tr) => tr.lastChild.textContent.includes('无可用像素')),
  null, { timeout: 10000 },
);
const rowsNoPx = await readMeasureRows();
const bad = rowsNoPx.find((r) => r.note.includes('无可用像素'));
assert.ok(bad, '应有亮斑提示无可用像素');
assert.equal(bad.n, 0);
const goodOnes = rowsNoPx.filter((r) => r.note === '有效');
assert.ok(goodOnes.length >= 1, '其他亮斑读数不受影响');
ok('无可用像素的亮斑单独提示，其余框照常出数');

// 8b. 最长边 4096 上限：4097 被拒绝且旧片保留，4096 可正常载入
await page.setInputFiles('#fileA', fix('bad4097.png'));
await page.setInputFiles('#fileB', fix('measureB.png'));
await page.click('#btnLoad');
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('超过支持上限 4096'),
  null, { timeout: 5000 },
);
assert.ok((await page.locator('#marksBody tr').count()) > 0, '超限拒绝后旧片标记保留');
ok('最长边超过 4096 的 PNG 被拒绝并保留当前底片');

await page.setInputFiles('#fileA', fix('ok4096.png'));
await page.setInputFiles('#fileB', fix('measureB.png'));
await page.click('#btnLoad');
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('已切换到新片'),
  null, { timeout: 10000 },
);
const label = await page.locator('#plateNames').textContent();
assert.ok(label.includes('4096×8'), `4096 宽底片应正常载入：${label}`);
ok('最长边恰为 4096 的 PNG 可正常载入');
// 换回实测底片，供后续步骤使用
await page.setInputFiles('#fileA', fix('measureA.png'));
await page.setInputFiles('#fileB', fix('measureB.png'));
await page.click('#btnLoad');
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('已切换到新片'),
  null, { timeout: 10000 },
);

// 9. 换片失败保留当前底片与量测；换片成功清空选框与读数
// 当前是刚换回的实测底片且无标记，先建一组量测再验证失败保留
const keepBg = await ensureMark({ x: 40, y: 180, w: 20, h: 20 });
const keepSpot = await ensureMark({ x: 120, y: 100, w: 8, h: 8 });
await setRole(keepBg, '背景');
await setRole(keepSpot, '亮斑');
await page.waitForFunction(
  () => [...document.querySelectorAll('#measureBody tr')].every((tr) => tr.lastChild.textContent !== '计算中…'),
  null, { timeout: 10000 },
);

await page.setInputFiles('#fileA', fix('broken.png'));
await page.setInputFiles('#fileB', fix('broken.png'));
await page.click('#btnLoad');
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('读取失败'),
  null, { timeout: 5000 },
);
const marksKept = await page.locator('#marksBody tr').count();
assert.ok(marksKept > 0, '失败后标记保留');
const measureKept = await page.locator('#measureBody tr').count();
assert.ok(measureKept >= 1, '失败后量测选框保留');
ok('换片失败时继续量测当前底片（标记与读数保留）');

await page.setInputFiles('#fileA', fix('measureA.png'));
await page.setInputFiles('#fileB', fix('measureB.png'));
await page.click('#btnLoad');
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('已切换到新片'),
  null, { timeout: 10000 },
);
assert.equal(await page.locator('#marksBody tr').count(), 0, '换片成功后标记清空');
assert.equal(await page.locator('#measureBody tr').count(), 0, '换片成功后读数清空');
ok('换片成功后清空选框与全部读数');

await page.screenshot({ path: '/tmp/e2e-measure.png' });
console.log(`\n量测 e2e 全部通过（${passed} 项）`);
await browser.close();
