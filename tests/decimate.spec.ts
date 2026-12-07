import { describe, expect, it } from 'vitest';
import { decimate } from '@/core/mesh/decimate';
import { computeMeshStats } from '@/core/geometry/meshStats';
import { createBox, createSphere } from '@/io/samples/procedural';

function sphere(radius = 40, slices = 48, stacks = 24) {
  return createSphere(radius, slices, stacks);
}

describe('QEM 减面', () => {
  it('球体减到 50%：面数达标且保持闭合', () => {
    const mesh = sphere();
    const before = computeMeshStats(mesh);
    const result = decimate(mesh, { ratio: 0.5 });

    expect(result.before.triangles).toBe(before.triangleCount);
    // 目标 50%，拓扑守卫会拒绝一部分塌缩，允许 25% 的偏差
    expect(result.after.triangles).toBeLessThanOrEqual(before.triangleCount * 0.6);
    expect(result.after.triangles).toBeGreaterThanOrEqual(before.triangleCount * 0.4);

    const after = computeMeshStats(result.data);
    expect(after.isClosed).toBe(true);
    expect(after.openEdgeCount).toBe(0);
    expect(after.degenerateTriangleCount).toBe(0);
    // 简化不能把球压小：体积误差控制在 5% 内
    expect(after.volume).not.toBeNull();
    const ratio = (after.volume as number) / (before.volume as number);
    expect(ratio).toBeGreaterThan(0.95);
    expect(ratio).toBeLessThan(1.05);
  });

  it('减到 25% 仍然封闭，索引合法', () => {
    const mesh = sphere();
    const result = decimate(mesh, { ratio: 0.25 });
    const after = computeMeshStats(result.data);

    expect(result.after.triangles).toBeLessThanOrEqual(result.before.triangles * 0.4);
    expect(after.isClosed).toBe(true);
    expect(after.volume as number).toBeGreaterThan(0);

    const vertexCount = result.data.position.length / 3;
    expect(result.after.vertices).toBe(vertexCount);
    for (const idx of result.data.index!) {
      expect(idx).toBeLessThan(vertexCount);
      expect(Number.isInteger(idx)).toBe(true);
    }
    for (const value of result.data.position) expect(Number.isFinite(value)).toBe(true);
  });

  it('targetTriangles 优先于 ratio', () => {
    const mesh = sphere();
    const result = decimate(mesh, { ratio: 0.9, targetTriangles: 600 });
    expect(result.after.triangles).toBeLessThanOrEqual(650);
    expect(result.after.triangles).toBeGreaterThan(300);
  });

  it('法线守卫更严时少塌一些，但仍然有效', () => {
    const strict = decimate(sphere(), { ratio: 0.4, maxNormalFlipDeg: 8 });
    const loose = decimate(sphere(), { ratio: 0.4, maxNormalFlipDeg: 80 });

    expect(strict.after.triangles).toBeGreaterThanOrEqual(loose.after.triangles);
    expect(computeMeshStats(strict.data).isClosed).toBe(true);
    expect(computeMeshStats(loose.data).isClosed).toBe(true);
  });

  it('非索引网格先焊接再简化，不抛错', () => {
    const indexed = sphere();
    // 构造真正的三角汤：按角点展开位置，索引信息全部丢失
    const triCount = indexed.index!.length / 3;
    const soupPosition = new Float32Array(indexed.index!.length * 3);
    for (let i = 0; i < indexed.index!.length; i++) {
      const v = indexed.index![i];
      soupPosition[i * 3] = indexed.position[v * 3];
      soupPosition[i * 3 + 1] = indexed.position[v * 3 + 1];
      soupPosition[i * 3 + 2] = indexed.position[v * 3 + 2];
    }

    const result = decimate({ position: soupPosition }, { ratio: 0.5 });

    expect(result.before.triangles).toBe(triCount);
    expect(result.after.triangles).toBeLessThan(result.before.triangles);
    expect(computeMeshStats(result.data).isClosed).toBe(true);
  });

  it('特征边保护：全是 90° 棱的盒体拒绝简化', () => {
    const cube = createBox(100);
    const result = decimate(cube, { ratio: 0.5 });
    // 12 条棱都是特征边，宁可一个面都不减，也不能把直角磨圆
    expect(result.after.triangles).toBe(12);
    expect(result.collapses).toBe(0);
  });

  it('关闭特征保护后盒体可以简化', () => {
    const result = decimate(createBox(100), { ratio: 0.5, featureAngleDeg: 180 });
    expect(result.after.triangles).toBeLessThan(12);
    for (const value of result.data.position) expect(Number.isFinite(value)).toBe(true);
  });

  it('空网格直接返回，不产生 NaN', () => {
    const result = decimate({ position: new Float32Array(0), index: new Uint32Array(0) });
    expect(result.after.triangles).toBe(0);
    expect(result.collapses).toBe(0);
    expect(result.ms).toBe(0);
  });

  it('保留边界：开口网格的边界不被吃掉', () => {
    const mesh = sphere();
    // 删掉最后一个三角形集合的一小部分，制造一个开口
    const index = mesh.index!;
    const trimmed = index.subarray(0, index.length - 9);
    const opened = { position: mesh.position, index: new Uint32Array(trimmed) };
    const before = computeMeshStats(opened);
    expect(before.isClosed).toBe(false);

    const result = decimate(opened, { ratio: 0.6, preserveBoundary: true });
    const after = computeMeshStats(result.data);
    expect(after.isClosed).toBe(false);
    expect(after.openEdgeCount).toBeGreaterThan(0);
  });
});
