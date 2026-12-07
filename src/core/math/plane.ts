import type { PlaneLike, Vec3 } from '../types';
import { distance, dot, lerp, normalize } from './vec3';

/** 由法线与平面上一点构造平面（n · p + constant = 0） */
export function fromNormalAndPoint(normal: Vec3, point: Vec3): PlaneLike {
  const n = normalize(normal);
  return { normal: n, constant: -dot(n, point) };
}

/** 三点构面；三点共线时返回 null */
export function fromThreePoints(a: Vec3, b: Vec3, c: Vec3): PlaneLike | null {
  const nRaw = [
    (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
    (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]),
  ] as Vec3;
  const len = Math.hypot(nRaw[0], nRaw[1], nRaw[2]);
  if (len < 1e-12) return null;
  return fromNormalAndPoint(nRaw, a);
}

/** 有符号距离：正表示在法线正侧 */
export function signedDistance(plane: PlaneLike, p: Vec3): number {
  return dot(plane.normal, p) + plane.constant;
}

/** 翻转平面朝向 */
export function flip(plane: PlaneLike): PlaneLike {
  return { normal: [-plane.normal[0], -plane.normal[1], -plane.normal[2]], constant: -plane.constant };
}

/**
 * 三角形与平面求交。
 *
 * 返回线段端点，或 null（无交、共面、或仅顶点接触的退化情况）。
 * eps 建议取包围盒对角线的 1e-7 量级，避免大坐标下的浮点抖动。
 */
export function intersectTriangle(
  plane: PlaneLike,
  p0: Vec3,
  p1: Vec3,
  p2: Vec3,
  eps = 1e-6,
): [Vec3, Vec3] | null {
  const d0 = signedDistance(plane, p0);
  const d1 = signedDistance(plane, p1);
  const d2 = signedDistance(plane, p2);

  // 同侧快速剔除
  if ((d0 > eps && d1 > eps && d2 > eps) || (d0 < -eps && d1 < -eps && d2 < -eps)) return null;

  const onPlane: Vec3[] = [];
  // 必须复制：调用方（如截面提取）会复用顶点数组作为临时变量，
  // 直接返回引用会在下一轮迭代被覆盖，导致所有交点粘在同一个位置上。
  const copy = (p: Vec3): Vec3 => [p[0], p[1], p[2]];
  if (Math.abs(d0) <= eps) onPlane.push(copy(p0));
  if (Math.abs(d1) <= eps) onPlane.push(copy(p1));
  if (Math.abs(d2) <= eps) onPlane.push(copy(p2));

  // 整个三角形共面：不产出线段，否则会得到大量零长度碎片
  if (onPlane.length === 3) return null;

  const crossings: Vec3[] = [];
  const edges: Array<[Vec3, Vec3, number, number]> = [
    [p0, p1, d0, d1],
    [p1, p2, d1, d2],
    [p2, p0, d2, d0],
  ];

  for (const [a, b, da, db] of edges) {
    // 严格跨越才插值；端点落在平面上的情况由 onPlane 统一收集
    if ((da > eps && db < -eps) || (da < -eps && db > eps)) {
      const t = da / (da - db);
      crossings.push(lerp(a, b, t));
    }
  }

  for (const p of onPlane) {
    // 与已求交点去重（顶点同时属于两条边时会被重复收集）
    if (!crossings.some((c) => distance(c, p) <= eps)) crossings.push(p);
  }

  if (crossings.length < 2) return null;

  // 多于两点时取距离最远的两个，保证线段有效
  let best: [Vec3, Vec3] = [crossings[0], crossings[1]];
  let bestLen = distance(best[0], best[1]);
  for (let i = 0; i < crossings.length; i++) {
    for (let j = i + 1; j < crossings.length; j++) {
      const len = distance(crossings[i], crossings[j]);
      if (len > bestLen) {
        bestLen = len;
        best = [crossings[i], crossings[j]];
      }
    }
  }

  return bestLen <= eps ? null : best;
}
