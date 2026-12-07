import { describe, expect, it } from 'vitest';
import { extractSection } from '@/core/geometry/section';
import { fromNormalAndPoint } from '@/core/math/plane';
import { createBox, createSphere, createCylinder } from '@/io/samples/procedural';

describe('extractSection', () => {
  it('立方体被中心平面切割：闭合方环、周长 400mm、面积 10000mm²', () => {
    const box = createBox(100);
    const result = extractSection(box, fromNormalAndPoint([0, 1, 0], [0, 0, 0]));

    // 每个侧面由 2 个三角形组成，因此截面每条边被拆成 2 段，共 8 段
    expect(result.segments.length).toBe(8);
    expect(result.totalPerimeter).toBeCloseTo(400, 3);
    expect(result.netArea).toBeCloseTo(10000, 1);
    expect(result.loops.length).toBe(1);
    expect(result.loops[0].closed).toBe(true);
    expect(result.hasOpenEnds).toBe(false);
  });

  it('球体中心截面为圆：周长 2πr、面积 πr²', () => {
    const r = 50;
    const sphere = createSphere(r, 128, 64);
    const result = extractSection(sphere, fromNormalAndPoint([0, 1, 0], [0, 0, 0]));

    expect(result.loops.length).toBe(1);
    // 离散化折线略短于真圆，容差取 1%
    expect(result.totalPerimeter).toBeGreaterThan(2 * Math.PI * r * 0.99);
    expect(result.totalPerimeter).toBeLessThan(2 * Math.PI * r * 1.01);
    expect(result.netArea).toBeGreaterThan(Math.PI * r * r * 0.99);
    expect(result.netArea).toBeLessThan(Math.PI * r * r * 1.01);
  });

  it('偏置平面截球得到一个更小的圆', () => {
    const r = 50;
    const offset = 30;
    const sphere = createSphere(r, 128, 64);
    const result = extractSection(
      sphere,
      fromNormalAndPoint([0, 1, 0], [0, offset, 0]),
    );
    const expectedR = Math.sqrt(r * r - offset * offset);
    const expected = Math.PI * expectedR * expectedR;
    // 离散网格内接于真球，面积略小，按相对误差 0.5% 判定
    expect(Math.abs(result.netArea - expected) / expected).toBeLessThan(0.005);
  });

  it('圆柱被水平面切割：截面为半径 30 的圆', () => {
    const cylinder = createCylinder(30, 120, 128);
    const result = extractSection(cylinder, fromNormalAndPoint([0, 1, 0], [0, 10, 0]));
    expect(result.netArea).toBeCloseTo(Math.PI * 900, -1);
    expect(result.loops.length).toBe(1);
  });

  it('平面完全在模型外时返回空结果', () => {
    const box = createBox(100);
    const result = extractSection(box, fromNormalAndPoint([0, 1, 0], [0, 500, 0]));
    expect(result.segments.length).toBe(0);
    expect(result.loops.length).toBe(0);
    expect(result.netArea).toBe(0);
  });

  it('倾斜平面切割立方体仍得到闭合环', () => {
    const box = createBox(100);
    // 法线 (1,1,0)/√2，过原点，切出长方形，长边 = 100√2
    const result = extractSection(box, fromNormalAndPoint([1, 1, 0], [0, 0, 0]));
    expect(result.loops.length).toBe(1);
    expect(result.loops[0].closed).toBe(true);
    expect(result.totalPerimeter).toBeCloseTo(2 * (100 + 100 * Math.SQRT2), 2);
    expect(result.netArea).toBeCloseTo(100 * 100 * Math.SQRT2, 2);
  });
});
