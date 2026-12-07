import { FrontSide, Ray } from 'three';
import type { BufferGeometry } from 'three';
import { raycastBruteForce } from '@/core/geometry/bruteForceRaycast';
import type { MeshData, Vec3 } from '@/core/types';

/**
 * 拾取耗时对照：BVH vs 暴力线性扫描。
 *
 * 公平性是这个模块的全部意义所在，因此三条约束写死在这里：
 * 1. **同一批射线**：先确定性生成射线数组，两条路径各跑一遍，不允许各自随机；
 * 2. **同一份几何**：BVH 用模型当前的全分辨率几何，暴力用同一份 MeshData；
 * 3. **同一种剔除规则**：都按 FrontSide 处理背面。
 *
 * 结果里同时给出命中一致性——只快不对的加速结构没有意义。
 */

export interface PickBenchmarkResult {
  rays: number;
  triangles: number;
  bvhMs: number;
  bruteMs: number;
  /** bruteMs / bvhMs，保留两位小数 */
  speedup: number;
  /** 两条路径都命中的射线数 */
  hits: number;
  /** 一边命中一边落空的射线数；应当为 0 */
  presenceMismatch: number;
  /** 都命中但三角形下标不同的射线数（并列命中，正常情况下极少） */
  indexMismatch: number;
  /** 都命中时距离差的最大值，mm */
  maxDistanceDelta: number;
  /** 每条射线平均耗时，µs */
  bvhUsPerRay: number;
  bruteUsPerRay: number;
}

export interface PickBenchmarkOptions {
  rays?: number;
  seed?: number;
  /** 预热射线数，避免把 JIT 编译时间算进第一条路径 */
  warmup?: number;
}

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/**
 * 生成一批"绝大多数会命中"的射线。
 *
 * 原点放在包围球外 2 倍半径处，方向指向包围盒内的随机点——
 * 这样既覆盖正面也覆盖掠射角，又不会大量落空导致两条路径都在空转。
 */
function generateRays(data: MeshData, count: number, seed: number): { origin: Vec3; direction: Vec3 }[] {
  const { position } = data;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < position.length; i += 3) {
    minX = Math.min(minX, position[i]);
    minY = Math.min(minY, position[i + 1]);
    minZ = Math.min(minZ, position[i + 2]);
    maxX = Math.max(maxX, position[i]);
    maxY = Math.max(maxY, position[i + 1]);
    maxZ = Math.max(maxZ, position[i + 2]);
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const cz = (minZ + maxZ) / 2;
  const radius = Math.max(Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2, 1e-6);
  const sx = (maxX - minX) / 2;
  const sy = (maxY - minY) / 2;
  const sz = (maxZ - minZ) / 2;

  const random = seeded(seed);
  const rays: { origin: Vec3; direction: Vec3 }[] = [];
  for (let i = 0; i < count; i++) {
    const theta = random() * Math.PI * 2;
    const phi = Math.acos(2 * random() - 1);
    const origin: Vec3 = [
      cx + radius * 2 * Math.sin(phi) * Math.cos(theta),
      cy + radius * 2 * Math.cos(phi),
      cz + radius * 2 * Math.sin(phi) * Math.sin(theta),
    ];
    const target: Vec3 = [
      cx + (random() * 2 - 1) * sx * 0.6,
      cy + (random() * 2 - 1) * sy * 0.6,
      cz + (random() * 2 - 1) * sz * 0.6,
    ];
    rays.push({
      origin,
      direction: [target[0] - origin[0], target[1] - origin[1], target[2] - origin[2]],
    });
  }
  return rays;
}

export function benchmarkPicking(
  data: MeshData,
  geometry: BufferGeometry,
  options: PickBenchmarkOptions = {},
): PickBenchmarkResult {
  const count = options.rays ?? 500;
  const warmup = options.warmup ?? 50;
  const rays = generateRays(data, count + warmup, options.seed ?? 20261207);

  const boundsTree = (geometry as { boundsTree?: { raycastFirst: (ray: Ray, side: unknown) => { distance: number; faceIndex?: number } | null } })
    .boundsTree;
  if (!boundsTree) throw new Error('几何体没有 BVH，无法做拾取对照');

  const ray = new Ray();
  const runBvh = (from: number, to: number): number[] => {
    const distances: number[] = [];
    for (let i = from; i < to; i++) {
      const { origin, direction } = rays[i];
      ray.origin.set(origin[0], origin[1], origin[2]);
      ray.direction.set(direction[0], direction[1], direction[2]).normalize();
      const hit = boundsTree.raycastFirst(ray, FrontSide);
      distances.push(hit ? hit.distance : -1);
    }
    return distances;
  };

  const runBrute = (from: number, to: number): number[] => {
    const distances: number[] = [];
    for (let i = from; i < to; i++) {
      const { origin, direction } = rays[i];
      const hit = raycastBruteForce(data, origin, direction);
      distances.push(hit ? hit.distance : -1);
    }
    return distances;
  };

  // 预热：让两条路径都先编译好热路径，否则先跑的那条会背 JIT 的锅
  runBvh(0, warmup);
  runBrute(0, warmup);

  const bvhStart = performance.now();
  const bvhDistances = runBvh(warmup, warmup + count);
  const bvhMs = performance.now() - bvhStart;

  const bruteStart = performance.now();
  const bruteDistances = runBrute(warmup, warmup + count);
  const bruteMs = performance.now() - bruteStart;

  let hits = 0;
  let presenceMismatch = 0;
  let indexMismatch = 0;
  let maxDistanceDelta = 0;

  for (let i = 0; i < count; i++) {
    const a = bvhDistances[i];
    const b = bruteDistances[i];
    if (a < 0 && b < 0) continue;
    if (a < 0 || b < 0) {
      presenceMismatch += 1;
      continue;
    }
    hits += 1;
    maxDistanceDelta = Math.max(maxDistanceDelta, Math.abs(a - b));
  }

  // 下标一致性单独再跑一遍：只在两条路径都命中的射线上比
  for (let i = 0; i < count; i++) {
    if (bvhDistances[i] < 0 || bruteDistances[i] < 0) continue;
    const { origin, direction } = rays[warmup + i];
    ray.origin.set(origin[0], origin[1], origin[2]);
    ray.direction.set(direction[0], direction[1], direction[2]).normalize();
    const fast = boundsTree.raycastFirst(ray, FrontSide);
    const slow = raycastBruteForce(data, origin, direction);
    if (fast && slow && fast.faceIndex !== slow.triangleIndex) indexMismatch += 1;
  }

  const triangles = (data.index ? data.index.length : data.position.length / 3) / 3;
  const safeBvh = Math.max(bvhMs, 1e-6);

  return {
    rays: count,
    triangles,
    bvhMs: Number(bvhMs.toFixed(3)),
    bruteMs: Number(bruteMs.toFixed(3)),
    speedup: Number((bruteMs / safeBvh).toFixed(2)),
    hits,
    presenceMismatch,
    indexMismatch,
    maxDistanceDelta: Number(maxDistanceDelta.toFixed(6)),
    bvhUsPerRay: Number(((bvhMs / count) * 1000).toFixed(2)),
    bruteUsPerRay: Number(((bruteMs / count) * 1000).toFixed(2)),
  };
}
