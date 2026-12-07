/**
 * 伪彩色带（ColorRamp / LUT）。
 *
 * 纯数据 + 纯函数，不依赖 three，因此 LUT 的生成与采样可以在 Node 里单测。
 * 引擎层只负责把 `buildRampTextureData` 的结果包成 DataTexture。
 *
 * 医疗语义约定：
 * - 标量是**有量纲**的（曲率 1/mm、厚度 mm、HU），色带只负责把数值映射成颜色，
 *   不改变数值本身。上下限由调用方给出，UI 必须同时显示数值与色带图例。
 * - 有符号量（平均曲率：凸为正、凹为负）用发散色带，零点必须是中性色，
 *   否则读者会把"平坦"误读成"某个极值"。
 * - 无符号量（厚度、HU）用单调亮度色带，保证"越亮 = 数值越大"这一直觉成立。
 */

export type ColorRampId = 'viridis' | 'turbo' | 'diverging' | 'grayscale';

export type Rgb = [number, number, number];

/** 控制点：位置 0..1 与该处的线性 sRGB 颜色（0..1） */
export type RampStop = [number, Rgb];

export interface ColorRampDefinition {
  id: ColorRampId;
  label: string;
  /** 适用的标量类型：sequential 单调，diverging 有符号 */
  kind: 'sequential' | 'diverging';
  /**
   * 亮度是否随 t 单调递增。
   *
   * 只有为 true 时"越亮 = 数值越大"这条直觉才成立，读者可以只凭明暗估读数量级；
   * 为 false 的色带（Turbo）必须配合图例读数，不能靠明暗判断。
   */
  monotonicLuminance: boolean;
  stops: RampStop[];
  /** 临床说明，UI 图例下方显示 */
  note: string;
}

function hex(value: string): Rgb {
  const v = value.replace('#', '');
  return [
    Number.parseInt(v.slice(0, 2), 16) / 255,
    Number.parseInt(v.slice(2, 4), 16) / 255,
    Number.parseInt(v.slice(4, 6), 16) / 255,
  ];
}

/**
 * 色带定义。
 *
 * viridis / turbo 的控制点取自公开色带的近似采样（足够做 LUT，视觉上单调），
 * 不追求与 matplotlib 逐位一致——医疗场景要的是"单调 + 色盲可辨"，不是复刻某个库。
 */
export const COLOR_RAMPS: Record<ColorRampId, ColorRampDefinition> = {
  viridis: {
    id: 'viridis',
    label: 'Viridis（亮度单调）',
    kind: 'sequential',
    monotonicLuminance: true,
    stops: [
      [0.0, hex('#440154')],
      [0.125, hex('#482878')],
      [0.25, hex('#3e4a89')],
      [0.375, hex('#31688e')],
      [0.5, hex('#26828e')],
      [0.625, hex('#1f9e89')],
      [0.75, hex('#35b779')],
      [0.875, hex('#6ece58')],
      [1.0, hex('#fde725')],
    ],
    note: '亮度单调递增，适合厚度、HU 等无符号量；色盲可辨，可只凭明暗估读数量级。',
  },
  turbo: {
    id: 'turbo',
    label: 'Turbo（高对比）',
    kind: 'sequential',
    monotonicLuminance: false,
    stops: [
      [0.0, hex('#30123b')],
      [0.125, hex('#4662d7')],
      [0.25, hex('#36aaf9')],
      [0.375, hex('#1ae4b6')],
      [0.5, hex('#72fe5e')],
      [0.625, hex('#c8ef34')],
      [0.75, hex('#faba39')],
      [0.875, hex('#e4460a')],
      [1.0, hex('#7a0403')],
    ],
    note: '动态范围最大、适合定位极值；但亮度不单调（黄绿最亮、两端偏暗），不能靠明暗估读大小，必须对照图例。',
  },
  diverging: {
    id: 'diverging',
    label: '冷暖发散（有符号）',
    kind: 'diverging',
    monotonicLuminance: false,
    stops: [
      [0.0, hex('#2166ac')],
      [0.25, hex('#67a9cf')],
      [0.5, hex('#f7f7f7')],
      [0.75, hex('#ef8a62')],
      [1.0, hex('#b2182b')],
    ],
    note: '零点为中性白：凹（负）偏蓝、凸（正）偏红，用于平均曲率等有符号量。',
  },
  grayscale: {
    id: 'grayscale',
    label: '灰度（对照）',
    kind: 'sequential',
    monotonicLuminance: true,
    stops: [
      [0.0, hex('#000000')],
      [1.0, hex('#ffffff')],
    ],
    note: '仅用于与伪彩对照，确认伪彩没有引入额外的视觉结构。',
  },
};

export const COLOR_RAMP_IDS = Object.keys(COLOR_RAMPS) as ColorRampId[];

/** 在控制点之间线性插值，返回 0..1 的线性 sRGB */
export function sampleRamp(ramp: ColorRampDefinition, t: number): Rgb {
  const clamped = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0;
  const stops = ramp.stops;
  if (clamped <= stops[0][0]) return [...stops[0][1]] as Rgb;
  const last = stops[stops.length - 1];
  if (clamped >= last[0]) return [...last[1]] as Rgb;

  for (let i = 0; i + 1 < stops.length; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (clamped < t0 || clamped > t1) continue;
    const span = t1 - t0;
    const k = span > 0 ? (clamped - t0) / span : 0;
    return [
      c0[0] + (c1[0] - c0[0]) * k,
      c0[1] + (c1[1] - c0[1]) * k,
      c0[2] + (c1[2] - c0[2]) * k,
    ];
  }
  return [...last[1]] as Rgb;
}

/**
 * 生成 1D LUT 的 RGBA8 数据（size × 1 × 4）。
 *
 * 采样点取在纹素中心（(i + 0.5) / size），与 GPU 线性过滤的行为一致，
 * 否则首尾两端会被拉向 0，使色带两端的颜色偏暗。
 */
export function buildRampTextureData(ramp: ColorRampDefinition, size = 256): Uint8Array {
  const data = new Uint8Array(size * 4);
  for (let i = 0; i < size; i++) {
    const [r, g, b] = sampleRamp(ramp, (i + 0.5) / size);
    data[i * 4] = Math.round(Math.min(1, Math.max(0, r)) * 255);
    data[i * 4 + 1] = Math.round(Math.min(1, Math.max(0, g)) * 255);
    data[i * 4 + 2] = Math.round(Math.min(1, Math.max(0, b)) * 255);
    data[i * 4 + 3] = 255;
  }
  return data;
}

/** 生成 CSS 线性渐变字符串，供 UI 图例使用；与 LUT 用同一套控制点，颜色不会对不上 */
export function rampCssGradient(ramp: ColorRampDefinition, steps = 24): string {
  const parts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const [r, g, b] = sampleRamp(ramp, t);
    const css = `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
    parts.push(`${css} ${(t * 100).toFixed(1)}%`);
  }
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

/**
 * 把标量归一化到 0..1。
 *
 * 发散色带要求上下限对称（min = -max），否则零点会落在色带中间偏左/偏右，
 * "白色 = 0" 的约定就失效了。这里在需要时自动对称化，并把实际采用的上下限返回给调用方，
 * 让 UI 显示的范围与着色器里用的范围永远一致。
 */
export function resolveScalarRange(
  ramp: ColorRampDefinition,
  min: number,
  max: number,
): { min: number; max: number } {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1 };
  if (max < min) return { min: max, max: min };
  if (max === min) return { min, max: min + 1e-6 };
  if (ramp.kind === 'diverging') {
    const extent = Math.max(Math.abs(min), Math.abs(max));
    return { min: -extent, max: extent };
  }
  return { min, max };
}
