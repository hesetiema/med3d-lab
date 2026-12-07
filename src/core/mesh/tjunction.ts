import type { MeshData } from '../types';
import { analyzeEdges } from './topology';

/**
 * T-junction 修复。
 *
 * 什么是 T-junction：某条边上有另一个顶点恰好落在它的内部，但这条边的两个邻接三角形
 * 都没有在那个位置分裂。结果是几何上严丝合缝、拓扑上却是开放边。
 *
 * 为什么这里必须处理：three-bvh-csg 按"三角形 × 三角形"求交，
 * A 的面被 B 的三角形的边切开的点、和 B 的面被 A 的三角形的边切开的点**不是同一个点**。
 * 两个面各自沿交线插入了自己的分裂点，于是共享边上出现多个互不相同的 T 顶点。
 * 实测：100mm 立方体与偏移立方体求交，结果是 17 个顶点、21 个三角形、21 条开放边——
 * 而它几何上就是一个规整的长方体。
 *
 * 不修的后果：布尔结果永远是"非闭合"，体积显示为"—"，而且会被自己的 CSG 门禁拒绝，
 * 也就是说**截骨之后无法再做第二次布尔**。这不是可以绕开的细节。
 *
 * 做法：把每条边当成线段，在空间哈希里找落在该线段内部的顶点，
 * 把三角形当作凸多边形插入这些点后做扇形三角化。插入点按投影参数排序，
 * 因此不会改变绕向，也不会产生退化三角形（端点附近的点被排除）。
 */

export interface TJunctionResult {
  mesh: MeshData;
  /** 插入到边内部的顶点引用总数（每插入一次就多一个三角形） */
  inserted: number;
  openEdgesBefore: number;
  openEdgesAfter: number;
}

interface Hit {
  t: number;
  v: number;
}

function cellKey(x: number, y: number, z: number, cell: number): string {
  return `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
}

function sequentialIndex(vertexCount: number): Uint32Array {
  const arr = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) arr[i] = i;
  return arr;
}

/** 用采样边长的中位数做网格单元尺寸，保证查询时每个单元里只有少量候选顶点 */
function estimateCellSize(position: Float32Array, index: Uint32Array, tolerance: number): number {
  const triCount = Math.floor(index.length / 3);
  const samples: number[] = [];
  const stride = Math.max(1, Math.floor(triCount / 4096));
  for (let t = 0; t < triCount; t += stride) {
    const a = index[t * 3] * 3;
    const b = index[t * 3 + 1] * 3;
    samples.push(Math.hypot(position[b] - position[a], position[b + 1] - position[a + 1], position[b + 2] - position[a + 2]));
  }
  samples.sort((x, y) => x - y);
  const median = samples.length > 0 ? samples[samples.length >> 1] : 1;
  return Math.max(median, tolerance * 10);
}

/**
 * 修复网格中的 T-junction。
 *
 * 前置条件：顶点已经按位置焊接过（`weldVertices`），否则会插入一堆重复点。
 *
 * 已知局限：只按"顶点是否落在线段上"判断，不检查该顶点是否真的属于相邻三角形。
 * 对自相交的脏网格可能多插入几个点（不会破坏几何，只会多几个三角形）。
 */
export function repairTJunctions(mesh: MeshData, tolerance = 1e-4): TJunctionResult {
  const { position } = mesh;
  const vertexCount = Math.floor(position.length / 3);
  const index = mesh.index ?? sequentialIndex(vertexCount);
  const triangleCount = Math.floor(index.length / 3);

  const openEdgesBefore = analyzeEdges({ position, index }).openEdges;
  if (openEdgesBefore === 0 || triangleCount === 0) {
    return { mesh, inserted: 0, openEdgesBefore, openEdgesAfter: openEdgesBefore };
  }

  const cell = estimateCellSize(position, index, tolerance);
  const grid = new Map<string, number[]>();
  for (let v = 0; v < vertexCount; v++) {
    const key = cellKey(position[v * 3], position[v * 3 + 1], position[v * 3 + 2], cell);
    const bucket = grid.get(key);
    if (bucket) bucket.push(v);
    else grid.set(key, [v]);
  }

  const out: number[] = [];
  const hits: Hit[] = [];
  const stack: number[] = [];
  let inserted = 0;

  /** 找出严格落在边 a→b 内部的顶点，按投影参数升序返回 */
  const collect = (a: number, b: number): Hit[] => {
    hits.length = 0;
    const ax = position[a * 3], ay = position[a * 3 + 1], az = position[a * 3 + 2];
    const bx = position[b * 3], by = position[b * 3 + 1], bz = position[b * 3 + 2];
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const lenSq = dx * dx + dy * dy + dz * dz;
    if (lenSq < tolerance * tolerance) return hits; // 退化边，直接跳过

    const minX = Math.floor((Math.min(ax, bx) - tolerance) / cell);
    const maxX = Math.floor((Math.max(ax, bx) + tolerance) / cell);
    const minY = Math.floor((Math.min(ay, by) - tolerance) / cell);
    const maxY = Math.floor((Math.max(ay, by) + tolerance) / cell);
    const minZ = Math.floor((Math.min(az, bz) - tolerance) / cell);
    const maxZ = Math.floor((Math.max(az, bz) + tolerance) / cell);

    // 极长的边会覆盖大量单元；此时退化为全量扫描，避免内存里出现巨型循环
    const span = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
    const scanAll = span > 4096;

    const test = (v: number): void => {
      if (v === a || v === b) return;
      const px = position[v * 3] - ax;
      const py = position[v * 3 + 1] - ay;
      const pz = position[v * 3 + 2] - az;
      const t = (px * dx + py * dy + pz * dz) / lenSq;
      if (t <= 0 || t >= 1) return;
      // 端点附近的点不插入：它们要么是重合顶点（已焊接），要么会造成退化三角形
      const distToA = Math.hypot(px, py, pz);
      const distToB = Math.hypot(position[v * 3] - bx, position[v * 3 + 1] - by, position[v * 3 + 2] - bz);
      if (distToA <= tolerance || distToB <= tolerance) return;
      const offX = px - t * dx, offY = py - t * dy, offZ = pz - t * dz;
      if (Math.hypot(offX, offY, offZ) > tolerance) return;
      hits.push({ t, v });
    };

    if (scanAll) {
      for (let v = 0; v < vertexCount; v++) test(v);
    } else {
      for (let ix = minX; ix <= maxX; ix++) {
        for (let iy = minY; iy <= maxY; iy++) {
          for (let iz = minZ; iz <= maxZ; iz++) {
            const bucket = grid.get(`${ix},${iy},${iz}`);
            if (bucket) for (const v of bucket) test(v);
          }
        }
      }
    }

    if (hits.length > 1) hits.sort((p, q) => p.t - q.t);
    return hits;
  };

  /**
   * 逐边分裂。
   *
   * 为什么不能"把三角形当凸多边形从某个顶点扇形剖分"：
   * 若从 a 出发扇形剖分 [a, p, b, c]，会得到 (a,p,b) —— 三点共线，零面积。
   * 正确做法是**从被分裂边的对顶点出发**扇形剖分：(a,p,c)、(p,b,c)，
   * 方向与原三角形一致，且不会出现共线三角形。
   * 每次只处理一条边，剩余两条边在子三角形上递归（这里用显式栈，避免深递归）。
   */
  const SPLIT_LIMIT = 256;

  for (let t = 0; t < triangleCount; t++) {
    stack.length = 0;
    stack.push(index[t * 3], index[t * 3 + 1], index[t * 3 + 2]);
    let splits = 0;

    while (stack.length > 0) {
      const c = stack.pop()!;
      const b = stack.pop()!;
      const a = stack.pop()!;

      if (splits < SPLIT_LIMIT) {
        const onAB = collect(a, b);
        if (onAB.length > 0) {
          splits += onAB.length;
          let prev = a;
          let last = -1;
          for (const hit of onAB) {
            if (hit.v === last) continue; // 同一顶点落在多个单元时只插入一次
            stack.push(prev, hit.v, c);
            prev = hit.v;
            last = hit.v;
          }
          stack.push(prev, b, c);
          continue;
        }

        const onBC = collect(b, c);
        if (onBC.length > 0) {
          splits += onBC.length;
          let prev = b;
          let last = -1;
          for (const hit of onBC) {
            if (hit.v === last) continue;
            stack.push(prev, hit.v, a);
            prev = hit.v;
            last = hit.v;
          }
          stack.push(prev, c, a);
          continue;
        }

        const onCA = collect(c, a);
        if (onCA.length > 0) {
          splits += onCA.length;
          let prev = c;
          let last = -1;
          for (const hit of onCA) {
            if (hit.v === last) continue;
            stack.push(prev, hit.v, b);
            prev = hit.v;
            last = hit.v;
          }
          stack.push(prev, a, b);
          continue;
        }
      }

      out.push(a, b, c);
    }
    inserted += splits;
  }

  const repaired: MeshData = { position, index: new Uint32Array(out) };
  return {
    mesh: repaired,
    inserted,
    openEdgesBefore,
    openEdgesAfter: analyzeEdges(repaired).openEdges,
  };
}
