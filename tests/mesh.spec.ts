import { describe, expect, it } from 'vitest';
import { angleAt, distance2, isCollinear } from '@/core/geometry/measure';
import { analyzeEdges, validateForCSG } from '@/core/mesh/topology';
import { weldVertices } from '@/core/mesh/weld';
import { removeDegenerateTriangles, removeUnusedVertices } from '@/core/mesh/cleanup';
import { laplacianSmooth, taubinSmooth } from '@/core/mesh/laplacian';
import { repairMesh } from '@/core/mesh/repair';
import { computeMeshStats } from '@/core/geometry/meshStats';
import { createBox, createFlawedBox, createSphere } from '@/io/samples/procedural';
import type { Vec3 } from '@/core/types';

describe('measure', () => {
  it('两点距离', () => {
    expect(distance2([0, 0, 0], [3, 4, 0])).toBeCloseTo(5, 12);
    expect(distance2([0, 0, 0], [0, 0, 100])).toBeCloseTo(100, 12);
  });

  it('三点测角：直角、钝角、退化', () => {
    expect(angleAt([0, 0, 0], [1, 0, 0], [0, 1, 0]).degrees).toBeCloseTo(90, 9);
    expect(angleAt([0, 0, 0], [1, 0, 0], [-1, 0, 0]).degrees).toBeCloseTo(180, 6);
    expect(angleAt([0, 0, 0], [1, 0, 0], [1, 0, 0]).degrees).toBeCloseTo(0, 6);

    const degenerate = angleAt([0, 0, 0], [0, 0, 0], [1, 0, 0]);
    expect(degenerate.degenerate).toBe(true);
    expect(Number.isNaN(degenerate.degrees)).toBe(false);
  });

  it('共线判断', () => {
    const a: Vec3 = [0, 0, 0];
    expect(isCollinear(a, [1, 1, 1], [2, 2, 2])).toBe(true);
    expect(isCollinear(a, [1, 0, 0], [0, 1, 0])).toBe(false);
  });
});

describe('topology', () => {
  it('闭合立方体无开放边、无非流形边、绕向一致', () => {
    const report = analyzeEdges(createBox(100));
    expect(report).toEqual({ openEdges: 0, nonManifoldEdges: 0, inconsistentEdges: 0 });
  });

  it('缺陷立方体被检出 4 条开放边', () => {
    expect(analyzeEdges(createFlawedBox(80)).openEdges).toBe(4);
  });

  it('闭合网格通过 CSG 校验，缺陷网格被拒绝并给出原因', () => {
    expect(validateForCSG(createBox(100)).valid).toBe(true);

    const invalid = validateForCSG(createFlawedBox(80));
    expect(invalid.valid).toBe(false);
    expect(invalid.reasons.some((r) => r.includes('开放边'))).toBe(true);
  });
});

describe('weld / cleanup', () => {
  it('焊接重复顶点后顶点数下降', () => {
    const flawed = createFlawedBox(80);
    const { mesh, mergedVertices } = weldVertices(flawed);
    expect(mergedVertices).toBe(3);
    expect(computeMeshStats(mesh).vertexCount).toBe(flawed.position.length / 3 - 3);
  });

  it('焊接对已规范网格是幂等的', () => {
    const box = createBox(100);
    const once = weldVertices(box);
    const twice = weldVertices(once.mesh);
    expect(twice.mergedVertices).toBe(0);
    expect(twice.mesh.index!.length).toBe(box.index!.length);
  });

  it('清理退化三角形与孤立顶点', () => {
    const flawed = createFlawedBox(80);
    const noDegenerate = removeDegenerateTriangles(flawed);
    expect(computeMeshStats(noDegenerate).degenerateTriangleCount).toBe(0);

    const cleaned = removeUnusedVertices(noDegenerate);
    expect(computeMeshStats(cleaned).isolatedVertexCount).toBe(0);
  });
});

describe('laplacian', () => {
  it('平滑保持拓扑不变，位移有限', () => {
    const sphere = createSphere(50, 32, 16);
    const before = computeMeshStats(sphere);
    const { mesh, maxDisplacement } = laplacianSmooth(sphere, { iterations: 3, lambda: 0.3 });
    const after = computeMeshStats(mesh);

    expect(after.vertexCount).toBe(before.vertexCount);
    expect(after.triangleCount).toBe(before.triangleCount);
    expect(after.isClosed).toBe(true);
    expect(maxDisplacement).toBeGreaterThan(0);
    expect(maxDisplacement).toBeLessThan(5);
  });

  it('均匀 Laplacian 会带来收缩，3 次迭代后体积下降但可控（<10%）', () => {
    // 这是均值曲率流的固有行为，也是 MESH-003 需要体积补偿的原因，
    // 测试把这个已知偏差固定下来，避免后续调参时无声漂移。
    const sphere = createSphere(50, 32, 16);
    const before = computeMeshStats(sphere).volume!;
    const { mesh } = laplacianSmooth(sphere, { iterations: 3, lambda: 0.3 });
    const after = computeMeshStats(mesh).volume!;

    expect(after).toBeLessThan(before);
    expect(after).toBeGreaterThan(before * 0.9);
  });

  it('闭合网格没有边界顶点可锁定', () => {
    const result = laplacianSmooth(createBox(100), { iterations: 1, lambda: 0.5 });
    expect(result.boundaryVertexCount).toBe(0);
  });

  it('lambda=0 区间下限被夹紧，不产生 NaN', () => {
    const result = laplacianSmooth(createBox(100), { iterations: 1, lambda: 0 });
    expect(Array.from(result.mesh.position).every((v) => Number.isFinite(v))).toBe(true);
  });

  it('Taubin 保体积平滑：同迭代次数下体积保持显著优于标准 Laplacian', () => {
    const sphere = createSphere(50, 32, 16);
    const before = computeMeshStats(sphere).volume!;
    const lap = computeMeshStats(laplacianSmooth(sphere, { iterations: 10, lambda: 0.5 }).mesh).volume!;
    const tau = computeMeshStats(taubinSmooth(sphere, { iterations: 10, lambda: 0.5 }).mesh).volume!;

    // 10 轮下标准 Laplacian 体积明显收缩，而 Taubin 体积变化在 2% 以内
    expect(Math.abs(tau - before) / before).toBeLessThan(0.02);
    expect(Math.abs(tau - before)).toBeLessThan(Math.abs(lap - before));
  });
});

describe('repair', () => {
  it('缺陷立方体一键修复后变成闭合流形并可通过 CSG 校验', () => {
    const flawed = createFlawedBox(80);
    expect(validateForCSG(flawed).valid).toBe(false);

    const res = repairMesh(flawed);
    expect(res.report.mergedVertices).toBe(3);
    expect(res.report.removedDegenerates).toBeGreaterThanOrEqual(1);
    expect(res.report.filledHoles).toBe(1);
    expect(res.after.openEdges).toBe(0);
    expect(res.after.inconsistentEdges).toBe(0);
    expect(validateForCSG(res.mesh).valid).toBe(true);
  });

  it('绕向翻转的立方体经统一绕向修复后法线一致且体积为正', () => {
    const box = createBox(60);
    const flippedIndex = new Uint32Array(box.index!);
    // 刻意翻转前两个三角形的绕向
    for (let t = 0; t < 2; t++) {
      const tmp = flippedIndex[t * 3 + 1];
      flippedIndex[t * 3 + 1] = flippedIndex[t * 3 + 2];
      flippedIndex[t * 3 + 2] = tmp;
    }
    const broken = { position: box.position, index: flippedIndex };
    expect(analyzeEdges(broken).inconsistentEdges).toBeGreaterThan(0);

    const res = repairMesh(broken);
    expect(res.report.flippedTriangles).toBeGreaterThan(0);
    expect(res.after.inconsistentEdges).toBe(0);
    expect(computeMeshStats(res.mesh).volume).toBeCloseTo(60 ** 3, -1);
  });
});
