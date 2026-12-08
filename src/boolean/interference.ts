import { DoubleSide, Matrix4, Ray, Vector3 } from 'three';
import type { Triangle as ThreeTriangle } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import type { MeshData } from '@/core/types';
import { PROBE_DIRECTION, trianglesIntersect, type Triangle } from '@/core/geometry/overlap';
import { computeMeshStats } from '@/core/geometry/meshStats';
import { validateForCSG } from '@/core/mesh/topology';
import { booleanOperate } from './csg';
import { disposeGeometry, toBufferGeometry } from './geometry';

/**
 * 干涉检测（植入物 / 器械 vs 骨骼）。
 *
 * 分两级，代价差两个数量级：
 * 1. `detectSurfaceIntersection` —— 只判定"两个表面有没有三角形相交"，
 *    用 BVH 双向遍历剪枝，50 万面级可以做到拖动时实时响应；
 * 2. `analyzeInterference` —— 在 1 的基础上补齐包含关系与干涉体积（走 CSG）。
 *
 * 口径说明（面试常被追问，这里写死）：
 * - **表面相交** ≠ **干涉**。一个物体完全落在另一个内部时，表面没有任何三角形相交，
 *   但它确实重叠了。因此必须单独判定包含关系，否则"螺钉完全埋进骨内"会被漏判。
 * - **接触**（交线段重叠长度为 0）不算相交，见 `core/geometry/overlap` 的口径。
 * - 干涉体积只在两个输入都是闭合流形时有意义，否则为 null 并给出原因。
 */

export interface SurfaceIntersection {
  intersects: boolean;
  /** 相交三角形对数量 */
  pairs: number;
  ms: number;
}

export interface InterferenceResult {
  surfacesIntersect: boolean;
  intersectingPairs: number;
  /** 存在完全包含关系；仅在表面不相交时才有意义 */
  contained: boolean;
  container: 'a-contains-b' | 'b-contains-a' | null;
  /** 综合结论：表面相交 或 存在包含 */
  interferes: boolean;
  /** 干涉体积，mm³；输入非闭合或 CSG 失败时为 null */
  volume: number | null;
  /** volume 为 null 的原因 */
  volumeUnavailableReasons: string[];
  ms: number;
}

export interface PenetrationDepthResult {
  /** 与 target 顶点一一对应的穿透深度（mm）；未落入 reference 内部的顶点为 0 */
  depths: Float32Array;
  maxDepth: number;
  meanDepth: number;
  penetratingVertices: number;
  ms: number;
}

const IDENTITY = new Matrix4();

function toTriangle(triangle: ThreeTriangle): Triangle {
  const { a, b, c } = triangle;
  return [
    [a.x, a.y, a.z],
    [b.x, b.y, b.z],
    [c.x, c.y, c.z],
  ];
}

/**
 * 表面相交检测（快速路径）。
 *
 * BVH 只负责**剪枝**：候选三角形对仍然交给 `core/geometry/overlap` 的
 * `trianglesIntersect` 判定。这样加速路径与暴力参照实现用的是同一个谓词，
 * 单测可以断言两条路径的相交对数量完全一致。
 *
 * `earlyExit` 为 true 时一旦命中就返回，用于拖动过程中的实时状态灯；
 * 为 false 时统计全部相交对，用于给出"干涉面积有多大"的量化参考。
 */
export function detectSurfaceIntersection(
  a: MeshData,
  b: MeshData,
  earlyExit = false,
): SurfaceIntersection {
  const started = performance.now();
  const geometryA = toBufferGeometry(a);
  const geometryB = toBufferGeometry(b);

  let pairs = 0;
  try {
    const bvhA = new MeshBVH(geometryA);
    const bvhB = new MeshBVH(geometryB);
    bvhA.bvhcast(bvhB, IDENTITY, {
      intersectsTriangles: (triA, triB) => {
        if (trianglesIntersect(toTriangle(triA), toTriangle(triB))) {
          pairs += 1;
          if (earlyExit) return true; // 提前结束遍历
        }
        return false;
      },
    });
  } finally {
    disposeGeometry(geometryA);
    disposeGeometry(geometryB);
  }

  return { intersects: pairs > 0, pairs, ms: performance.now() - started };
}

/** 射线奇偶法判断点是否在闭合网格内部；null 表示多个探测点结论不一致 */
function probeInside(bvh: MeshBVH, points: Vector3[]): boolean | null {
  const direction = new Vector3(PROBE_DIRECTION[0], PROBE_DIRECTION[1], PROBE_DIRECTION[2]);
  let inside = 0;
  let outside = 0;
  for (const point of points) {
    const ray = new Ray(point, direction);
    // DoubleSide：奇偶法必须数全部交点，不能做背面剔除
    const hits = bvh.raycast(ray, DoubleSide);
    if (hits.length % 2 === 1) inside += 1;
    else outside += 1;
  }
  if (inside > 0 && outside > 0) return null;
  return inside > 0;
}

function sampleProbePoints(mesh: MeshData): Vector3[] {
  const count = Math.floor(mesh.position.length / 3);
  if (count === 0) return [];
  // 取首、中、尾三个顶点：单个顶点恰好落在对方表面上时奇偶法会失效，三点投票可以暴露这种情况
  const indices = [0, Math.floor(count / 2), count - 1];
  return indices.map(
    (i) => new Vector3(mesh.position[i * 3], mesh.position[i * 3 + 1], mesh.position[i * 3 + 2]),
  );
}

/**
 * 完整干涉分析：表面相交 + 包含关系 + 干涉体积。
 *
 * @param computeVolume 为 false 时跳过 CSG（只做判定），用于不需要体积的场景
 */
export function analyzeInterference(
  a: MeshData,
  b: MeshData,
  options: { labels?: [string, string]; computeVolume?: boolean } = {},
): InterferenceResult {
  const started = performance.now();
  const [labelA, labelB] = options.labels ?? ['A', 'B'];
  const computeVolume = options.computeVolume ?? true;

  const surface = detectSurfaceIntersection(a, b);

  let contained = false;
  let container: InterferenceResult['container'] = null;
  if (!surface.intersects) {
    // 两个闭合曲面若表面完全不相交，只可能是"一个在另一个内部"或"完全分离"
    const geometryA = toBufferGeometry(a);
    const geometryB = toBufferGeometry(b);
    try {
      const bvhA = new MeshBVH(geometryA);
      const bvhB = new MeshBVH(geometryB);
      const bInA = probeInside(bvhA, sampleProbePoints(b));
      const aInB = probeInside(bvhB, sampleProbePoints(a));
      if (bInA === true && aInB !== true) {
        contained = true;
        container = 'a-contains-b';
      } else if (aInB === true && bInA !== true) {
        contained = true;
        container = 'b-contains-a';
      }
    } finally {
      disposeGeometry(geometryA);
      disposeGeometry(geometryB);
    }
  }

  let volume: number | null = null;
  const volumeUnavailableReasons: string[] = [];

  if (!computeVolume) {
    volumeUnavailableReasons.push('未请求体积计算');
  } else if (!surface.intersects && !contained) {
    volume = 0; // 明确不相干涉及不包含时，体积就是 0，不必跑 CSG
  } else {
    const checkA = validateForCSG(a);
    const checkB = validateForCSG(b);
    if (!checkA.valid) volumeUnavailableReasons.push(...checkA.reasons.map((r) => `${labelA}：${r}`));
    if (!checkB.valid) volumeUnavailableReasons.push(...checkB.reasons.map((r) => `${labelB}：${r}`));

    if (volumeUnavailableReasons.length === 0) {
      const intersection = booleanOperate(a, b, 'intersect', { labels: [labelA, labelB] });
      if (!intersection.ok || !intersection.data) {
        volumeUnavailableReasons.push(...intersection.reasons);
      } else if (intersection.triangles === 0) {
        volume = 0;
      } else {
        const stats = computeMeshStats(intersection.data);
        if (stats.volume === null) {
          volumeUnavailableReasons.push('交集网格不是闭合流形，体积无定义');
        } else {
          volume = stats.volume;
        }
      }
    }
  }

  return {
    surfacesIntersect: surface.intersects,
    intersectingPairs: surface.pairs,
    contained,
    container,
    interferes: surface.intersects || contained,
    volume,
    volumeUnavailableReasons,
    ms: performance.now() - started,
  };
}

/**
 * 逐顶点穿透深度分析（target 相对于 reference）：
 * 对 target 的每个顶点先用奇偶法判定是否落入 reference 内部，
 * 若在内部则通过 reference 的 BVH 求到表面的最近欧氏距离作为穿透深度（mm）。
 */
export function computePenetrationDepth(
  target: MeshData,
  reference: MeshData,
): PenetrationDepthResult {
  const started = performance.now();
  const vertexCount = Math.floor(target.position.length / 3);
  const depths = new Float32Array(vertexCount);
  if (vertexCount === 0 || reference.position.length === 0) {
    return { depths, maxDepth: 0, meanDepth: 0, penetratingVertices: 0, ms: 0 };
  }

  const refGeom = toBufferGeometry(reference);
  let maxDepth = 0;
  let sumDepth = 0;
  let penetratingVertices = 0;

  try {
    const bvh = new MeshBVH(refGeom);
    const point = new Vector3();
    const probeDir = new Vector3(PROBE_DIRECTION[0], PROBE_DIRECTION[1], PROBE_DIRECTION[2]);
    const ray = new Ray(point, probeDir);
    const closestTarget = { point: new Vector3(), distance: 0, faceIndex: 0 };

    for (let v = 0; v < vertexCount; v++) {
      point.set(
        target.position[v * 3],
        target.position[v * 3 + 1],
        target.position[v * 3 + 2],
      );
      ray.origin.copy(point);
      const hits = bvh.raycast(ray, DoubleSide);
      if (countUniqueHits(hits) % 2 === 1) {
        const hit = bvh.closestPointToPoint(point, closestTarget);
        const d = hit ? hit.distance : 0;
        depths[v] = d;
        if (d > maxDepth) maxDepth = d;
        sumDepth += d;
        penetratingVertices += 1;
      }
    }
  } finally {
    disposeGeometry(refGeom);
  }

  return {
    depths,
    maxDepth,
    meanDepth: penetratingVertices > 0 ? sumDepth / penetratingVertices : 0,
    penetratingVertices,
    ms: performance.now() - started,
  };
}

/** 射线恰好穿过共享边/顶点时会产生等距重复命中，按距离去重后再做奇偶判定 */
function countUniqueHits(hits: Array<{ distance: number }>): number {
  if (hits.length <= 1) return hits.length;
  hits.sort((a, b) => a.distance - b.distance);
  let unique = 1;
  let lastDist = hits[0].distance;
  for (let i = 1; i < hits.length; i++) {
    if (hits[i].distance - lastDist > 1e-5) {
      unique += 1;
      lastDist = hits[i].distance;
    }
  }
  return unique;
}
