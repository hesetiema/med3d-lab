/**
 * 体素值直方图相关工具：Otsu 阈值与分位数。
 *
 * 影像导入后需要给出一个"看起来合理"的默认阈值，否则用户面对
 * 0～1128 的 HU 区间无从下手。这里不猜固定数字，而是从数据本身求：
 *
 * - **Otsu 大津法**：把直方图分成两类，使类间方差最大。
 *   CT 里天然是"空气/软组织"两类，因此 Otsu 出来的值几乎正好是人体轮廓边界。
 * - **分位数**：用于高密度结构（骨、增强血管），取 P99.4 一类的尾部。
 *
 * 与 vtk.js 的关系：vtkImageMarchingCubes 只接受固定 isovalue，
 * 阈值怎么来由调用方决定；这里补上的正是"从数据求阈值"的一步。
 */

/** 采样后统计直方图；大体积逐点统计没有必要，抽样 30 万点误差已足够 */
export function histogram(
  values: ArrayLike<number>,
  min: number,
  max: number,
  bins = 256,
): { bins: Uint32Array; total: number } {
  const hist = new Uint32Array(bins);
  if (!(max > min)) return { bins: hist, total: 0 };
  const span = max - min;
  const stride = Math.max(1, Math.floor(values.length / 300000));
  let total = 0;
  for (let i = 0; i < values.length; i += stride) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    let b = Math.floor(((v - min) / span) * bins);
    if (b < 0) b = 0;
    else if (b >= bins) b = bins - 1;
    hist[b] += 1;
    total += 1;
  }
  return { bins: hist, total };
}

/** 分位数：返回使累计占比首次达到 ratio 的体素值 */
export function percentile(
  values: ArrayLike<number>,
  ratio: number,
  min: number,
  max: number,
  bins = 512,
): number {
  if (!(max > min)) return min;
  const { bins: hist, total } = histogram(values, min, max, bins);
  if (total === 0) return min;
  const target = total * Math.min(1, Math.max(0, ratio));
  let acc = 0;
  for (let b = 0; b < bins; b++) {
    acc += hist[b];
    if (acc >= target) return min + ((b + 0.5) / bins) * (max - min);
  }
  return max;
}

/** Otsu 阈值；数据近乎单峰时退回 60% 分位，避免返回一个无意义的边界值 */
export function otsuThreshold(
  values: ArrayLike<number>,
  min: number,
  max: number,
  bins = 256,
): number {
  if (!(max > min)) return min;
  const { bins: hist, total } = histogram(values, min, max, bins);
  if (total === 0) return min;

  let sum = 0;
  for (let i = 0; i < bins; i++) sum += i * hist[i];

  let sumB = 0;
  let wB = 0;
  let best = 0;
  let bestVariance = -1;
  for (let i = 0; i < bins; i++) {
    wB += hist[i];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVariance) {
      bestVariance = between;
      best = i;
    }
  }

  // 类间方差退化说明直方图近似单峰，Otsu 结果不可信
  if (bestVariance <= 0) return min + (max - min) * 0.6;
  return min + ((best + 1) / bins) * (max - min);
}
