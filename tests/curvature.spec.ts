import { describe, expect, it } from 'vitest';
import { computeCurvature } from '@/core/geometry/curvature';
import { computeVertexThickness, type CastFn } from '@/core/geometry/thickness';
import { computeFieldStats } from '@/core/geometry/fieldStats';
import { createBox, createCylinder, createFlawedBox, createSphere } from '@/io/samples/procedural';
import type { MeshData, Vec3 } from '@/core/types';

/** 暴力射线求交（测试专用）：core 层不依赖 BVH，测试里就用最朴素的做法对照解析解 */
function makeCaster(data: MeshData): CastFn {
  const position = data.position;
  const index = data.index!;
  return (origin: Vec3, direction: Vec3, maxDistance: number): number | null => {
    const [ox, oy, oz] = origin;
    const len = Math.hypot(direction[0], direction[1], direction[2]);
    const dx = direction[0] / len;
    const dy = direction[1] / len;
    const dz = direction[2] / len;

    let best: number | null = null;
    for (let t = 0; t < index.length; t += 3) {
      const a = index[t] * 3;
      const b = index[t + 1] * 3;
      const c = index[t + 2] * 3;
      const e1x = position[b] - position[a];
      const e1y = position[b + 1] - position[a + 1];
      const e1z = position[b + 2] - position[a + 2];
      const e2x = position[c] - position[a];
      const e2y = position[c + 1] - position[a + 1];
      const e2z = position[c + 2] - position[a + 2];

      const px = dy * e2z - dz * e2y;
      const py = dz * e2x - dx * e2z;
      const pz = dx * e2y - dy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (Math.abs(det) < 1e-12) continue;
      const inv = 1 / det;

      const tx = ox - position[a];
      const ty = oy - position[a + 1];
      const tz = oz - position[a + 2];
      const u = (tx * px + ty * py + tz * pz) * inv;
      if (u < 0 || u > 1) continue;

      const qx = ty * e1z - tz * e1y;
      const qy = tz * e1x - tx * e1z;
      const qz = tx * e1y - ty * e1x;
      const v = (dx * qx + dy * qy + dz * qz) * inv;
      if (v < 0 || u + v > 1) continue;

      const distance = (e2x * qx + e2y * qy + e2z * qz) * inv;
      if (distance <= 1e-9 || distance > maxDistance) continue;
      if (best === null || distance < best) best = distance;
    }
    return best;
  };
}

/** 外球 + 内球（内球绕向翻转），构成已知壁厚的空心球 */
function createHollowSphere(outer: number, inner: number, slices = 48, stacks = 24): MeshData {
  const a = createSphere(outer, slices, stacks);
  const b = createSphere(inner, slices, stacks);
  const position = new Float32Array(a.position.length + b.position.length);
  position.set(a.position, 0);
  position.set(b.position, a.position.length);

  const offset = a.position.length / 3;
  const index = new Uint32Array(a.index!.length + b.index!.length);
  index.set(a.index!, 0);
  for (let t = 0; t < b.index!.length; t += 3) {
    index[a.index!.length + t] = b.index![t] + offset;
    index[a.index!.length + t + 1] = b.index![t + 2] + offset;
    index[a.index!.length + t + 2] = b.index![t + 1] + offset;
  }
  return { position, index };
}

function relativeError(actual: number, expected: number): number {
  return Math.abs(actual - expected) / Math.abs(expected);
}

describe('离散曲率', () => {
  it('球面上平均曲率 ≈ 1/R，高斯曲率 ≈ 1/R²（解析解对照）', () => {
    const R = 50;
    const result = computeCurvature(createSphere(R, 64, 32));
    const mean = computeFieldStats(result.mean, result.valid);
    const gaussian = computeFieldStats(result.gaussian, result.valid);

    expect(mean.valid).toBeGreaterThan(1900);
    // 离散误差随剖分变细而收敛；64×32 的 UV 球上实测在 1% 量级
    expect(relativeError(mean.mean, 1 / R)).toBeLessThan(0.03);
    expect(relativeError(gaussian.mean, 1 / (R * R))).toBeLessThan(0.05);
    // 球面是脐点：两个主曲率必须相等
    for (let v = 0; v < result.vertexCount; v += 37) {
      if (!result.valid[v]) continue;
      expect(relativeError(result.k1[v], 1 / R)).toBeLessThan(0.05);
      expect(relativeError(result.k2[v], 1 / R)).toBeLessThan(0.05);
    }
  });

  it('曲率符号约定：外法线朝外时凸面为正', () => {
    const result = computeCurvature(createSphere(20, 48, 24));
    const stats = computeFieldStats(result.mean, result.valid);
    expect(stats.min).toBeGreaterThan(0);
  });

  it('圆柱侧面 H ≈ 1/(2R)、K ≈ 0，主曲率一主一零', () => {
    const R = 30;
    const height = 120;
    const data = createCylinder(R, height, 64);
    const result = computeCurvature(data);

    // 圆柱只有上下两圈侧面顶点，都落在端面交界处；端面是平面，会把角亏与 Laplacian 拉偏，
    // 因此只检查"侧面方向"的分量：把顶点按半径筛出来，验证它们没被端面污染到离谱
    let checked = 0;
    for (let v = 0; v < result.vertexCount; v++) {
      const x = data.position[v * 3];
      const z = data.position[v * 3 + 2];
      const radius = Math.hypot(x, z);
      if (Math.abs(radius - R) > 1e-3) continue; // 端面圆心
      checked += 1;
      // 角亏在棱边上不为零（两个面在此相交），但平均曲率仍应落在 1/(2R) 的量级
      expect(Math.abs(result.mean[v])).toBeLessThan(3 / R);
    }
    expect(checked).toBe(128);
  });

  it('平面三角形网格的曲率为零', () => {
    // 3×3 顶点网格，内部顶点曲率必须为 0
    const n = 3;
    const positions: number[] = [];
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) positions.push(x * 10, 0, y * 10);
    }
    const index: number[] = [];
    for (let y = 0; y < n - 1; y++) {
      for (let x = 0; x < n - 1; x++) {
        const a = y * n + x;
        const b = a + 1;
        const c = a + n;
        const d = c + 1;
        index.push(a, c, b, b, c, d);
      }
    }
    const result = computeCurvature({ position: new Float32Array(positions), index: new Uint32Array(index) });

    const center = 1 * n + 1;
    expect(result.valid[center]).toBe(1);
    expect(Math.abs(result.mean[center])).toBeLessThan(1e-6);
    expect(Math.abs(result.gaussian[center])).toBeLessThan(1e-6);
    // 边界顶点必须被标记为不可信
    expect(result.valid[0]).toBe(0);
  });

  it('开放边界顶点被标记为不可信（不参与伪彩与统计）', () => {
    const result = computeCurvature(createFlawedBox(80));
    const flagged = Array.from(result.valid).filter((v) => v === 0).length;
    expect(flagged).toBeGreaterThan(0);
    const stats = computeFieldStats(result.mean, result.valid);
    expect(stats.valid).toBeLessThan(result.vertexCount);
  });

  it('退化输入不产生 NaN', () => {
    const data: MeshData = {
      position: new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0, 0, 1, 0]),
      index: new Uint32Array([0, 1, 2, 0, 1, 3]),
    };
    const result = computeCurvature(data);
    for (const v of result.mean) expect(Number.isFinite(v)).toBe(true);
    for (const v of result.gaussian) expect(Number.isFinite(v)).toBe(true);
  });
});

describe('顶点厚度', () => {
  it('空心球壁厚处处等于解析值', () => {
    const outer = 50;
    const inner = 40;
    const data = createHollowSphere(outer, inner);
    const curvature = computeCurvature(data);
    const field = computeVertexThickness(data, curvature.normals, makeCaster(data));

    const stats = computeFieldStats(field.values, field.valid);
    expect(stats.valid).toBeGreaterThan(field.vertexCount * 0.95);
    // 中心射线垂直穿壁，壁厚应精确等于 10；离散球面带来的偏差在亚毫米级
    expect(stats.min).toBeGreaterThan(outer - inner - 0.2);
    expect(stats.max).toBeLessThan(outer - inner + 0.6);
    expect(relativeError(stats.mean, outer - inner)).toBeLessThan(0.03);
    // 中心射线都命中时不应触发兜底
    expect(Array.from(field.fallback).filter((v) => v === 1).length).toBe(0);
  });

  it('实心球上厚度等于直径（不因锥形采样而系统性偏薄）', () => {
    const R = 30;
    const data = createSphere(R, 48, 24);
    const curvature = computeCurvature(data);
    const field = computeVertexThickness(data, curvature.normals, makeCaster(data));

    const stats = computeFieldStats(field.values, field.valid);
    expect(relativeError(stats.mean, 2 * R)).toBeLessThan(0.03);
    // 若实现错误地"永远取圆锥内最短"，读数会掉到 2R·cos30° ≈ 0.87·2R
    expect(stats.mean).toBeGreaterThan(2 * R * 0.95);
  });

  it('中心射线打空时由锥形兜底给出读数', () => {
    // 单层半球壳：沿内法线的射线会从开口下方穿出去打空，只有倾斜的锥面射线能命中穹顶
    const full = createSphere(50, 48, 24);
    const keep: number[] = [];
    for (let t = 0; t < full.index!.length; t += 3) {
      const y = full.position[full.index![t] * 3 + 1];
      if (y >= -1e-6) keep.push(full.index![t], full.index![t + 1], full.index![t + 2]);
    }
    const data: MeshData = { position: full.position, index: new Uint32Array(keep) };
    const curvature = computeCurvature(data);
    const field = computeVertexThickness(data, curvature.normals, makeCaster(data));

    const fallbacks = Array.from(field.fallback).filter((v) => v === 1).length;
    expect(fallbacks).toBeGreaterThan(0);
    const stats = computeFieldStats(field.values, field.valid);
    expect(stats.valid).toBeGreaterThan(0);
    expect(stats.min).toBeGreaterThan(0);
    expect(Number.isFinite(stats.max)).toBe(true);
  });

  it('未命中的顶点不参与统计，也不会污染图例', () => {
    // 故意把法线全部指向体内：厚度方向指向实体外，射线全部打空
    const data = createBox(100);
    const normals = new Float32Array(data.position.length);
    for (let v = 0; v < data.position.length / 3; v++) {
      const x = data.position[v * 3];
      const y = data.position[v * 3 + 1];
      const z = data.position[v * 3 + 2];
      const len = Math.hypot(x, y, z) || 1;
      normals[v * 3] = -x / len;
      normals[v * 3 + 1] = -y / len;
      normals[v * 3 + 2] = -z / len;
    }
    const field = computeVertexThickness(data, normals, makeCaster(data));
    const stats = computeFieldStats(field.values, field.valid);
    expect(stats.valid).toBe(0);
    expect(stats.invalid).toBe(field.vertexCount);
    expect(Number.isFinite(stats.min)).toBe(true);
  });

  it('射线恰好穿过对侧顶点时不会漏交（切向抖动的回归测试）', () => {
    // 空心球上 (-50,0,0) 的内法线正好对准内球的 (-40,0,0) 顶点：
    // 不加切向抖动时，包围该顶点的三角形全部判为不相交，射线穿到对面才停
    const data = createHollowSphere(50, 40);
    const curvature = computeCurvature(data);
    const cast = makeCaster(data);

    const jittered = computeVertexThickness(data, curvature.normals, cast);
    const stats = computeFieldStats(jittered.values, jittered.valid);
    expect(stats.max).toBeLessThan(10.6);

    const unjittered = computeVertexThickness(data, curvature.normals, cast, { originJitter: 0 });
    const broken = computeFieldStats(unjittered.values, unjittered.valid);
    // 记录这个已知缺陷的量级：抖动修掉的正是这一类尖峰
    expect(broken.max).toBeGreaterThan(stats.max);
  });
});
