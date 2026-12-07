import { describe, expect, it } from 'vitest';
import { BufferAttribute, BufferGeometry, DoubleSide, FrontSide, Ray, Vector3 } from 'three';
import type { Side } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { raycastBruteForce } from '@/core/geometry/bruteForceRaycast';
import { createBox, createSphere } from '@/io/samples/procedural';
import type { MeshData, Vec3 } from '@/core/types';

function buildBvh(data: MeshData): MeshBVH {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(data.position, 3));
  if (data.index) geometry.setIndex(new BufferAttribute(data.index, 1));
  return new MeshBVH(geometry);
}

function bvhFirst(bvh: MeshBVH, origin: Vec3, direction: Vec3, side: Side = FrontSide) {
  const ray = new Ray(
    new Vector3(origin[0], origin[1], origin[2]),
    new Vector3(direction[0], direction[1], direction[2]).normalize(),
  );
  return bvh.raycastFirst(ray, side);
}

/** 确定性伪随机，保证对照测试可复现 */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('暴力射线求交', () => {
  const sphere = createSphere(50, 48, 24);

  it('从外部正对球心：命中距离等于到球面的距离', () => {
    const hit = raycastBruteForce(sphere, [0, 0, 200], [0, 0, -1]);
    expect(hit).not.toBeNull();
    expect(hit!.distance).toBeCloseTo(150, 1);
    expect(Math.hypot(...hit!.point)).toBeCloseTo(50, 1);
  });

  it('背离球体：没有命中', () => {
    expect(raycastBruteForce(sphere, [0, 0, 200], [0, 0, 1])).toBeNull();
  });

  it('背面剔除与 three 的 FrontSide 语义一致', () => {
    // 从球心向外打：打到的全是背面
    expect(raycastBruteForce(sphere, [0, 0, 0], [0, 0, 1])).toBeNull();
    const both = raycastBruteForce(sphere, [0, 0, 0], [0, 0, 1], { cullBackfaces: false });
    expect(both).not.toBeNull();
    expect(both!.distance).toBeCloseTo(50, 1);
  });

  it('maxDistance 与 near 生效', () => {
    expect(raycastBruteForce(sphere, [0, 0, 200], [0, 0, -1], { maxDistance: 100 })).toBeNull();
    expect(raycastBruteForce(sphere, [0, 0, 200], [0, 0, -1], { near: 151 })).toBeNull();
  });

  it('方向为零向量时返回 null，而不是 NaN 命中', () => {
    expect(raycastBruteForce(sphere, [0, 0, 200], [0, 0, 0])).toBeNull();
  });

  it('非索引网格同样可求交', () => {
    const soup: MeshData = {
      position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    };
    const hit = raycastBruteForce(soup, [0.2, 0.2, 5], [0, 0, -1]);
    expect(hit).not.toBeNull();
    expect(hit!.triangleIndex).toBe(0);
    expect(hit!.distance).toBeCloseTo(5, 6);
    expect(hit!.normal[2]).toBeCloseTo(1, 6);
  });

  it('退化三角形不会产生命中', () => {
    const degenerate: MeshData = {
      position: new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0]),
    };
    const hit = raycastBruteForce(degenerate, [0.5, 0, 5], [0, 0, -1], { cullBackfaces: false });
    expect(hit).toBeNull();
  });

  it('命中点确实落在返回的三角形上', () => {
    const hit = raycastBruteForce(sphere, [30, 20, 200], [0, 0, -1])!;
    const { position, index } = sphere;
    const a = index![hit.triangleIndex * 3];
    const b = index![hit.triangleIndex * 3 + 1];
    const c = index![hit.triangleIndex * 3 + 2];
    const p = hit.point;

    // 命中点到三角形平面的距离应为零
    const planeDistance =
      hit.normal[0] * (p[0] - position[a * 3]) +
      hit.normal[1] * (p[1] - position[a * 3 + 1]) +
      hit.normal[2] * (p[2] - position[a * 3 + 2]);
    expect(Math.abs(planeDistance)).toBeLessThan(1e-3);
    expect(b).toBeGreaterThanOrEqual(0);
    expect(c).toBeGreaterThanOrEqual(0);
  });

  it('与 BVH 结果一致：距离相同，三角形下标只在并列时不同', () => {
    const bvh = buildBvh(sphere);
    const random = seeded(20261207);
    let mismatchedIndex = 0;

    for (let i = 0; i < 200; i++) {
      // 从包围球外的随机方向朝球心附近打，保证绝大多数射线都会命中
      const theta = random() * Math.PI * 2;
      const phi = Math.acos(2 * random() - 1);
      const origin: Vec3 = [
        300 * Math.sin(phi) * Math.cos(theta),
        300 * Math.cos(phi),
        300 * Math.sin(phi) * Math.sin(theta),
      ];
      const target: Vec3 = [(random() - 0.5) * 30, (random() - 0.5) * 30, (random() - 0.5) * 30];
      const direction: Vec3 = [
        target[0] - origin[0],
        target[1] - origin[1],
        target[2] - origin[2],
      ];

      const brute = raycastBruteForce(sphere, origin, direction);
      const fast = bvhFirst(bvh, origin, direction);

      if (!brute && !fast) continue;
      expect(brute).not.toBeNull();
      expect(fast).not.toBeNull();
      expect(Math.abs(brute!.distance - fast!.distance)).toBeLessThan(1e-3);

      if (brute!.triangleIndex !== fast!.faceIndex) {
        // 射线正好压在边/顶点上时两条路径可能选中相邻三角形，
        // 但此时两个命中必须等距，否则就是真 bug
        mismatchedIndex += 1;
        expect(Math.abs(brute!.distance - fast!.distance)).toBeLessThan(1e-5);
      }
    }

    // 200 条随机射线里并列命中应当极少；多了说明两边求交的判定不一致
    expect(mismatchedIndex).toBeLessThan(10);
  });

  it('与 BVH 的背面剔除行为一致（从内部向外都打不到）', () => {
    const bvh = buildBvh(sphere);
    const brute = raycastBruteForce(sphere, [0, 0, 0], [1, 1, 1]);
    const fast = bvhFirst(bvh, [0, 0, 0], [1, 1, 1]);
    expect(brute).toBeNull();
    expect(fast).toBeNull();

    // 关掉剔除后两边都应该命中且等距
    const bruteBoth = raycastBruteForce(sphere, [0, 0, 0], [1, 1, 1], { cullBackfaces: false });
    const fastBoth = bvhFirst(bvh, [0, 0, 0], [1, 1, 1], DoubleSide);
    expect(bruteBoth).not.toBeNull();
    expect(fastBoth).not.toBeNull();
    expect(Math.abs(bruteBoth!.distance - fastBoth!.distance)).toBeLessThan(1e-3);
  });

  it('方块：与 BVH 逐条一致', () => {
    const box = createBox(100);
    const bvh = buildBvh(box);
    const random = seeded(7);

    for (let i = 0; i < 60; i++) {
      const origin: Vec3 = [
        (random() - 0.5) * 400,
        (random() - 0.5) * 400,
        (random() - 0.5) * 400,
      ];
      const direction: Vec3 = [-origin[0], -origin[1], -origin[2]];
      const brute = raycastBruteForce(box, origin, direction);
      const fast = bvhFirst(bvh, origin, direction);
      expect(brute === null).toBe(fast === null);
      if (brute && fast) {
        expect(Math.abs(brute.distance - fast.distance)).toBeLessThan(1e-3);
      }
    }
  });
});
