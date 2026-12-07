import { describe, expect, it } from 'vitest';
import { computeMeshStats } from '@/core/geometry/meshStats';
import { createBox, createFlawedBox, createSphere } from '@/io/samples/procedural';

describe('computeMeshStats', () => {
  it('立方体：8 顶点 / 12 面 / 面积 60000 / 体积 1e6 / 闭合', () => {
    const stats = computeMeshStats(createBox(100));
    expect(stats.vertexCount).toBe(8);
    expect(stats.triangleCount).toBe(12);
    expect(stats.size).toEqual([100, 100, 100]);
    expect(stats.surfaceArea).toBeCloseTo(60000, 6);
    expect(stats.volume).toBeCloseTo(1_000_000, 3);
    expect(stats.isClosed).toBe(true);
    expect(stats.openEdgeCount).toBe(0);
    expect(stats.degenerateTriangleCount).toBe(0);
    expect(stats.duplicateVertexCount).toBe(0);
  });

  it('球体体积接近 4/3πr³', () => {
    const r = 50;
    const stats = computeMeshStats(createSphere(r, 128, 64));
    const expected = (4 / 3) * Math.PI * r ** 3;
    // 离散球体内接于真球，体积偏小，容差 1%
    expect(stats.volume!).toBeGreaterThan(expected * 0.985);
    expect(stats.volume!).toBeLessThan(expected * 1.001);
    expect(stats.isClosed).toBe(true);
  });

  it('识别缺陷网格的开放边、退化三角形、重复顶点与孤立点', () => {
    const stats = computeMeshStats(createFlawedBox(80));
    expect(stats.openEdgeCount).toBe(4);
    expect(stats.degenerateTriangleCount).toBe(1);
    expect(stats.duplicateVertexCount).toBe(3);
    // 3 个重复顶点中有 2 个被退化三角形引用，只有 1 个完全孤立
    expect(stats.isolatedVertexCount).toBe(1);
    expect(stats.isClosed).toBe(false);
    expect(stats.volume).toBeNull();
  });

  it('空网格不抛异常', () => {
    const stats = computeMeshStats({ position: new Float32Array(0) });
    expect(stats.vertexCount).toBe(0);
    expect(stats.triangleCount).toBe(0);
    expect(stats.isClosed).toBe(false);
  });
});
