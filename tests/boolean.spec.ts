import { describe, expect, it } from 'vitest';
import {
  countIntersectingTrianglePairs,
  pointInMesh,
  trianglesIntersect,
  type Triangle,
} from '@/core/geometry/overlap';
import { applyRigidTransform, composeTransform } from '@/core/mesh/transform';
import { computeMeshStats } from '@/core/geometry/meshStats';
import { booleanOperate } from '@/boolean/csg';
import {
  analyzeInterference,
  computePenetrationDepth,
  detectSurfaceIntersection,
} from '@/boolean/interference';
import { createBox, createFlawedBox, createSphere } from '@/io/samples/procedural';

/** 把立方体平移到指定位置，得到世界坐标网格 */
function boxAt(size: number, x: number, y = 0, z = 0) {
  return applyRigidTransform(createBox(size), { position: [x, y, z], rotationYDeg: 0 });
}

describe('transform', () => {
  it('平移只改变位置，不改变体积与拓扑', () => {
    const moved = boxAt(100, 50);
    const stats = computeMeshStats(moved);
    expect(stats.vertexCount).toBe(8);
    expect(stats.triangleCount).toBe(12);
    expect(stats.volume).toBeCloseTo(1e6, 0);
    expect(stats.bboxMin[0]).toBeCloseTo(0, 4);
    expect(stats.bboxMax[0]).toBeCloseTo(100, 4);
  });

  it('绕 Y 轴旋转 90° 把 +X 转到 -Z（与 THREE.makeRotationY 同向）', () => {
    const rotated = applyRigidTransform(
      { position: new Float32Array([1, 0, 0]), index: new Uint32Array([0, 0, 0]) },
      { position: [0, 0, 0], rotationYDeg: 90 },
    );
    expect(rotated.position[0]).toBeCloseTo(0, 6);
    expect(rotated.position[1]).toBeCloseTo(0, 6);
    expect(rotated.position[2]).toBeCloseTo(-1, 6);
  });

  it('旋转保持体积不变', () => {
    const rotated = applyRigidTransform(createBox(100), { position: [0, 0, 0], rotationYDeg: 37 });
    expect(computeMeshStats(rotated).volume).toBeCloseTo(1e6, 0);
  });

  it('复合变换等于依次应用', () => {
    const inner = { position: [10, 0, 0] as [number, number, number], rotationYDeg: 0 };
    const outer = { position: [0, 0, 0] as [number, number, number], rotationYDeg: 90 };
    const once = applyRigidTransform(createBox(10), composeTransform(outer, inner));
    const twice = applyRigidTransform(applyRigidTransform(createBox(10), inner), outer);
    expect(Array.from(once.position)).toEqual(Array.from(twice.position));
  });
});

describe('overlap / 三角形相交', () => {
  const xy: Triangle = [
    [0, 0, 0],
    [2, 0, 0],
    [0, 2, 0],
  ];

  it('十字交叉的两个三角形相交', () => {
    const xz: Triangle = [
      [0, 0, -1],
      [2, 0, 1],
      [0, 0, 1],
    ];
    expect(trianglesIntersect(xy, xz)).toBe(true);
  });

  it('分离的三角形不相交', () => {
    const far: Triangle = [
      [10, 10, 10],
      [12, 10, 10],
      [10, 12, 10],
    ];
    expect(trianglesIntersect(xy, far)).toBe(false);
  });

  it('共面且有正面积重叠 → 相交', () => {
    // 两个直角三角形在 z=0 平面内，公共区域是 x≥0.5, y≥0.5, x+y≤2 的小三角形
    const coplanar: Triangle = [
      [0.5, 0.5, 0],
      [2.5, 0.5, 0],
      [0.5, 2.5, 0],
    ];
    expect(trianglesIntersect(xy, coplanar)).toBe(true);
  });

  it('共面但只在一个顶点处相碰 → 不算相交', () => {
    const corner: Triangle = [
      [1, 1, 0],
      [3, 1, 0],
      [1, 3, 0],
    ];
    expect(trianglesIntersect(xy, corner)).toBe(false);
  });

  it('共面但只贴边（共享一条边）→ 不算相交', () => {
    const sharing: Triangle = [
      [2, 0, 0],
      [0, 2, 0],
      [2, 2, 0],
    ];
    expect(trianglesIntersect(xy, sharing)).toBe(false);
  });

  it('仅在顶点处接触 → 不算相交', () => {
    const touching: Triangle = [
      [0, 0, 0],
      [0, 0, 1],
      [0, -1, 0],
    ];
    expect(trianglesIntersect(xy, touching)).toBe(false);
  });

  it('退化三角形不参与判定', () => {
    const degenerate: Triangle = [
      [0, 0, 0],
      [1, 1, 1],
      [2, 2, 2],
    ];
    expect(trianglesIntersect(xy, degenerate)).toBe(false);
  });
});

describe('overlap / 点在网格内', () => {
  const box = createBox(100);

  it('中心在内部，外部点在外部', () => {
    expect(pointInMesh([0, 0, 0], box)).toBe(true);
    expect(pointInMesh([49, 49, 49], box)).toBe(true);
    expect(pointInMesh([60, 0, 0], box)).toBe(false);
  });
});

describe('boolean / 网格布尔', () => {
  // 两个 100mm 立方体，第二个沿 X 平移 50mm：交集是 50×100×100 的长方体
  const a = createBox(100);
  const b = boxAt(100, 50);

  it('交集体积等于解析解 5e5 mm³', () => {
    const result = booleanOperate(a, b, 'intersect');
    expect(result.ok).toBe(true);
    const stats = computeMeshStats(result.data!);
    expect(stats.isClosed).toBe(true);
    expect(stats.volume!).toBeCloseTo(5e5, -1);
  });

  it('差集体积等于 1e6 − 5e5', () => {
    const result = booleanOperate(a, b, 'subtract');
    expect(result.ok).toBe(true);
    expect(computeMeshStats(result.data!).volume!).toBeCloseTo(5e5, -1);
  });

  it('并集体积等于 1e6 + 1e6 − 5e5', () => {
    const result = booleanOperate(a, b, 'union');
    expect(result.ok).toBe(true);
    expect(computeMeshStats(result.data!).volume!).toBeCloseTo(1.5e6, -1);
  });

  it('完全分离的两个立方体交集为空', () => {
    const result = booleanOperate(a, boxAt(100, 200), 'intersect');
    expect(result.ok).toBe(true);
    expect(result.triangles).toBe(0);
  });

  it('非闭合输入被门禁拦截，并给出可读原因', () => {
    const result = booleanOperate(createFlawedBox(80), b, 'subtract', {
      labels: ['骨骼', '导板'],
    });
    expect(result.ok).toBe(false);
    expect(result.data).toBeNull();
    expect(result.reasons.some((r) => r.startsWith('骨骼：') && r.includes('开放边'))).toBe(true);
  });

  it('运算不会污染输入网格的索引顺序', () => {
    const before = Array.from(a.index!);
    booleanOperate(a, b, 'intersect');
    detectSurfaceIntersection(a, b);
    expect(Array.from(a.index!)).toEqual(before);
  });
});

describe('interference / 干涉检测', () => {
  it('BVH 加速路径与暴力参照实现的相交对数量一致', () => {
    const s1 = createSphere(20, 16, 8);
    const s2 = applyRigidTransform(createSphere(20, 16, 8), {
      position: [15, 5, 0],
      rotationYDeg: 20,
    });
    const brute = countIntersectingTrianglePairs(s1, s2);
    const accelerated = detectSurfaceIntersection(s1, s2);
    expect(accelerated.intersects).toBe(true);
    expect(accelerated.pairs).toBe(brute);
  });

  it('部分重叠：表面相交 + 干涉体积等于解析解', () => {
    const result = analyzeInterference(createBox(100), boxAt(100, 50));
    expect(result.surfacesIntersect).toBe(true);
    expect(result.interferes).toBe(true);
    expect(result.contained).toBe(false);
    expect(result.volume!).toBeCloseTo(5e5, -1);
  });

  it('完全分离：不相交、不包含、体积为 0', () => {
    const result = analyzeInterference(createBox(100), boxAt(100, 200));
    expect(result.surfacesIntersect).toBe(false);
    expect(result.contained).toBe(false);
    expect(result.interferes).toBe(false);
    expect(result.volume).toBe(0);
  });

  it('小物体完全在大物体内部：表面不相交但仍判定为干涉', () => {
    const result = analyzeInterference(createBox(100), createBox(20));
    expect(result.surfacesIntersect).toBe(false);
    expect(result.contained).toBe(true);
    expect(result.container).toBe('a-contains-b');
    expect(result.interferes).toBe(true);
    expect(result.volume!).toBeCloseTo(8000, -1);
  });

  it('反向包含能正确区分谁包着谁', () => {
    const result = analyzeInterference(createBox(20), createBox(100));
    expect(result.container).toBe('b-contains-a');
  });

  it('非闭合输入：表面相交仍可判定，体积为 null 并给出原因', () => {
    const result = analyzeInterference(createFlawedBox(80), boxAt(80, 40), {
      labels: ['骨骼', '植入物'],
    });
    expect(result.surfacesIntersect).toBe(true);
    expect(result.volume).toBeNull();
    expect(result.volumeUnavailableReasons.some((r) => r.includes('开放边'))).toBe(true);
  });

  it('earlyExit 模式命中即返回，相交对数量不超过完整统计', () => {
    const s1 = createSphere(20, 16, 8);
    const s2 = applyRigidTransform(createSphere(20, 16, 8), { position: [15, 5, 0], rotationYDeg: 0 });
    const full = detectSurfaceIntersection(s1, s2, false);
    const early = detectSurfaceIntersection(s1, s2, true);
    expect(early.intersects).toBe(true);
    expect(early.pairs).toBeLessThanOrEqual(full.pairs);
    expect(early.pairs).toBeGreaterThan(0);
  });

  it('穿透深度：小立方体 20mm 居中落入 100mm 立方体内，所有顶点穿透深度等于 40mm', () => {
    const inner = createBox(20);
    const outer = createBox(100);
    const res = computePenetrationDepth(inner, outer);
    expect(res.penetratingVertices).toBe(8);
    expect(res.maxDepth).toBeCloseTo(40, 4);
    expect(res.meanDepth).toBeCloseTo(40, 4);
  });

  it('穿透深度：完全分离的两个立方体穿透深度为 0', () => {
    const res = computePenetrationDepth(createBox(20), boxAt(100, 200));
    expect(res.penetratingVertices).toBe(0);
    expect(res.maxDepth).toBe(0);
  });
});
