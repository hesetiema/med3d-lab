import type { MeshData, Vec3 } from '../types';
import { anyOrthogonal, cross, dot, length, lerp, normalize, sub } from '../math/vec3';

/**
 * 干涉检测的几何基础（纯 TS，零 three 依赖）。
 *
 * 这里只做"三角形对是否相交"与"点是否在网格内部"两件事，
 * 加速全部交给上层（three-mesh-bvh）。保留暴力实现的价值在于：
 * 它是 BVH 加速路径的**参照实现**——单测里用小网格断言两条路径结果一致，
 * 这样 BVH 版本一旦算错会被立刻抓出来，而不是等上线后靠肉眼发现。
 *
 * 判定口径（刻意为之，与"接触"区分）：
 * - 两条交线段的重叠长度必须 > eps 才算相交；恰好接触（重叠长度 0）不算；
 * - 共面三角形要求有正面积重叠或边严格交叉，贴边不算。
 * 这样可以避免"共享一条边的相邻三角形"被误判为干涉。
 */

export type Triangle = [Vec3, Vec3, Vec3];

const DEFAULT_EPS = 1e-7;

interface PlaneEq {
  /** 单位法线 */
  n: Vec3;
  /** 平面方程 n · p = d */
  d: number;
}

function planeOf(t: Triangle): PlaneEq | null {
  const n = cross(sub(t[1], t[0]), sub(t[2], t[0]));
  const len = length(n);
  if (len < 1e-14) return null; // 退化三角形不参与判定
  const unit: Vec3 = [n[0] / len, n[1] / len, n[2] / len];
  return { n: unit, d: dot(unit, t[0]) };
}

function signedDistances(plane: PlaneEq, t: Triangle): [number, number, number] {
  return [
    dot(plane.n, t[0]) - plane.d,
    dot(plane.n, t[1]) - plane.d,
    dot(plane.n, t[2]) - plane.d,
  ];
}

/**
 * 所有顶点都严格落在平面同一侧。
 *
 * 注意"严格"二字：只要有一个顶点恰好落在平面上（|d| ≤ eps）就不能提前排除。
 * 一个三角形可能有两个顶点在平面上、一个在平面外——它与平面的交集是一条完整的边，
 * 初版把这种情况当成"同侧"直接返回 false，导致十字交叉的三角形被漏判。
 */
function allStrictlyOnOneSide(d: number[], eps: number): boolean {
  let positive = 0;
  let negative = 0;
  for (const v of d) {
    if (v > eps) positive += 1;
    else if (v < -eps) negative += 1;
  }
  return positive === d.length || negative === d.length;
}

/** 三角形与平面的交线段；只有一个交点（相切）时返回 null */
function clipToPlane(t: Triangle, d: number[], eps: number): [Vec3, Vec3] | null {
  const points: Vec3[] = [];
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3;
    const di = d[i];
    const dj = d[j];
    if (Math.abs(di) <= eps) points.push(t[i]);
    if ((di > eps && dj < -eps) || (di < -eps && dj > eps)) {
      points.push(lerp(t[i], t[j], di / (di - dj)));
    }
  }
  if (points.length < 2) return null;

  // 取相距最远的一对，去掉因顶点落在平面上产生的重复点
  let best = -1;
  let bi = 0;
  let bj = 1;
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const gap = length(sub(points[i], points[j]));
      if (gap > best) {
        best = gap;
        bi = i;
        bj = j;
      }
    }
  }
  if (best <= eps) return null;
  return [points[bi], points[bj]];
}

/** 两条共线线段的重叠长度是否超过 eps */
function segmentsOverlap(
  a: [Vec3, Vec3],
  b: [Vec3, Vec3],
  direction: Vec3,
  eps: number,
): boolean {
  const len = length(direction);
  if (len < 1e-12) return false; // 两平面平行：前面已排除，这里兜底
  const axis: Vec3 = [direction[0] / len, direction[1] / len, direction[2] / len];

  const a0 = dot(axis, a[0]);
  const a1 = dot(axis, a[1]);
  const b0 = dot(axis, b[0]);
  const b1 = dot(axis, b[1]);
  const overlap = Math.min(Math.max(a0, a1), Math.max(b0, b1)) - Math.max(Math.min(a0, a1), Math.min(b0, b1));
  return overlap > eps;
}

function orient2D(a: [number, number], b: [number, number], c: [number, number]): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsProperlyIntersect2D(
  p1: [number, number],
  p2: [number, number],
  p3: [number, number],
  p4: [number, number],
  eps: number,
): boolean {
  const d1 = orient2D(p3, p4, p1);
  const d2 = orient2D(p3, p4, p2);
  const d3 = orient2D(p1, p2, p3);
  const d4 = orient2D(p1, p2, p4);
  const first = (d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps);
  const second = (d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps);
  return first && second;
}

function pointStrictlyInside2D(
  p: [number, number],
  t: Array<[number, number]>,
  eps: number,
): boolean {
  const d1 = orient2D(t[0], t[1], p);
  const d2 = orient2D(t[1], t[2], p);
  const d3 = orient2D(t[2], t[0], p);
  const allPositive = d1 > eps && d2 > eps && d3 > eps;
  const allNegative = d1 < -eps && d2 < -eps && d3 < -eps;
  return allPositive || allNegative;
}

/** 共面三角形的正面积重叠判定 */
function coplanarOverlap(a: Triangle, b: Triangle, n: Vec3, eps: number): boolean {
  const u = anyOrthogonal(n);
  const v = normalize(cross(n, u));
  const project = (t: Triangle): Array<[number, number]> =>
    t.map((p) => [dot(u, p), dot(v, p)] as [number, number]);

  const A = project(a);
  const B = project(b);

  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      if (
        segmentsProperlyIntersect2D(A[i], A[(i + 1) % 3], B[j], B[(j + 1) % 3], eps)
      ) {
        return true;
      }
    }
  }
  // 边都不交叉但仍可能是一个三角形完全落在另一个内部
  return pointStrictlyInside2D(A[0], B, eps) || pointStrictlyInside2D(B[0], A, eps);
}

/**
 * 三角形—三角形相交（Möller 思路的平面分类实现）。
 *
 * 步骤：两个三角形各自被对方所在平面分类 → 同侧直接排除 →
 * 共面走 2D 重叠，否则把两边都裁成交线段，再看两条共线线段是否重叠。
 */
export function trianglesIntersect(a: Triangle, b: Triangle, eps = DEFAULT_EPS): boolean {
  const planeA = planeOf(a);
  const planeB = planeOf(b);
  if (!planeA || !planeB) return false;

  const distBtoA = signedDistances(planeA, b);
  if (allStrictlyOnOneSide(distBtoA, eps)) return false;
  const distAtoB = signedDistances(planeB, a);
  if (allStrictlyOnOneSide(distAtoB, eps)) return false;

  const coplanar =
    distBtoA.every((v) => Math.abs(v) <= eps) || distAtoB.every((v) => Math.abs(v) <= eps);
  if (coplanar) return coplanarOverlap(a, b, planeA.n, eps);

  const segmentA = clipToPlane(a, distAtoB, eps);
  const segmentB = clipToPlane(b, distBtoA, eps);
  if (!segmentA || !segmentB) return false;

  return segmentsOverlap(segmentA, segmentB, cross(planeA.n, planeB.n), eps);
}

/** 取网格的第 t 个三角形；索引越界时返回 null */
export function getTriangle(mesh: MeshData, t: number): Triangle | null {
  const { position, index } = mesh;
  const vertexCount = Math.floor(position.length / 3);
  const i0 = index ? index[t * 3] : t * 3;
  const i1 = index ? index[t * 3 + 1] : t * 3 + 1;
  const i2 = index ? index[t * 3 + 2] : t * 3 + 2;
  if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) return null;
  return [
    [position[i0 * 3], position[i0 * 3 + 1], position[i0 * 3 + 2]],
    [position[i1 * 3], position[i1 * 3 + 1], position[i1 * 3 + 2]],
    [position[i2 * 3], position[i2 * 3 + 1], position[i2 * 3 + 2]],
  ];
}

export function triangleCount(mesh: MeshData): number {
  return mesh.index
    ? Math.floor(mesh.index.length / 3)
    : Math.floor(mesh.position.length / 9);
}

/**
 * 暴力统计相交三角形对数量。复杂度 O(Na × Nb)，只用于小网格与单测，
 * 生产路径走 BVH（见 `boolean/interference.ts`）。
 */
export function countIntersectingTrianglePairs(
  a: MeshData,
  b: MeshData,
  eps = DEFAULT_EPS,
): number {
  const na = triangleCount(a);
  const nb = triangleCount(b);
  let pairs = 0;
  for (let i = 0; i < na; i++) {
    const ta = getTriangle(a, i);
    if (!ta) continue;
    for (let j = 0; j < nb; j++) {
      const tb = getTriangle(b, j);
      if (!tb) continue;
      if (trianglesIntersect(ta, tb, eps)) pairs++;
    }
  }
  return pairs;
}

/** 射线与三角形的交点参数 t（双面，无背面剔除）；不相交返回 null */
function rayTriangle(
  origin: Vec3,
  dir: Vec3,
  t: Triangle,
): number | null {
  const e1 = sub(t[1], t[0]);
  const e2 = sub(t[2], t[0]);
  const p = cross(dir, e2);
  const det = dot(e1, p);
  if (Math.abs(det) < 1e-14) return null;
  const inv = 1 / det;
  const tv = sub(origin, t[0]);
  const u = dot(tv, p) * inv;
  if (u < 0 || u > 1) return null;
  const q = cross(tv, e1);
  const v = dot(dir, q) * inv;
  if (v < 0 || u + v > 1) return null;
  const distance = dot(e2, q) * inv;
  return distance > 1e-9 ? distance : null;
}

/** 射线穿过的三角形数量（奇偶法判内外的前提） */
export function countRayCrossings(
  mesh: MeshData,
  origin: Vec3,
  dir: Vec3,
): number {
  const n = triangleCount(mesh);
  let crossings = 0;
  for (let i = 0; i < n; i++) {
    const t = getTriangle(mesh, i);
    if (!t) continue;
    if (rayTriangle(origin, dir, t) !== null) crossings++;
  }
  return crossings;
}

/**
 * 射线方向取 (1,2,3) 归一化：与任何坐标轴都不对齐，
 * 降低射线恰好穿过顶点或棱的概率（奇偶法最常见的失效原因）。
 */
export const PROBE_DIRECTION: Vec3 = normalize([1, 2, 3]);

/**
 * 点是否在网格内部（射线奇偶法）。
 *
 * 只对**闭合且绕向一致**的网格有定义；非闭合网格请勿调用
 * （判定结果会随射线方向变化，没有任何意义）。
 */
export function pointInMesh(point: Vec3, mesh: MeshData, dir: Vec3 = PROBE_DIRECTION): boolean {
  return countRayCrossings(mesh, point, dir) % 2 === 1;
}
