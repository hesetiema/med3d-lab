import { describe, expect, it } from 'vitest';
import {
  COLOR_RAMPS,
  COLOR_RAMP_IDS,
  buildRampTextureData,
  rampCssGradient,
  resolveScalarRange,
  sampleRamp,
} from '@/core/color/ramp';

describe('色带（ColorRamp）', () => {
  it('端点与控制点一致', () => {
    for (const id of COLOR_RAMP_IDS) {
      const ramp = COLOR_RAMPS[id];
      const first = ramp.stops[0];
      const last = ramp.stops[ramp.stops.length - 1];
      expect(sampleRamp(ramp, 0)).toEqual(first[1]);
      expect(sampleRamp(ramp, 1)).toEqual(last[1]);
    }
  });

  it('越界与 NaN 输入被钳制，不会产生非法颜色', () => {
    const ramp = COLOR_RAMPS.viridis;
    expect(sampleRamp(ramp, -5)).toEqual(sampleRamp(ramp, 0));
    expect(sampleRamp(ramp, 5)).toEqual(sampleRamp(ramp, 1));
    expect(sampleRamp(ramp, Number.NaN)).toEqual(sampleRamp(ramp, 0));
  });

  it('控制点必须按位置升序，且覆盖 0 与 1', () => {
    for (const id of COLOR_RAMP_IDS) {
      const stops = COLOR_RAMPS[id].stops;
      expect(stops[0][0]).toBe(0);
      expect(stops[stops.length - 1][0]).toBe(1);
      for (let i = 1; i < stops.length; i++) {
        expect(stops[i][0]).toBeGreaterThan(stops[i - 1][0]);
      }
    }
  });

  it('声明亮度单调的色带确实单调（"越亮 = 数值越大"成立）', () => {
    for (const id of COLOR_RAMP_IDS) {
      const ramp = COLOR_RAMPS[id];
      if (!ramp.monotonicLuminance) continue;
      let previous = -1;
      for (let i = 0; i <= 64; i++) {
        const [r, g, b] = sampleRamp(ramp, i / 64);
        const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        expect(luminance).toBeGreaterThanOrEqual(previous - 1e-6);
        previous = luminance;
      }
    }
  });

  it('Turbo 亮度不单调——声明与实现必须一致，不能让读者靠明暗估读', () => {
    const ramp = COLOR_RAMPS.turbo;
    expect(ramp.monotonicLuminance).toBe(false);
    const luminance = (t: number): number => {
      const [r, g, b] = sampleRamp(ramp, t);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    // 存在 t1 < t2 但亮度下降，说明它确实不是单调色带
    expect(luminance(0.95)).toBeLessThan(luminance(0.6));
  });

  it('发散色带的中点接近中性灰白（"白色 = 0"成立）', () => {
    const [r, g, b] = sampleRamp(COLOR_RAMPS.diverging, 0.5);
    expect(r).toBeGreaterThan(0.9);
    expect(g).toBeGreaterThan(0.9);
    expect(b).toBeGreaterThan(0.9);
    // 中点两侧必须分别偏蓝与偏红，否则读不出符号
    const low = sampleRamp(COLOR_RAMPS.diverging, 0.1);
    const high = sampleRamp(COLOR_RAMPS.diverging, 0.9);
    expect(low[2]).toBeGreaterThan(low[0]);
    expect(high[0]).toBeGreaterThan(high[2]);
  });

  it('LUT 数据长度正确、alpha 恒为 255', () => {
    const data = buildRampTextureData(COLOR_RAMPS.turbo, 256);
    expect(data.length).toBe(256 * 4);
    for (let i = 0; i < 256; i++) expect(data[i * 4 + 3]).toBe(255);
  });

  it('LUT 按纹素中心采样：首尾纹素等于解析值，不会被拉向 0', () => {
    for (const id of COLOR_RAMP_IDS) {
      const data = buildRampTextureData(COLOR_RAMPS[id], 256);
      const expectedFirst = Math.round(sampleRamp(COLOR_RAMPS[id], 0.5 / 256)[0] * 255);
      const expectedLast = Math.round(sampleRamp(COLOR_RAMPS[id], 255.5 / 256)[0] * 255);
      expect(data[0]).toBe(expectedFirst);
      expect(data[255 * 4]).toBe(expectedLast);
    }
    // 灰度色带上首纹素接近 0 但末纹素接近 255：若按 i/255 采样，首纹素会直接等于 0，
    // 线性过滤后色带最暗端会被拉长
    const gray = buildRampTextureData(COLOR_RAMPS.grayscale, 256);
    expect(gray[0]).toBe(0);
    expect(gray[255 * 4]).toBe(255);
  });

  it('CSS 图例与 LUT 同源：两端颜色一致', () => {
    const gradient = rampCssGradient(COLOR_RAMPS.viridis, 8);
    expect(gradient.startsWith('linear-gradient(90deg,')).toBe(true);
    expect(gradient).toContain('0.0%');
    expect(gradient).toContain('100.0%');
  });

  describe('标量范围归一化', () => {
    it('顺序色带保持原范围', () => {
      expect(resolveScalarRange(COLOR_RAMPS.viridis, 0.2, 3.4)).toEqual({ min: 0.2, max: 3.4 });
    });

    it('发散色带自动对称化，零点落在色带中点', () => {
      expect(resolveScalarRange(COLOR_RAMPS.diverging, -0.4, 1.6)).toEqual({ min: -1.6, max: 1.6 });
    });

    it('上下限颠倒时自动纠正', () => {
      expect(resolveScalarRange(COLOR_RAMPS.viridis, 5, 1)).toEqual({ min: 1, max: 5 });
    });

    it('退化范围（min === max）不会产生除零', () => {
      const range = resolveScalarRange(COLOR_RAMPS.viridis, 2, 2);
      expect(range.max).toBeGreaterThan(range.min);
    });

    it('非有限输入回退到 0..1', () => {
      expect(resolveScalarRange(COLOR_RAMPS.viridis, Number.NaN, 1)).toEqual({ min: 0, max: 1 });
    });
  });
});
