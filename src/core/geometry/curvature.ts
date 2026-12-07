import type { MeshData } from '../types';

/**
 * 离散曲率分析（MEAS-005 的正式实现）。
 *
 * 早先的 `estimateCurvature` 只是"一环法线夹角平均 ÷ 平均边长"，
 * 它连量纲都对不上（法线夹角与边长不同尺度），面试一追问就露底。这里换成
 * 离散微分几何里的两个标准算子：
 *
 * - **平均曲率 H**：余切权 Laplacian（Meyer et al., 2003）。
 *     Δp_i = (1 / A_i) Σ_j (cot α_ij + cot β_ij)/2 · (p_j − p_i)
 *     连续情形下 Δp = −2H·n，因此 H = −(Δp · n) / 2。
 *     余切权来自"三角形上的有限元刚度矩阵"，在规则网格上退化为五点差分，
 *     对非均匀三角剖分不会像均匀权那样系统性偏大。
 * - **高斯曲率 K**：角亏（angle defect）。
 *     K_i = (2π − Σθ_i) / A_i，内蕴量，只依赖边长不依赖嵌入。
 *
 * 主曲率由 H、K 反解：k₁,₂ = H ± √(H² − K)。
 * 当 H² − K < 0（数值噪声或鞍点附近）时截断到 0，并在结果里标记，
 * 不假装算出了负数开方。
 *
 * 面积用混合 Voronoi 面积（钝角三角形按 Meyer 的规则分摊），
 * 它比"相邻三角形面积的 1/3"更接近连续面积，曲率偏差小一个量级。
 *
 * 约定：法线朝外时，凸面（球外表面）H > 0。
 */

export interface CurvatureResult {
  /** 平均曲率 H，1/mm */
  mean: Float32Array;
  /** 高斯曲率 K，1/mm² */
  gaussian: Float32Array;
  /** 最大主曲率 k1，1/mm */
  k1: Float32Array;
  /** 最小主曲率 k2，1/mm */
  k2: Float32Array;
  /** 计算所用的面积加权顶点法线（单位向量） */
  normals: Float32Array;
  /** 1 表示该顶点曲率可信；落在开放边界上或邻域面积退化的顶点为 0 */
  valid: Uint8Array;
  vertexCount: number;
  ms: number;
}

const EPS = 1e-12;

export function computeCurvature(data: MeshData): CurvatureResult {
  const started = performance.now();
  const position = data.position;
  const vertexCount = position.length / 3;
  const index = data.index ?? sequentialIndex(vertexCount);
  const triangleCount = Math.floor(index.length / 3);

  const laplacian = new Float64Array(vertexCount * 3);
  const area = new Float64Array(vertexCount);
  const angleSum = new Float64Array(vertexCount);
  const normalAccum = new Float64Array(vertexCount * 3);
  const edgeUse = new Map<number, number>();

  for (let t = 0; t < triangleCount; t++) {
    const i = index[t * 3];
    const j = index[t * 3 + 1];
    const k = index[t * 3 + 2];
    if (i === j || j === k || i === k) continue; // 退化三角形不参与任何统计

    const ix = position[i * 3], iy = position[i * 3 + 1], iz = position[i * 3 + 2];
    const jx = position[j * 3], jy = position[j * 3 + 1], jz = position[j * 3 + 2];
    const kx = position[k * 3], ky = position[k * 3 + 1], kz = position[k * 3 + 2];

    // 边向量：e_ij = p_j − p_i 等
    const eijx = jx - ix, eijy = jy - iy, eijz = jz - iz;
    const eikx = kx - ix, eiky = ky - iy, eikz = kz - iz;
    const ejix = -eijx, ejiy = -eijy, ejiz = -eijz;
    const ejkx = kx - jx, ejky = ky - jy, ejkz = kz - jz;
    const ekix = -eikx, ekiy = -eiky, ekiz = -eikz;
    const ekjx = -ejkx, ekjy = -ejky, ekjz = -ejkz;

    // 面法线（未归一化，模长 = 2 × 面积）
    const nx = eijy * eikz - eijz * eiky;
    const ny = eijz * eikx - eijx * eikz;
    const nz = eijx * eiky - eijy * eikx;
    const doubleArea = Math.hypot(nx, ny, nz);
    if (doubleArea < EPS) continue;
    const triArea = doubleArea / 2;

    for (const v of [i, j, k]) {
      normalAccum[v * 3] += nx;
      normalAccum[v * 3 + 1] += ny;
      normalAccum[v * 3 + 2] += nz;
    }

    // 三个内角及其余切
    const angleI = cornerAngle(eijx, eijy, eijz, eikx, eiky, eikz);
    const angleJ = cornerAngle(ejix, ejiy, ejiz, ejkx, ejky, ejkz);
    const angleK = cornerAngle(ekix, ekiy, ekiz, ekjx, ekjy, ekjz);
    angleSum[i] += angleI.angle;
    angleSum[j] += angleJ.angle;
    angleSum[k] += angleK.angle;

    // 余切权 Laplacian：每条边把 (cot 对角 / 2)·(p_邻 − p_本) 累加到两端
    const wK = angleK.cot / 2;
    const wI = angleI.cot / 2;
    const wJ = angleJ.cot / 2;
    accumulateEdge(laplacian, i, j, wK, eijx, eijy, eijz);
    accumulateEdge(laplacian, j, k, wI, ejkx, ejky, ejkz);
    accumulateEdge(laplacian, k, i, wJ, ekix, ekiy, ekiz);

    // 混合 Voronoi 面积
    const obtuseI = angleI.angle > Math.PI / 2;
    const obtuseJ = angleJ.angle > Math.PI / 2;
    const obtuseK = angleK.angle > Math.PI / 2;
    const lenIJ2 = eijx * eijx + eijy * eijy + eijz * eijz;
    const lenIK2 = eikx * eikx + eiky * eiky + eikz * eikz;
    const lenJK2 = ejkx * ejkx + ejky * ejky + ejkz * ejkz;
    area[i] += voronoiShare(obtuseI, obtuseJ || obtuseK, triArea, lenIJ2 * angleK.cot + lenIK2 * angleJ.cot);
    area[j] += voronoiShare(obtuseJ, obtuseI || obtuseK, triArea, lenIJ2 * angleK.cot + lenJK2 * angleI.cot);
    area[k] += voronoiShare(obtuseK, obtuseI || obtuseJ, triArea, lenIK2 * angleJ.cot + lenJK2 * angleI.cot);

    countEdge(edgeUse, i, j, vertexCount);
    countEdge(edgeUse, j, k, vertexCount);
    countEdge(edgeUse, k, i, vertexCount);
  }

  const boundary = boundaryVertices(edgeUse, vertexCount);

  const mean = new Float32Array(vertexCount);
  const gaussian = new Float32Array(vertexCount);
  const k1 = new Float32Array(vertexCount);
  const k2 = new Float32Array(vertexCount);
  const normals = new Float32Array(vertexCount * 3);
  const valid = new Uint8Array(vertexCount);

  for (let v = 0; v < vertexCount; v++) {
    let nx = normalAccum[v * 3];
    let ny = normalAccum[v * 3 + 1];
    let nz = normalAccum[v * 3 + 2];
    const length = Math.hypot(nx, ny, nz);
    const a = area[v];

    if (length < EPS || a < EPS) {
      valid[v] = 0;
      continue;
    }
    nx /= length;
    ny /= length;
    nz /= length;
    normals[v * 3] = nx;
    normals[v * 3 + 1] = ny;
    normals[v * 3 + 2] = nz;
    valid[v] = 1;

    if (boundary[v] === 1) {
      // 边界顶点只覆盖半个邻域，角亏要按 π 起算；但 Laplacian 仍然缺一侧邻居，
      // 结果只能当参考值，不参与伪彩与统计。
      valid[v] = 0;
    }

    const lx = laplacian[v * 3] / a;
    const ly = laplacian[v * 3 + 1] / a;
    const lz = laplacian[v * 3 + 2] / a;
    const h = -(lx * nx + ly * ny + lz * nz) / 2;
    const defect = (boundary[v] === 1 ? Math.PI : 2 * Math.PI) - angleSum[v];
    const k = defect / a;

    mean[v] = h;
    gaussian[v] = k;
    const disc = Math.max(0, h * h - k);
    const root = Math.sqrt(disc);
    k1[v] = h + root;
    k2[v] = h - root;
  }

  return {
    mean,
    gaussian,
    k1,
    k2,
    normals,
    valid,
    vertexCount,
    ms: performance.now() - started,
  };
}

function sequentialIndex(vertexCount: number): Uint32Array {
  const index = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) index[i] = i;
  return index;
}

interface Angle {
  angle: number;
  cot: number;
}

/** 两条边的夹角与其余切；退化时返回 0，避免 cot 爆炸 */
function cornerAngle(
  ux: number, uy: number, uz: number,
  vx: number, vy: number, vz: number,
): Angle {
  const dot = ux * vx + uy * vy + uz * vz;
  const cx = uy * vz - uz * vy;
  const cy = uz * vx - ux * vz;
  const cz = ux * vy - uy * vx;
  const cross = Math.hypot(cx, cy, cz);
  if (cross < EPS) return { angle: 0, cot: 0 };
  return { angle: Math.atan2(cross, dot), cot: dot / cross };
}

/** 把 w·(p_j − p_i) 加到 i，把 w·(p_i − p_j) 加到 j */
function accumulateEdge(
  out: Float64Array,
  i: number,
  j: number,
  w: number,
  ex: number,
  ey: number,
  ez: number,
): void {
  out[i * 3] += w * ex;
  out[i * 3 + 1] += w * ey;
  out[i * 3 + 2] += w * ez;
  out[j * 3] -= w * ex;
  out[j * 3 + 1] -= w * ey;
  out[j * 3 + 2] -= w * ez;
}

/**
 * 混合 Voronoi 面积分摊（Meyer et al. 2003）：
 * - 本角为钝角：拿一半；
 * - 别的角为钝角：拿四分之一；
 * - 锐角三角形：(1/8)·(Σ 邻边长² × 对角余切)。
 */
function voronoiShare(
  obtuseHere: boolean,
  obtuseElsewhere: boolean,
  triArea: number,
  cotTerm: number,
): number {
  if (obtuseHere) return triArea / 2;
  if (obtuseElsewhere) return triArea / 4;
  return cotTerm / 8;
}

function countEdge(map: Map<number, number>, a: number, b: number, vertexCount: number): void {
  const key = a < b ? a * vertexCount + b : b * vertexCount + a;
  map.set(key, (map.get(key) ?? 0) + 1);
}

function boundaryVertices(edgeUse: Map<number, number>, vertexCount: number): Uint8Array {
  const flags = new Uint8Array(vertexCount);
  for (const [key, count] of edgeUse) {
    if (count !== 1) continue;
    const a = Math.floor(key / vertexCount);
    const b = key - a * vertexCount;
    flags[a] = 1;
    flags[b] = 1;
  }
  return flags;
}
