/**
 * 标量场统计：伪彩图例与数值面板共用。
 *
 * 统计时必须忽略无效值（未命中的厚度、退化顶点的曲率），
 * 否则一个 NaN 会把整条 min/max/mean 链污染成 NaN，UI 上表现为"图例消失"。
 */
export interface FieldStats {
  min: number;
  max: number;
  mean: number;
  /** 参与统计的有效值数量 */
  valid: number;
  /** 无效值数量 */
  invalid: number;
}

export function computeFieldStats(values: ArrayLike<number>, valid?: Uint8Array): FieldStats {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let sum = 0;
  let count = 0;
  let invalid = 0;

  for (let i = 0; i < values.length; i++) {
    const usable = valid ? valid[i] === 1 : Number.isFinite(values[i]);
    const v = values[i];
    if (!usable || !Number.isFinite(v)) {
      invalid += 1;
      continue;
    }
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    count += 1;
  }

  if (count === 0) return { min: 0, max: 0, mean: 0, valid: 0, invalid };
  return { min, max, mean: sum / count, valid: count, invalid };
}
