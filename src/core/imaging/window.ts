/**
 * 窗宽窗位（Window Width / Window Center）。
 *
 * 与 vtk.js 的 `vtkWindowLevelLookupTable` 等价，但只做灰度映射：
 * 医疗阅片默认用灰阶，伪彩会掩盖密度差异，因此不做 LUT 调色。
 * 公式按 DICOM PS3.3 C.11.2.1.2 的线性 VOI LUT：
 *
 *   t = (v - (c - 0.5)) / (w - 1) + 0.5
 *
 * 其中 t 截断到 [0,1]，再乘 255 得到显示灰度。
 */
import type { WindowLevel } from './types';

export interface WindowPreset extends WindowLevel {
  id: string;
  label: string;
  note: string;
}

/** 常用 CT 窗，数值取自临床习惯用法 */
export const CT_WINDOW_PRESETS: WindowPreset[] = [
  { id: 'bone', label: '骨窗', center: 400, width: 1800, note: '皮质骨与内固定' },
  { id: 'soft', label: '软组织', center: 40, width: 400, note: '肌肉、脏器' },
  { id: 'brain', label: '脑窗', center: 40, width: 80, note: '脑实质对比' },
  { id: 'vessel', label: '血管', center: 250, width: 600, note: 'CTA 增强血管' },
  { id: 'lung', label: '肺窗', center: -600, width: 1500, note: '肺野与气胸' },
];

/** 把物理值映射到 0..1 的显示亮度 */
export function windowToUnit(value: number, wl: WindowLevel): number {
  const width = Math.max(1, wl.width);
  const lower = wl.center - 0.5 - (width - 1) / 2;
  const upper = wl.center - 0.5 + (width - 1) / 2;
  if (value <= lower) return 0;
  if (value >= upper) return 1;
  return (value - lower) / (upper - lower);
}

/** 一维切片 → RGBA。out 长度必须是 values.length * 4 */
export function sliceToRGBA(
  values: Float32Array,
  out: Uint8ClampedArray,
  wl: WindowLevel,
  invert = false,
): void {
  const width = Math.max(1, wl.width);
  const lower = wl.center - 0.5 - (width - 1) / 2;
  const upper = wl.center - 0.5 + (width - 1) / 2;
  const scale = 255 / (upper - lower);
  for (let i = 0, p = 0; i < values.length; i++, p += 4) {
    let v = (values[i] - lower) * scale;
    if (v < 0) v = 0;
    else if (v > 255) v = 255;
    if (invert) v = 255 - v;
    out[p] = v;
    out[p + 1] = v;
    out[p + 2] = v;
    out[p + 3] = 255;
  }
}

/**
 * 用直方图分位数估计窗宽窗位。
 * 直接取 min/max 会被金属伪影或空气拉爆对比度，因此裁掉两端各 2%。
 */
export function estimateWindow(
  values: ArrayLike<number>,
  min: number,
  max: number,
  lowRatio = 0.02,
  highRatio = 0.98,
): WindowLevel {
  if (!(max > min)) return { center: min, width: 1 };

  const bins = 512;
  const hist = new Uint32Array(bins);
  const span = max - min;
  // 大体积下无需逐点统计，抽样即可，误差远小于分位数的粒度
  const stride = Math.max(1, Math.floor(values.length / 300000));
  let counted = 0;
  for (let i = 0; i < values.length; i += stride) {
    let b = Math.floor(((values[i] - min) / span) * bins);
    if (b < 0) b = 0;
    else if (b >= bins) b = bins - 1;
    hist[b] += 1;
    counted += 1;
  }

  const pick = (ratio: number): number => {
    const target = counted * ratio;
    let acc = 0;
    for (let b = 0; b < bins; b++) {
      acc += hist[b];
      if (acc >= target) return min + ((b + 0.5) / bins) * span;
    }
    return max;
  };

  const lo = pick(lowRatio);
  const hi = pick(highRatio);
  const center = (lo + hi) / 2;
  const width = Math.max(1, hi - lo);
  return { center: Math.round(center), width: Math.round(width) };
}
