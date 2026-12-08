import { describe, expect, it } from 'vitest';
import {
  TRANSFER_PRESETS,
  buildTransferLut,
  normalizeVolumeToUint8,
} from '@/core/imaging/transferFunction';
import type { VolumeData } from '@/core/imaging/types';

describe('transferFunction & volume normalization', () => {
  it('全部传输函数预设生成 256×4 合法 RGBA8 LUT 且首端透明、末端高不透明', () => {
    for (const preset of TRANSFER_PRESETS) {
      const lut = buildTransferLut(preset.id, 256);
      expect(lut.length).toBe(256 * 4);
      expect(lut[3]).toBe(0);
      expect(lut[255 * 4 + 3]).toBeGreaterThan(200);
    }
  });

  it('体数据归一化到 Uint8Array 完整覆盖 0..255 且不越界', () => {
    const vol = {
      data: new Int16Array([-1000, 0, 500, 1000]),
      min: -1000,
      max: 1000,
    } as unknown as VolumeData;
    const u8 = normalizeVolumeToUint8(vol);
    expect(Array.from(u8)).toEqual([0, 128, 191, 255]);
  });
});
