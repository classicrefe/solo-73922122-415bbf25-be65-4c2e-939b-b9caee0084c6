// 亮斑-背景差值量测（纯计算，不依赖 DOM，可在 Node 中单独测试）。
//
// 约定与 geom.js 一致：
// - 偏移 (dx, dy)：B 的像素 (0,0) 对齐到 A 坐标 (dx, dy)，
//   即 A 坐标 (ax, ay) 对应 B 坐标 (ax - dx, ay - dy)。
// - 标记 mark = { id, plate:'A'|'B', x, y, w, h }，坐标为所属底片原片整数像素。
//
// 量测口径：
// - 亮斑框与背景框都先换算到 A 坐标系，再按当前偏移在两张原片上配对取样；
// - 只统计两边都在各自图内、且 alpha 均为 255（完全不透明）的对应像素；
// - 单像素灰度 = (R + G + B) / 3；框灰度 = 可用像素灰度的算术平均；
// - 每框输出 A、B 各自（框平均灰度 − 同片背景平均灰度），再给 B − A。

export const MAX_SPOTS = 12;
export const MAX_SIDE = 4096; // 支持的最长边（像素）

/** 标记（原片坐标）换算到 A 坐标系的整数矩形。 */
export function markToARectInt(mark, dx, dy) {
  const ox = mark.plate === 'B' ? dx : 0;
  const oy = mark.plate === 'B' ? dy : 0;
  return {
    x0: mark.x + ox,
    y0: mark.y + oy,
    x1: mark.x + mark.w + ox,
    y1: mark.y + mark.h + oy,
  };
}

/** 两整数矩形求交，空集返回 null。 */
export function intersectInt(r, s) {
  const x0 = Math.max(r.x0, s.x0);
  const y0 = Math.max(r.y0, s.y0);
  const x1 = Math.min(r.x1, s.x1);
  const y1 = Math.min(r.y1, s.y1);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1 };
}

/**
 * 在一张底片的 ImageData 上统计矩形（原片坐标）内完全不透明像素的灰度均值。
 * 返回 { n, mean }；矩形越界部分跳过，无可用像素时 n=0、mean=null。
 */
export function rectMean(im, x0, y0, x1, y1) {
  const cx0 = Math.max(0, x0);
  const cy0 = Math.max(0, y0);
  const cx1 = Math.min(im.width, x1);
  const cy1 = Math.min(im.height, y1);
  if (cx1 <= cx0 || cy1 <= cy0) return { n: 0, mean: null };
  const d = im.data;
  let sum = 0;
  let n = 0;
  for (let y = cy0; y < cy1; y += 1) {
    for (let x = cx0; x < cx1; x += 1) {
      const i = (y * im.width + x) * 4;
      if (d[i + 3] === 255) {
        sum += (d[i] + d[i + 1] + d[i + 2]) / 3;
        n += 1;
      }
    }
  }
  return { n, mean: n ? sum / n : null };
}

/**
 * 按当前偏移对两张底片配对取样：只统计两边都在图内且完全不透明的对应像素。
 * rect 为 A 坐标系整数矩形。
 */
export function pairedMean(imA, imB, rect, dx, dy) {
  const a0x = Math.max(0, rect.x0);
  const a0y = Math.max(0, rect.y0);
  const a1x = Math.min(imA.width, rect.x1);
  const a1y = Math.min(imA.height, rect.y1);
  if (a1x <= a0x || a1y <= a0y) return { n: 0, meanA: null, meanB: null };
  const da = imA.data;
  const db = imB.data;
  let sumA = 0;
  let sumB = 0;
  let n = 0;
  for (let ay = a0y; ay < a1y; ay += 1) {
    const by = ay - dy;
    if (by < 0 || by >= imB.height) continue;
    for (let ax = a0x; ax < a1x; ax += 1) {
      const bx = ax - dx;
      if (bx < 0 || bx >= imB.width) continue;
      const ia = (ay * imA.width + ax) * 4;
      const ib = (by * imB.width + bx) * 4;
      if (da[ia + 3] !== 255 || db[ib + 3] !== 255) continue;
      sumA += (da[ia] + da[ia + 1] + da[ia + 2]) / 3;
      sumB += (db[ib] + db[ib + 1] + db[ib + 2]) / 3;
      n += 1;
    }
  }
  return {
    n,
    meanA: n ? sumA / n : null,
    meanB: n ? sumB / n : null,
  };
}

/** 保留一位小数（灰度/差值展示用）。 */
export function fmt(v) {
  return v === null || v === undefined ? '—' : v.toFixed(1);
}

/** 依据已过期：计算途中依据变化时抛出，迟到的旧结果不得补回。 */
export class StaleError extends Error {
  constructor() {
    super('measurement basis changed');
    this.name = 'StaleError';
  }
}

const YIELD_PIXELS = 262144; // 每处理约 25 万像素让出一次事件循环
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * pairedMean 的异步分块版本：周期性让出主线程，保证量测期间闪视/改偏移/改选不卡顿。
 * isStale() 返回 true 时立即抛 StaleError（已完成的部分结果一并作废）。
 */
export async function pairedMeanAsync(imA, imB, rect, dx, dy, isStale) {
  const a0x = Math.max(0, rect.x0);
  const a0y = Math.max(0, rect.y0);
  const a1x = Math.min(imA.width, rect.x1);
  const a1y = Math.min(imA.height, rect.y1);
  if (a1x <= a0x || a1y <= a0y) return { n: 0, meanA: null, meanB: null };
  const da = imA.data;
  const db = imB.data;
  let sumA = 0;
  let sumB = 0;
  let n = 0;
  let sinceYield = 0;
  for (let ay = a0y; ay < a1y; ay += 1) {
    const by = ay - dy;
    if (by >= 0 && by < imB.height) {
      for (let ax = a0x; ax < a1x; ax += 1) {
        const bx = ax - dx;
        if (bx < 0 || bx >= imB.width) continue;
        const ia = (ay * imA.width + ax) * 4;
        const ib = (by * imB.width + bx) * 4;
        if (da[ia + 3] === 255 && db[ib + 3] === 255) {
          sumA += (da[ia] + da[ia + 1] + da[ia + 2]) / 3;
          sumB += (db[ib] + db[ib + 1] + db[ib + 2]) / 3;
          n += 1;
        }
      }
    }
    sinceYield += a1x - a0x;
    if (sinceYield >= YIELD_PIXELS) {
      await tick();
      if (isStale()) throw new StaleError();
      sinceYield = 0;
    }
  }
  return {
    n,
    meanA: n ? sumA / n : null,
    meanB: n ? sumB / n : null,
  };
}

/**
 * computeMeasurement 的异步分块版本（界面实际使用）。
 * 每个框之间、每个框的若干行之间都会让出事件循环并检查依据是否过期。
 */
export async function computeMeasurementAsync(imA, imB, spots, bg, dx, dy, isStale) {
  const result = { background: null, spots: [] };
  if (!imA || !imB) return result;

  if (bg) {
    const br = markToARectInt(bg, dx, dy);
    const b = await pairedMeanAsync(imA, imB, br, dx, dy, isStale);
    result.background = {
      markId: bg.id,
      rect: br,
      n: b.n,
      meanA: b.meanA,
      meanB: b.meanB,
      valid: b.n > 0,
    };
  }

  const bgOK = result.background && result.background.valid;
  for (const m of spots) {
    if (isStale()) throw new StaleError();
    const sr = markToARectInt(m, dx, dy);
    const s = await pairedMeanAsync(imA, imB, sr, dx, dy, isStale);
    let valueA = null;
    let valueB = null;
    let diff = null;
    let note = '';
    if (s.n === 0) {
      note = '无可用像素（两边均在图内且完全不透明的对应像素为 0）';
    } else if (!bgOK) {
      note = bg ? '背景框无可用像素，读数已撤下' : '未选择背景框，读数已撤下';
    } else {
      valueA = s.meanA - result.background.meanA;
      valueB = s.meanB - result.background.meanB;
      diff = valueB - valueA;
    }
    result.spots.push({
      markId: m.id,
      plate: m.plate,
      rect: sr,
      n: s.n,
      meanA: s.meanA,
      meanB: s.meanB,
      valueA,
      valueB,
      diff,
      valid: !!(s.n > 0 && bgOK),
      note,
    });
  }
  return result;
}

/**
 * 计算一次完整量测（同步版本，供单元测试与小尺寸数据使用）。
 * @param imA {{width:number,height:number,data:Uint8ClampedArray}} A 片 ImageData
 * @param imB 同上，B 片
 * @param spots 亮斑标记数组（至多 MAX_SPOTS 条）
 * @param bg 背景框标记或 null
 * @param dx,dy 当前整数偏移
 * @returns {{background:object, spots:object[]}}
 */
export function computeMeasurement(imA, imB, spots, bg, dx, dy) {
  const result = { background: null, spots: [] };
  if (!imA || !imB) return result;

  if (bg) {
    const br = markToARectInt(bg, dx, dy);
    const b = pairedMean(imA, imB, br, dx, dy);
    result.background = {
      markId: bg.id,
      rect: br,
      n: b.n,
      meanA: b.meanA,
      meanB: b.meanB,
      valid: b.n > 0,
    };
  }

  const bgOK = result.background && result.background.valid;
  for (const m of spots) {
    const sr = markToARectInt(m, dx, dy);
    const s = pairedMean(imA, imB, sr, dx, dy);
    let valueA = null;
    let valueB = null;
    let diff = null;
    let note = '';
    if (s.n === 0) {
      note = '无可用像素（两边均在图内且完全不透明的对应像素为 0）';
    } else if (!bgOK) {
      note = '背景框缺失或无可用像素，读数已撤下';
    } else {
      valueA = s.meanA - result.background.meanA;
      valueB = s.meanB - result.background.meanB;
      diff = valueB - valueA;
    }
    result.spots.push({
      markId: m.id,
      plate: m.plate,
      rect: sr,
      n: s.n,
      meanA: s.meanA,
      meanB: s.meanB,
      valueA,
      valueB,
      diff,
      valid: !!(s.n > 0 && bgOK),
      note,
    });
  }
  return result;
}
