import type { MeshData, Vec3 } from '../types';

/**
 * 暴力射线求交（Möller–Trumbore），逐三角形线性扫描。
 *
 * 存在的唯一理由是**对照**：BVH 拾取快，但"快多少"必须拿同一批射线、
 * 同一份几何、同一种背面剔除规则来比，否则数字没有意义。
 * 因此这里刻意不做任何加速，也不建索引结构。
 *
 * 与 three 的 `Raycaster` 语义对齐：
 * - 背面剔除默认开启（对应 `MeshStandardMaterial` 的 `FrontSide`）；
 * - 返回最近命中，`maxDistance` 对应 `raycaster.far`。
 */

export interface RayHit {
  distance: number;
  triangleIndex: number;
  point: Vec3;
  /** 三角形几何法线（单位向量），不做朝向翻转 */
  normal: Vec3;
}

export interface RaycastOptions {
  /** 默认 true：背面不参与求交，与 FrontSide 材质一致 */
  cullBackfaces?: boolean;
  /** 命中距离下限，默认 1e-6，用于避开自交 */
  near?: number;
  /** 命中距离上限，默认 Infinity */
  maxDistance?: number;
}

const EPSILON = 1e-12;

export function raycastBruteForce(
  data: MeshData,
  origin: Vec3,
  direction: Vec3,
  options: RaycastOptions = {},
): RayHit | null {
  const { position, index } = data;
  const cullBackfaces = options.cullBackfaces !== false;
  const near = options.near ?? 1e-6;
  const maxDistance = options.maxDistance ?? Infinity;

  const length = Math.hypot(direction[0], direction[1], direction[2]);
  if (!(length > 0)) return null;
  const dx = direction[0] / length;
  const dy = direction[1] / length;
  const dz = direction[2] / length;
  const ox = origin[0];
  const oy = origin[1];
  const oz = origin[2];

  const triangleCount = (index ? index.length : position.length / 3) / 3;
  let best = maxDistance;
  let bestIndex = -1;
  let bestNormal: Vec3 = [0, 0, 0];

  for (let t = 0; t < triangleCount; t++) {
    const a = index ? index[t * 3] : t * 3;
    const b = index ? index[t * 3 + 1] : t * 3 + 1;
    const c = index ? index[t * 3 + 2] : t * 3 + 2;

    const ax = position[a * 3];
    const ay = position[a * 3 + 1];
    const az = position[a * 3 + 2];
    const e1x = position[b * 3] - ax;
    const e1y = position[b * 3 + 1] - ay;
    const e1z = position[b * 3 + 2] - az;
    const e2x = position[c * 3] - ax;
    const e2y = position[c * 3 + 1] - ay;
    const e2z = position[c * 3 + 2] - az;

    // p = dir × e2
    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;

    // 退化三角形（det≈0）与射线共面，直接跳过
    if (cullBackfaces ? det < EPSILON : Math.abs(det) < EPSILON) continue;

    const inv = 1 / det;
    const tx = ox - ax;
    const ty = oy - ay;
    const tz = oz - az;
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) continue;

    // q = t × e1
    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < 0 || u + v > 1) continue;

    const distance = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (distance < near || distance >= best) continue;

    best = distance;
    bestIndex = t;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const nLength = Math.hypot(nx, ny, nz);
    bestNormal = nLength > 0 ? [nx / nLength, ny / nLength, nz / nLength] : [0, 0, 0];
  }

  if (bestIndex < 0) return null;

  return {
    distance: best,
    triangleIndex: bestIndex,
    point: [ox + dx * best, oy + dy * best, oz + dz * best],
    normal: bestNormal,
  };
}
