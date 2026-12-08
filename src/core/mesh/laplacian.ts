import type { MeshData } from '../types';

export interface LaplacianOptions {
  /** 迭代次数，1～20 为合理区间 */
  iterations?: number;
  /** 松弛系数 λ，0.05～0.9 */
  lambda?: number;
  /** 锁定开放边上的顶点，避免模型边缘向内收缩 */
  lockBoundary?: boolean;
}

export interface LaplacianResult {
  mesh: MeshData;
  boundaryVertexCount: number;
  /** 移动顶点的最大位移，mm，用于判断参数是否过激 */
  maxDisplacement: number;
}

export interface TaubinOptions extends LaplacianOptions {
  /** 膨胀系数 μ，默认按通带条件由 λ 推导（μ < -λ） */
  mu?: number;
}

/**
 * 执行单步均匀权重 Laplacian 迭代，供标准平滑与 Taubin 双向平滑复用。
 */
function stepLaplacian(
  current: Float32Array,
  next: Float32Array,
  vertexCount: number,
  neighbors: Array<number[] | undefined>,
  boundary: Uint8Array,
  lockBoundary: boolean,
  factor: number,
): number {
  let maxStepDisp = 0;
  next.set(current);
  for (let v = 0; v < vertexCount; v++) {
    if (lockBoundary && boundary[v]) continue;
    const nbrs = neighbors[v];
    if (!nbrs || nbrs.length === 0) continue;

    let sx = 0, sy = 0, sz = 0;
    for (let i = 0; i < nbrs.length; i++) {
      const o = nbrs[i] * 3;
      sx += current[o];
      sy += current[o + 1];
      sz += current[o + 2];
    }
    const inv = 1 / nbrs.length;
    const o = v * 3;
    const dx = sx * inv - current[o];
    const dy = sy * inv - current[o + 1];
    const dz = sz * inv - current[o + 2];
    const disp = Math.hypot(dx, dy, dz) * Math.abs(factor);
    if (disp > maxStepDisp) maxStepDisp = disp;

    next[o] = current[o] + dx * factor;
    next[o + 1] = current[o + 1] + dy * factor;
    next[o + 2] = current[o + 2] + dz * factor;
  }
  return maxStepDisp;
}

/**
 * Laplacian 平滑（MESH-003）。
 *
 * 均匀权重版本：p' = p + λ · mean(p_neighbor - p)
 *
 * 设计取舍：
 * - 不采用"上一次结果作为输入"的隐式状态，函数保持纯计算；
 *   连续调参时由调用方把上一次结果作为输入网格传入。
 * - 边界锁定默认开启：医疗模型中开口边界（如截骨面）被平滑会改变解剖尺寸。
 */
export function laplacianSmooth(mesh: MeshData, options: LaplacianOptions = {}): LaplacianResult {
  const iterations = Math.max(1, Math.min(50, options.iterations ?? 5));
  const lambda = Math.max(0.01, Math.min(0.95, options.lambda ?? 0.3));
  const lockBoundary = options.lockBoundary !== false;

  const { position, index } = mesh;
  const vertexCount = Math.floor(position.length / 3);
  const srcIndex = index ?? buildSequentialIndex(vertexCount);
  const { neighbors, boundary } = buildAdjacency(srcIndex, vertexCount);

  let current = new Float32Array(position);
  let next = new Float32Array(position.length);
  let maxDisplacement = 0;

  for (let iter = 0; iter < iterations; iter++) {
    const stepDisp = stepLaplacian(current, next, vertexCount, neighbors, boundary, lockBoundary, lambda);
    if (stepDisp > maxDisplacement) maxDisplacement = stepDisp;
    const swap = current;
    current = next;
    next = swap;
  }

  return {
    mesh: { ...mesh, position: current },
    boundaryVertexCount: boundary.reduce((acc, flag) => acc + (flag ? 1 : 0), 0),
    maxDisplacement,
  };
}

/**
 * Taubin 保体积平滑（λ/μ 双向低通滤波）。
 *
 * 每轮交替执行一次收缩（+λ）与一次反向膨胀（μ < -λ），
 * 在滤除高频网格噪声的同时抑制均匀 Laplacian 引起的体积收缩。
 */
export function taubinSmooth(mesh: MeshData, options: TaubinOptions = {}): LaplacianResult {
  const iterations = Math.max(1, Math.min(50, options.iterations ?? 5));
  const lambda = Math.max(0.01, Math.min(0.95, options.lambda ?? 0.5));
  // 默认通带频率 k_pb = 0.1 → μ = -λ / (1 - 0.1 * λ) < -λ
  const defaultMu = -lambda / (1 - 0.1 * lambda);
  const mu = Math.max(-0.98, Math.min(-lambda - 0.005, options.mu ?? defaultMu));
  const lockBoundary = options.lockBoundary !== false;

  const { position, index } = mesh;
  const vertexCount = Math.floor(position.length / 3);
  const srcIndex = index ?? buildSequentialIndex(vertexCount);
  const { neighbors, boundary } = buildAdjacency(srcIndex, vertexCount);

  let current = new Float32Array(position);
  let next = new Float32Array(position.length);
  let maxDisplacement = 0;

  for (let iter = 0; iter < iterations; iter++) {
    const d1 = stepLaplacian(current, next, vertexCount, neighbors, boundary, lockBoundary, lambda);
    if (d1 > maxDisplacement) maxDisplacement = d1;
    let swap = current;
    current = next;
    next = swap;

    const d2 = stepLaplacian(current, next, vertexCount, neighbors, boundary, lockBoundary, mu);
    if (d2 > maxDisplacement) maxDisplacement = d2;
    swap = current;
    current = next;
    next = swap;
  }

  return {
    mesh: { ...mesh, position: current },
    boundaryVertexCount: boundary.reduce((acc, flag) => acc + (flag ? 1 : 0), 0),
    maxDisplacement,
  };
}

interface Adjacency {
  neighbors: Array<number[] | undefined>;
  boundary: Uint8Array;
}

function buildAdjacency(index: Uint32Array, vertexCount: number): Adjacency {
  const neighbors: Array<number[] | undefined> = new Array(vertexCount);
  const edgeCount = new Map<number, number>();
  const stride = Math.max(vertexCount, 1);

  const link = (a: number, b: number) => {
    const list = neighbors[a] ?? (neighbors[a] = []);
    if (!list.includes(b)) list.push(b);
  };

  for (let t = 0; t < index.length; t += 3) {
    const a = index[t], b = index[t + 1], c = index[t + 2];
    link(a, b); link(b, a);
    link(b, c); link(c, b);
    link(c, a); link(a, c);

    for (const [x, y] of [[a, b], [b, c], [c, a]] as const) {
      const lo = Math.min(x, y), hi = Math.max(x, y);
      const key = lo * stride + hi;
      edgeCount.set(key, (edgeCount.get(key) ?? 0) + 1);
    }
  }

  const boundary = new Uint8Array(vertexCount);
  for (const [key, count] of edgeCount) {
    if (count === 1) {
      const a = Math.floor(key / stride);
      const b = key % stride;
      boundary[a] = 1;
      boundary[b] = 1;
    }
  }

  return { neighbors, boundary };
}

function buildSequentialIndex(vertexCount: number): Uint32Array {
  const arr = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) arr[i] = i;
  return arr;
}
