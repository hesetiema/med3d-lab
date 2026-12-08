import type { VolumeData } from './types';

export type TransferPresetId = 'bone' | 'angio' | 'soft' | 'mip';

export interface TransferStop {
  /** 归一化体素强度 [0, 1] */
  t: number;
  /** RGB [0, 255] */
  rgb: [number, number, number];
  /** 不透明度 [0, 1] */
  alpha: number;
}

export interface TransferPreset {
  id: TransferPresetId;
  label: string;
  mode: 'dvr' | 'mip';
  stops: TransferStop[];
}

export const TRANSFER_PRESETS: TransferPreset[] = [
  {
    id: 'bone',
    label: '骨骼',
    mode: 'dvr',
    stops: [
      { t: 0.0, rgb: [0, 0, 0], alpha: 0.0 },
      { t: 0.22, rgb: [60, 40, 35], alpha: 0.0 },
      { t: 0.36, rgb: [195, 165, 130], alpha: 0.16 },
      { t: 0.58, rgb: [235, 225, 205], alpha: 0.55 },
      { t: 1.0, rgb: [255, 252, 245], alpha: 0.92 },
    ],
  },
  {
    id: 'angio',
    label: '血管',
    mode: 'dvr',
    stops: [
      { t: 0.0, rgb: [0, 0, 0], alpha: 0.0 },
      { t: 0.25, rgb: [90, 20, 20], alpha: 0.0 },
      { t: 0.42, rgb: [210, 52, 42], alpha: 0.28 },
      { t: 0.68, rgb: [248, 168, 72], alpha: 0.68 },
      { t: 1.0, rgb: [255, 246, 210], alpha: 0.95 },
    ],
  },
  {
    id: 'soft',
    label: '软组织/脑',
    mode: 'dvr',
    stops: [
      { t: 0.0, rgb: [0, 0, 0], alpha: 0.0 },
      { t: 0.12, rgb: [45, 70, 95], alpha: 0.0 },
      { t: 0.28, rgb: [155, 185, 210], alpha: 0.14 },
      { t: 0.55, rgb: [222, 205, 188], alpha: 0.42 },
      { t: 1.0, rgb: [250, 248, 244], alpha: 0.85 },
    ],
  },
  {
    id: 'mip',
    label: 'MIP',
    mode: 'mip',
    stops: [
      { t: 0.0, rgb: [4, 10, 16], alpha: 0.0 },
      { t: 0.15, rgb: [20, 48, 66], alpha: 0.2 },
      { t: 0.55, rgb: [110, 215, 215], alpha: 0.8 },
      { t: 1.0, rgb: [255, 255, 255], alpha: 1.0 },
    ],
  },
];

export function findTransferPreset(id: TransferPresetId): TransferPreset {
  return TRANSFER_PRESETS.find((p) => p.id === id) ?? TRANSFER_PRESETS[0];
}

/**
 * 将传输函数控制点线性插值为 256×1 RGBA8 LUT（Uint8Array），供 1D/2D 纹理采样。
 */
export function buildTransferLut(presetId: TransferPresetId, size = 256): Uint8Array {
  const preset = findTransferPreset(presetId);
  const stops = preset.stops;
  const lut = new Uint8Array(size * 4);

  for (let i = 0; i < size; i++) {
    const t = size > 1 ? i / (size - 1) : 0;
    let lo = stops[0];
    let hi = stops[stops.length - 1];
    for (let s = 0; s < stops.length - 1; s++) {
      if (t >= stops[s].t && t <= stops[s + 1].t) {
        lo = stops[s];
        hi = stops[s + 1];
        break;
      }
    }
    const span = Math.max(hi.t - lo.t, 1e-6);
    const f = Math.max(0, Math.min(1, (t - lo.t) / span));
    const r = Math.round(lo.rgb[0] + (hi.rgb[0] - lo.rgb[0]) * f);
    const g = Math.round(lo.rgb[1] + (hi.rgb[1] - lo.rgb[1]) * f);
    const b = Math.round(lo.rgb[2] + (hi.rgb[2] - lo.rgb[2]) * f);
    const a = Math.round((lo.alpha + (hi.alpha - lo.alpha) * f) * 255);

    lut[i * 4] = r;
    lut[i * 4 + 1] = g;
    lut[i * 4 + 2] = b;
    lut[i * 4 + 3] = a;
  }

  return lut;
}

/**
 * 将任意标量类型体数据归一化到 Uint8Array（0..255），用于 WebGL2 RedFormat Data3DTexture 硬件三线性插值。
 */
export function normalizeVolumeToUint8(vol: VolumeData): Uint8Array {
  const src = vol.data;
  const out = new Uint8Array(src.length);
  const min = vol.min;
  const span = Math.max(vol.max - min, 1e-6);
  const scale = 255 / span;

  for (let i = 0; i < src.length; i++) {
    const v = (src[i] - min) * scale;
    out[i] = v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
  }
  return out;
}
