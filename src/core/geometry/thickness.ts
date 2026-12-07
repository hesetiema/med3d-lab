import type { MeshData, Vec3 } from '../types';

/**
 * 顶点厚度场（MEAS-004 的正式实现）。
 *
 * 早先的 `measureThickness` 只发一条沿法线的双向射线：一旦这条射线恰好擦过边缘、
 * 或者模型局部不是"两片平行表面"，读数就会缺失或明显偏小。这里改成**锥形采样兜底**：
 *
 *   1. 首选中心射线（沿内法线 −n）：命中就直接采用；
 *   2. 中心射线未命中（开放边界、射线擦边而过）时，在半角 θ 的圆锥面上取 N 条射线，
 *      取其中**最短**的命中距离作为该顶点的厚度。
 *
 * 为什么不是"永远取圆锥内最短"：那会让凸实体系统性偏薄——实心球上锥面射线的弦长是
 * 2R·cosθ，θ=30° 时直接少 13%，而这 13% 与模型无关、无法在读数里补偿。
 * "中心优先 + 锥形兜底"在光滑曲面上没有偏差，只在单条射线会失效的地方才退让。
 *
 * 代价是每个顶点最多 N+1 次射线求交，所以射线函数由引擎层注入（走 BVH），
 * core 层保持零依赖、可单测。
 */

export type CastFn = (origin: Vec3, direction: Vec3, maxDistance: number) => number | null;

export interface ThicknessOptions {
  /** 圆锥半角，度。0 退化为单条法线射线 */
  coneAngleDeg: number;
  /** 圆锥面上的采样数（不含中心射线） */
  ringSamples: number;
  maxDistance: number;
  /** 起点沿内法线的偏移，避免打到自己所在的表面 */
  selfOffset: number;
  /**
   * 起点沿切向的微小偏移，mm。
   *
   * 射线求交在"射线恰好穿过对侧顶点或边"时会漏交：包围该顶点的所有三角形
   * 都恰好落在重心坐标的边界上，浮点误差让它们全部判为不相交，射线于是
   * 穿到更远的那一片才停下——实测会在空心球上造出 1/2212 个 90 mm 的假尖峰。
   * 切向偏一点就不会再正好压在顶点上，代价可以忽略（1e-4 mm 量级）。
   */
  originJitter: number;
}

export const DEFAULT_THICKNESS_OPTIONS: ThicknessOptions = {
  coneAngleDeg: 30,
  ringSamples: 6,
  maxDistance: 500,
  selfOffset: 1e-3,
  originJitter: 1e-4,
};

export interface ThicknessField {
  /** 每顶点厚度，mm；无效顶点为 0 */
  values: Float32Array;
  /** 1 表示该顶点有厚度读数 */
  valid: Uint8Array;
  /** 1 表示该顶点的读数来自锥形兜底而非中心射线（单条射线不可靠的区域） */
  fallback: Uint8Array;
  vertexCount: number;
  /** 实际发射的射线总数 */
  rays: number;
  ms: number;
}

export function computeVertexThickness(
  data: MeshData,
  normals: Float32Array,
  cast: CastFn,
  options: Partial<ThicknessOptions> = {},
): ThicknessField {
  const started = performance.now();
  const config = { ...DEFAULT_THICKNESS_OPTIONS, ...options };
  const position = data.position;
  const vertexCount = position.length / 3;
  const values = new Float32Array(vertexCount);
  const valid = new Uint8Array(vertexCount);
  const fallback = new Uint8Array(vertexCount);

  const theta = (Math.min(85, Math.max(0, config.coneAngleDeg)) * Math.PI) / 180;
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);
  const ring = Math.max(0, Math.floor(config.ringSamples));
  let rays = 0;

  for (let v = 0; v < vertexCount; v++) {
    const nx = normals[v * 3];
    const ny = normals[v * 3 + 1];
    const nz = normals[v * 3 + 2];
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) continue;
    const length = Math.hypot(nx, ny, nz);
    if (length < 1e-9) continue;

    // 内法线方向：厚度要穿过实体，而不是朝外
    const dx = -nx / length;
    const dy = -ny / length;
    const dz = -nz / length;

    const [tx, ty, tz] = perpendicular(dx, dy, dz);
    const bx = dy * tz - dz * ty;
    const by = dz * tx - dx * tz;
    const bz = dx * ty - dy * tx;

    // 切向偏移方向按顶点哈希取伪随机角：固定方向会与某些网格边恰好共面，
    // 射线于是正好压在两个三角形的公共边上，两边都判为不相交。
    const phi0 = hash01(v) * Math.PI * 2;
    const jx = (tx * Math.cos(phi0) + bx * Math.sin(phi0)) * config.originJitter;
    const jy = (ty * Math.cos(phi0) + by * Math.sin(phi0)) * config.originJitter;
    const jz = (tz * Math.cos(phi0) + bz * Math.sin(phi0)) * config.originJitter;

    const origin: Vec3 = [
      position[v * 3] + dx * config.selfOffset + jx,
      position[v * 3 + 1] + dy * config.selfOffset + jy,
      position[v * 3 + 2] + dz * config.selfOffset + jz,
    ];

    rays += 1;
    const center = cast(origin, [dx, dy, dz], config.maxDistance);
    if (center !== null && center > 0) {
      values[v] = center;
      valid[v] = 1;
      continue;
    }

    if (ring === 0 || sinT <= 0) continue;

    let best = Number.POSITIVE_INFINITY;

    for (let s = 0; s < ring; s++) {
      const phi = (2 * Math.PI * s) / ring;
      const c = Math.cos(phi) * sinT;
      const s2 = Math.sin(phi) * sinT;
      const direction: Vec3 = [
        dx * cosT + tx * c + bx * s2,
        dy * cosT + ty * c + by * s2,
        dz * cosT + tz * c + bz * s2,
      ];
      rays += 1;
      const hit = cast(origin, direction, config.maxDistance);
      if (hit !== null && hit > 0 && hit < best) best = hit;
    }

    if (Number.isFinite(best)) {
      values[v] = best;
      valid[v] = 1;
      fallback[v] = 1;
    }
  }

  return { values, valid, fallback, vertexCount, rays, ms: performance.now() - started };
}

/** 任取一个与给定单位向量垂直的单位向量 */
function perpendicular(x: number, y: number, z: number): Vec3 {  // 选绝对值最小的分量做叉乘，避免与主轴近平行时数值不稳
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  const az = Math.abs(z);
  let ux = 0;
  let uy = 0;
  let uz = 0;
  if (ax <= ay && ax <= az) ux = 1;
  else if (ay <= az) uy = 1;
  else uz = 1;

  const cx = uy * z - uz * y;
  const cy = uz * x - ux * z;
  const cz = ux * y - uy * x;
  const length = Math.hypot(cx, cy, cz) || 1;
  return [cx / length, cy / length, cz / length];
}

/**
 * 整数哈希 → [0, 1)。
 *
 * 用确定性哈希而不是 Math.random()：同一个模型重复计算必须得到同一张厚度图，
 * 否则伪彩图会在两次计算之间跳变，医生没法对比。
 */
function hash01(value: number): number {
  let x = (value + 1) * 0x9e3779b1;
  x = Math.imul(x ^ (x >>> 15), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}
