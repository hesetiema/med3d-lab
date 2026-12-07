import { describe, expect, it } from 'vitest';
import {
  LOD_DISTANCE_STEPS,
  defaultLodRatios,
  lodDistanceRatio,
  selectLodLevel,
  selectLodLevelWithHysteresis,
  type LodLevelSpec,
} from '@/core/mesh/lod';

const LEVELS: LodLevelSpec[] = [
  { ratio: 1, triangles: 100_000 },
  { ratio: 0.5, triangles: 50_000 },
  { ratio: 0.25, triangles: 25_000 },
];

describe('LOD 档位选择', () => {
  it('默认档位是 原始 / 50% / 25%', () => {
    expect(defaultLodRatios()).toEqual([1, 0.5, 0.25]);
  });

  it('距离比值按包围球表面计算：相机在球内时为 0', () => {
    expect(lodDistanceRatio(50, 100)).toBe(0);
    expect(lodDistanceRatio(150, 100)).toBeCloseTo(0.5, 10);
    expect(lodDistanceRatio(900, 100)).toBeCloseTo(8, 10);
  });

  it('半径为 0 或非数时不会产生 NaN / Infinity', () => {
    expect(lodDistanceRatio(100, 0)).toBe(0);
    expect(lodDistanceRatio(100, Number.NaN)).toBe(0);
    expect(lodDistanceRatio(100, -5)).toBe(0);
  });

  it('凑近看永远是最高档，拉远逐级降档', () => {
    expect(selectLodLevel(0, LEVELS)).toBe(0);
    expect(selectLodLevel(7.9, LEVELS)).toBe(0);
    expect(selectLodLevel(8.1, LEVELS)).toBe(1);
    expect(selectLodLevel(15.9, LEVELS)).toBe(1);
    expect(selectLodLevel(16.1, LEVELS)).toBe(2);
    expect(selectLodLevel(1000, LEVELS)).toBe(2);
  });

  it('阈值恰好等于 LOD_DISTANCE_STEPS', () => {
    expect([...LOD_DISTANCE_STEPS]).toEqual([8, 16]);
    // 边界值不降档（严格小于才保持高档）
    expect(selectLodLevel(8, LEVELS)).toBe(1);
    expect(selectLodLevel(16, LEVELS)).toBe(2);
  });

  it('没有档位时返回 -1，只有一个档位时恒为 0', () => {
    expect(selectLodLevel(100, [])).toBe(-1);
    expect(selectLodLevel(100, [LEVELS[0]])).toBe(0);
  });

  it('自定义阈值可以改变切换点', () => {
    expect(selectLodLevel(3, LEVELS, [2, 4])).toBe(1);
    expect(selectLodLevel(5, LEVELS, [2, 4])).toBe(2);
  });

  it('滞回：阈值附近晃动不会来回切档', () => {
    // 当前在档位 1（覆盖 [8, 16)），比值在 8 附近轻微抖动
    expect(selectLodLevelWithHysteresis(1, 7.8, LEVELS)).toBe(1);
    expect(selectLodLevelWithHysteresis(1, 6.9, LEVELS)).toBe(0);

    // 在 16 附近抖动：不超过 12% 就不升档
    expect(selectLodLevelWithHysteresis(1, 16.5, LEVELS)).toBe(1);
    expect(selectLodLevelWithHysteresis(1, 18.5, LEVELS)).toBe(2);

    // 从粗糙档位回来同样需要明显低于阈值
    expect(selectLodLevelWithHysteresis(2, 15.5, LEVELS)).toBe(2);
    expect(selectLodLevelWithHysteresis(2, 13, LEVELS)).toBe(1);
  });

  it('滞回：档位下标非法时退回普通选择', () => {
    expect(selectLodLevelWithHysteresis(-1, 20, LEVELS)).toBe(2);
    expect(selectLodLevelWithHysteresis(9, 1, LEVELS)).toBe(0);
  });
});
