import type { Vec3 } from '../types';
import { cross, distance, dot, sub } from '../math/vec3';

/** 两点距离，mm（MEAS-002） */
export function distance2(a: Vec3, b: Vec3): number {
  return distance(a, b);
}

export interface AngleResult {
  degrees: number;
  radians: number;
  /** 顶点处两条边是否有一条退化（长度为 0） */
  degenerate: boolean;
}

/**
 * 三点夹角：以 vertex 为顶点，a、vertex、c 构成夹角。
 * 使用 atan2(|cross|, dot) 而非 acos，在夹角接近 0/180 度时数值更稳定。
 */
export function angleAt(vertex: Vec3, a: Vec3, c: Vec3): AngleResult {
  const u = sub(a, vertex);
  const v = sub(c, vertex);
  const lu = Math.hypot(u[0], u[1], u[2]);
  const lv = Math.hypot(v[0], v[1], v[2]);
  if (lu < 1e-9 || lv < 1e-9) {
    return { degrees: 0, radians: 0, degenerate: true };
  }
  const c0 = cross(u, v);
  const radians = Math.atan2(Math.hypot(c0[0], c0[1], c0[2]), dot(u, v));
  return { degrees: (radians * 180) / Math.PI, radians, degenerate: false };
}

/** 三点共线判断，用于测角时给出提示 */
export function isCollinear(a: Vec3, b: Vec3, c: Vec3, epsDeg = 0.05): boolean {
  const { degrees } = angleAt(b, a, c);
  return degrees < epsDeg || degrees > 180 - epsDeg;
}

export interface ThicknessResult {
  /** 双面命中时的厚度，mm；单面命中为 null */
  thickness: number | null;
  hits: number;
}

/**
 * 局部近似测厚（MEAS-004）：沿给定轴双向发射线，取两侧首个命中点距离。
 *
 * 射线求交由引擎层注入（依赖 BVH），core 层只负责几何计算，
 * 因此这里接收一个纯函数式的 `cast` 回调，保持可测试性。
 */
export function measureThickness(
  origin: Vec3,
  axis: Vec3,
  maxDistance: number,
  cast: (origin: Vec3, direction: Vec3, maxDistance: number) => Vec3 | null,
): ThicknessResult {
  const forward = cast(origin, axis, maxDistance);
  const backward = cast(origin, [-axis[0], -axis[1], -axis[2]], maxDistance);
  if (!forward || !backward) {
    return { thickness: null, hits: (forward ? 1 : 0) + (backward ? 1 : 0) };
  }
  return { thickness: distance(forward, backward), hits: 2 };
}

/** 曲率估算：顶点一环邻域内法线变化率 / 平均边长，单位 1/mm（MEAS-005） */
export function estimateCurvature(normals: Vec3[], avgEdgeLength: number): number {
  if (normals.length < 2 || avgEdgeLength < 1e-9) return 0;
  const center = normals[0];
  let sum = 0;
  for (let i = 1; i < normals.length; i++) {
    const d = Math.min(1, Math.max(-1, dot(center, normals[i])));
    sum += Math.acos(d);
  }
  return sum / (normals.length - 1) / avgEdgeLength;
}
