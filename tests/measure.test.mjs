// measure.js 的单元测试：node tests/measure.test.mjs
import assert from 'node:assert/strict';
import {
  MAX_SPOTS,
  MAX_SIDE,
  StaleError,
  markToARectInt,
  intersectInt,
  rectMean,
  pairedMean,
  computeMeasurement,
  computeMeasurementAsync,
  fmt,
} from '../src/measure.js';

// 构造伪 ImageData：fill(x, y) -> [r,g,b,a]
function makeImage(w, h, fill) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const v = fill(x, y);
      const i = (y * w + x) * 4;
      data[i] = v[0];
      data[i + 1] = v[1];
      data[i + 2] = v[2];
      data[i + 3] = v[3];
    }
  }
  return { width: w, height: h, data };
}
const gray = (g, a = 255) => [g, g, g, a];

// --- 常量 ---
assert.equal(MAX_SPOTS, 12, '亮斑上限 12');
assert.equal(MAX_SIDE, 4096, '最长边支持 4096');

// --- markToARectInt：A/B 标记换算到 A 坐标 ---
assert.deepEqual(
  markToARectInt({ id: 1, plate: 'A', x: 10, y: 20, w: 5, h: 6 }, 13, -8),
  { x0: 10, y0: 20, x1: 15, y1: 26 },
  'A 标记坐标不变',
);
assert.deepEqual(
  markToARectInt({ id: 2, plate: 'B', x: 10, y: 20, w: 5, h: 6 }, 13, -8),
  { x0: 23, y0: 12, x1: 28, y1: 18 },
  'B 标记加偏移',
);

// --- intersectInt ---
assert.deepEqual(
  intersectInt({ x0: 0, y0: 0, x1: 10, y1: 10 }, { x0: 5, y0: 6, x1: 20, y1: 20 }),
  { x0: 5, y0: 6, x1: 10, y1: 10 },
  '整数矩形求交',
);
assert.equal(intersectInt({ x0: 0, y0: 0, x1: 5, y1: 5 }, { x1: 5, y1: 5, x0: 5, y0: 0 }), null, '边线相接为空集');

// --- rectMean：灰度取 RGB 均值、跳过透明与越界 ---
{
  const im = makeImage(4, 4, (x, y) => {
    if (x === 0 && y === 0) return [10, 20, 30, 255];      // 灰度 20
    if (x === 1 && y === 0) return gray(40, 128);           // 非完全不透明，跳过
    if (x === 2 && y === 0) return [0, 0, 0, 0];            // 全透明，跳过
    return gray(100);
  });
  const r = rectMean(im, 0, 0, 3, 1);
  assert.equal(r.n, 1, '只统计完全不透明像素');
  assert.ok(Math.abs(r.mean - 20) < 1e-9, 'RGB 三通道均值');
  const r2 = rectMean(im, -5, -5, 0, 0);
  assert.equal(r2.n, 0, '完全越界 n=0');
  assert.equal(r2.mean, null, '无像素 mean=null');
  const r3 = rectMean(im, 2, 0, 99, 99);
  // 裁剪到 (2,0)-(4,4)：共 8 像素，其中 (2,0) 透明，其余 7 个不透明
  assert.equal(r3.n, 7, '部分越界只统计图内且不透明的像素');
}

// --- pairedMean：按偏移配对、两边都不透明才计入 ---
{
  // A: 4x4，B: 4x4，dx=1, dy=0；A(1,0) 对应 B(0,0)
  const imA = makeImage(4, 4, (x, y) => gray(10 * x + y));
  const imB = makeImage(4, 4, () => gray(50));
  // A 坐标矩形 (1,0)-(4,2)：A 列 1..3，对应 B 列 0..2
  const r = pairedMean(imA, imB, { x0: 1, y0: 0, x1: 4, y1: 2 }, 1, 0);
  assert.equal(r.n, 6, '配对像素数（3 列 × 2 行）');
  assert.ok(Math.abs(r.meanB - 50) < 1e-9, 'B 侧均值 50');
  // A 侧灰度：列 1,2,3 × 行 0,1 => 10,20,30,11,21,31 均值 20.5
  assert.ok(Math.abs(r.meanA - 20.5) < 1e-9, 'A 侧配对均值');

  // 含透明：B(0,0) 透明 -> A(1,0) 这对被剔除
  const imB2 = makeImage(4, 4, (x, y) => (x === 0 && y === 0 ? [0, 0, 0, 0] : gray(50)));
  const r2 = pairedMean(imA, imB2, { x0: 1, y0: 0, x1: 4, y1: 2 }, 1, 0);
  assert.equal(r2.n, 5, '任一侧透明即剔除该对');

  // 超出 B 范围的 A 列被跳过
  const r3 = pairedMean(imA, imB, { x0: 0, y0: 0, x1: 4, y1: 1 }, 1, 0);
  assert.equal(r3.n, 3, 'A 列 0 对应 B 列 -1，跳过；剩 3 对');
}

// --- computeMeasurement：背景扣除与 B-A 差值 ---
{
  // 两片均 10x10 不透明：A 背景 20、亮斑区 80；B 背景 30、亮斑区 60
  const imA = makeImage(10, 10, (x, y) => (x >= 4 && x <= 5 && y >= 4 && y <= 5 ? gray(80) : gray(20)));
  const imB = makeImage(10, 10, (x, y) => (x >= 4 && x <= 5 && y >= 4 && y <= 5 ? gray(60) : gray(30)));
  const bg = { id: 1, plate: 'A', x: 0, y: 0, w: 3, h: 3 };
  const spot = { id: 2, plate: 'A', x: 4, y: 4, w: 2, h: 2 };
  const r = computeMeasurement(imA, imB, [spot], bg, 0, 0);
  assert.equal(r.background.valid, true);
  assert.equal(r.background.n, 9, '背景 9 像素');
  assert.equal(r.spots[0].n, 4, '亮斑 4 像素');
  assert.ok(Math.abs(r.spots[0].valueA - 60) < 1e-9, 'A 亮斑减背景 = 80-20');
  assert.ok(Math.abs(r.spots[0].valueB - 30) < 1e-9, 'B 亮斑减背景 = 60-30');
  assert.ok(Math.abs(r.spots[0].diff - (-30)) < 1e-9, 'B-A = -30');
  assert.equal(r.spots[0].valid, true);
}

// --- 背景框无可用像素：撤下全部读数，亮斑仍给像素数与提示 ---
{
  const imA = makeImage(4, 4, () => gray(100));
  const imB = makeImage(4, 4, (x, y) => (x === 0 && y === 0 ? [0, 0, 0, 0] : gray(100)));
  const bg = { id: 1, plate: 'A', x: 0, y: 0, w: 1, h: 1 }; // 对应 B(0,0) 透明
  const spot = { id: 2, plate: 'A', x: 1, y: 1, w: 2, h: 2 };
  const r = computeMeasurement(imA, imB, [spot], bg, 0, 0);
  assert.equal(r.background.valid, false, '背景无可用像素');
  assert.equal(r.spots[0].valid, false, '亮斑读数撤下');
  assert.equal(r.spots[0].n, 4, '亮斑像素数仍给出');
  assert.equal(r.spots[0].valueA, null);
  assert.match(r.spots[0].note, /背景/, '提示背景原因');

  // 没有背景框时同样撤下
  const r2 = computeMeasurement(imA, imB, [spot], null, 0, 0);
  assert.equal(r2.background, null);
  assert.equal(r2.spots[0].valid, false);
  assert.equal(r2.spots[0].valueA, null);
  assert.match(r2.spots[0].note, /背景框/);
}

// --- 亮斑自身无可用像素：单独提示，不影响其他框 ---
{
  const imA = makeImage(4, 4, (x, y) => (x === 3 && y === 3 ? [0, 0, 0, 0] : gray(100)));
  const imB = makeImage(4, 4, (x, y) => (x === 3 && y === 3 ? [0, 0, 0, 0] : gray(120)));
  const bg = { id: 1, plate: 'A', x: 0, y: 0, w: 2, h: 2 };
  const bad = { id: 2, plate: 'A', x: 3, y: 3, w: 1, h: 1 };
  const good = { id: 3, plate: 'A', x: 0, y: 2, w: 2, h: 2 };
  const r = computeMeasurement(imA, imB, [bad, good], bg, 0, 0);
  assert.equal(r.spots[0].valid, false, '无像素亮斑无效');
  assert.equal(r.spots[0].n, 0);
  assert.match(r.spots[0].note, /无可用像素/);
  assert.equal(r.spots[1].valid, true, '同批其他亮斑照常出数');
}

// --- B 片标记：取样矩形随偏移平移，配对口径不变 ---
{
  const imA = makeImage(6, 6, () => gray(40));
  const imB = makeImage(6, 6, () => gray(70));
  const bgA = { id: 1, plate: 'A', x: 0, y: 0, w: 2, h: 2 };
  const spotB = { id: 2, plate: 'B', x: 0, y: 0, w: 2, h: 2 }; // A 坐标 (2,0)-(4,2)
  const r = computeMeasurement(imA, imB, [spotB], bgA, 2, 0);
  assert.deepEqual(r.spots[0].rect, { x0: 2, y0: 0, x1: 4, y1: 2 });
  assert.equal(r.spots[0].n, 4);
  assert.ok(Math.abs(r.spots[0].valueA - 0) < 1e-9, 'A 亮斑与 A 背景同为 40');
  assert.ok(Math.abs(r.spots[0].valueB - 0) < 1e-9, 'B 亮斑与 B 背景同为 70');
  assert.ok(Math.abs(r.spots[0].diff - 0) < 1e-9, 'B-A 差值为 0');
}

// --- 异步版：结果与同步版一致；依据过期抛 StaleError，旧结果不补回 ---
{
  const imA = makeImage(600, 600, () => gray(40));
  const imB = makeImage(600, 600, () => gray(55));
  const bg = { id: 1, plate: 'A', x: 0, y: 0, w: 600, h: 600 };
  const spot = { id: 2, plate: 'A', x: 100, y: 100, w: 400, h: 400 };
  const sync = computeMeasurement(imA, imB, [spot], bg, 0, 0);
  const asyncR = await computeMeasurementAsync(imA, imB, [spot], bg, 0, 0, () => false);
  assert.equal(asyncR.spots[0].n, sync.spots[0].n);
  assert.ok(Math.abs(asyncR.spots[0].diff - sync.spots[0].diff) < 1e-9, '同步/异步结果一致');

  let flipped = false;
  const isStale = () => {
    // 第一次检查返回 false，之后恒为 true（模拟计算途中改了偏移）
    if (!flipped) { flipped = true; return false; }
    return true;
  };
  await assert.rejects(
    () => computeMeasurementAsync(imA, imB, [spot], bg, 0, 0, isStale),
    StaleError,
    '依据过期抛 StaleError',
  );
}

// --- fmt ---
assert.equal(fmt(null), '—');
assert.equal(fmt(12.345), '12.3');
assert.equal(fmt(-3.05), '-3.0');

console.log('measure 单元测试全部通过');
