import type { MeshData } from '../types';

export interface CsrAdjacency {
  vertexCount: number;
  /** 长度 vertexCount + 1，第 v 个顶点的邻居落在 neighbors[offsets[v] .. offsets[v+1]) */
  offsets: Uint32Array;
  /** 扁平化的邻居顶点下标数组，便于直接上传至 GPU StorageBuffer */
  neighbors: Uint32Array;
  /** 长度 vertexCount，1 表示位于开放边界上（u32 便于 WGSL 直接对齐读取） */
  boundary: Uint32Array;
}

/**
 * 构建压缩稀疏行（CSR）顶点邻接表与边界标记（零外部依赖，供 CPU 与 WebGPU Compute Shader 共用）。
 */
export function buildCsrAdjacency(mesh: MeshData): CsrAdjacency {
  const vertexCount = Math.floor(mesh.position.length / 3);
  const index = mesh.index ?? sequentialIndex(vertexCount);
  const nbrSets: Array<number[] | undefined> = new Array(vertexCount);
  const edgeCount = new Map<number, number>();
  const stride = Math.max(vertexCount, 1);

  const link = (a: number, b: number) => {
    let list = nbrSets[a];
    if (!list) {
      list = [];
      nbrSets[a] = list;
    }
    if (!list.includes(b)) list.push(b);
  };

  for (let t = 0; t < index.length; t += 3) {
    const a = index[t];
    const b = index[t + 1];
    const c = index[t + 2];
    link(a, b);
    link(b, a);
    link(b, c);
    link(c, b);
    link(c, a);
    link(a, c);

    for (const [x, y] of [[a, b], [b, c], [c, a]] as const) {
      const lo = Math.min(x, y);
      const hi = Math.max(x, y);
      const key = lo * stride + hi;
      edgeCount.set(key, (edgeCount.get(key) ?? 0) + 1);
    }
  }

  const offsets = new Uint32Array(vertexCount + 1);
  let totalEdges = 0;
  for (let v = 0; v < vertexCount; v++) {
    offsets[v] = totalEdges;
    totalEdges += nbrSets[v]?.length ?? 0;
  }
  offsets[vertexCount] = totalEdges;

  const neighbors = new Uint32Array(totalEdges);
  for (let v = 0; v < vertexCount; v++) {
    const list = nbrSets[v];
    if (!list) continue;
    const base = offsets[v];
    for (let i = 0; i < list.length; i++) {
      neighbors[base + i] = list[i];
    }
  }

  const boundary = new Uint32Array(vertexCount);
  for (const [key, count] of edgeCount) {
    if (count === 1) {
      const a = Math.floor(key / stride);
      const b = key % stride;
      boundary[a] = 1;
      boundary[b] = 1;
    }
  }

  return { vertexCount, offsets, neighbors, boundary };
}

/** 将 xyz 顶点数组打包为 16 字节对齐的 vec4<f32> 数组，供 WGSL StorageBuffer 直接索引 */
export function packPositionsVec4(position: Float32Array): Float32Array {
  const vertexCount = Math.floor(position.length / 3);
  const out = new Float32Array(vertexCount * 4);
  for (let v = 0; v < vertexCount; v++) {
    out[v * 4] = position[v * 3];
    out[v * 4 + 1] = position[v * 3 + 1];
    out[v * 4 + 2] = position[v * 3 + 2];
    out[v * 4 + 3] = 0;
  }
  return out;
}

/** 将 vec4<f32> 顶点数组解包为紧凑的 xyz Float32Array */
export function unpackPositionsVec4(vec4: Float32Array): Float32Array {
  const vertexCount = Math.floor(vec4.length / 4);
  const out = new Float32Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v++) {
    out[v * 3] = vec4[v * 4];
    out[v * 3 + 1] = vec4[v * 4 + 1];
    out[v * 3 + 2] = vec4[v * 4 + 2];
  }
  return out;
}

/** 计算两份同拓扑顶点数组之间的最大欧氏偏差（mm），用于验证 GPU 与 CPU 数值一致性 */
export function maxPositionDiff(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let maxErr = 0;
  for (let i = 0; i + 2 < n; i += 3) {
    const d = Math.hypot(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2]);
    if (d > maxErr) maxErr = d;
  }
  return maxErr;
}

function sequentialIndex(vertexCount: number): Uint32Array {
  const arr = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) arr[i] = i;
  return arr;
}
