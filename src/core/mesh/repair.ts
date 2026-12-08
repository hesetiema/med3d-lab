import type { MeshData } from '../types';
import { removeDegenerateTriangles, removeUnusedVertices } from './cleanup';
import { computeNormals } from './normals';
import { analyzeEdges, type EdgeReport } from './topology';
import { weldVertices } from './weld';

export interface RepairOptions {
  /** 顶点焊接容差，mm */
  weldTolerance?: number;
  /** 退化三角形最小面积阈值，mm² */
  minArea?: number;
  /** 允许自动补洞的最大边界环边数，过大开口（如体数据截断大断面）跳过避免生成畸变扇形 */
  maxHoleEdges?: number;
  /** 是否执行自动补洞 */
  fillHoles?: boolean;
}

export interface RepairReport {
  mergedVertices: number;
  removedDegenerates: number;
  removedUnused: number;
  flippedTriangles: number;
  filledHoles: number;
  addedTriangles: number;
  skippedLargeHoles: number;
}

export interface RepairResult {
  mesh: MeshData;
  report: RepairReport;
  before: EdgeReport;
  after: EdgeReport;
}

/**
 * 实时拓扑自动修复闭环：
 * 1. 顶点焊接（恢复共享拓扑）；
 * 2. 退化三角形与孤立顶点清理；
 * 3. BFS 统一连通分量绕向（并按有符号体积确保闭合分量法线朝外）；
 * 4. 轻量边界补洞（闭合小孔洞，使其满足 CSG/曲率前置条件）；
 * 5. 角度加权法线重算。
 */
export function repairMesh(mesh: MeshData, options: RepairOptions = {}): RepairResult {
  const weldTolerance = options.weldTolerance ?? 1e-4;
  const minArea = options.minArea ?? 1e-10;
  const maxHoleEdges = options.maxHoleEdges ?? 256;
  const shouldFillHoles = options.fillHoles !== false;

  const before = analyzeEdges(mesh);

  // 1. 焊接重复顶点
  const welded = weldVertices(mesh, weldTolerance);
  let cur = welded.mesh;

  // 2. 清理退化面与孤立点
  const triBeforeCleanup = Math.floor((cur.index?.length ?? 0) / 3);
  cur = removeDegenerateTriangles(cur, minArea);
  const triAfterCleanup = Math.floor((cur.index?.length ?? 0) / 3);
  const removedDegenerates =
    welded.collapsedTriangles + Math.max(0, triBeforeCleanup - triAfterCleanup);

  const vertBeforeUnused = Math.floor(cur.position.length / 3);
  cur = removeUnusedVertices(cur);
  const vertAfterUnused = Math.floor(cur.position.length / 3);
  const removedUnused = Math.max(0, vertBeforeUnused - vertAfterUnused);

  // 3. 统一绕向
  const winding = unifyWinding(cur);
  cur = winding.mesh;

  // 4. 轻量补洞
  let filledHoles = 0;
  let addedTriangles = 0;
  let skippedLargeHoles = 0;
  if (shouldFillHoles && cur.index && cur.index.length > 0) {
    const holeRes = fillBoundaryHoles(cur, maxHoleEdges);
    cur = holeRes.mesh;
    filledHoles = holeRes.filledHoles;
    addedTriangles = holeRes.addedTriangles;
    skippedLargeHoles = holeRes.skippedLargeHoles;
  }

  // 5. 重算角度加权法线
  const normal = computeNormals(cur, 'angle');
  const finalMesh: MeshData = { ...cur, normal };
  const after = analyzeEdges(finalMesh);

  return {
    mesh: finalMesh,
    report: {
      mergedVertices: welded.mergedVertices,
      removedDegenerates,
      removedUnused,
      flippedTriangles: winding.flippedTriangles,
      filledHoles,
      addedTriangles,
      skippedLargeHoles,
    },
    before,
    after,
  };
}

/**
 * 沿流形共享边做 BFS，统一每个连通分量的绕向；
 * 若分量闭合且有符号体积为负，则整体翻转为外法线。
 */
export function unifyWinding(mesh: MeshData): { mesh: MeshData; flippedTriangles: number } {
  const { position } = mesh;
  const vertexCount = Math.floor(position.length / 3);
  const srcIndex = mesh.index ?? sequentialIndex(vertexCount);
  const triCount = Math.floor(srcIndex.length / 3);
  if (triCount === 0) return { mesh: { ...mesh, index: srcIndex }, flippedTriangles: 0 };

  const outIndex = new Uint32Array(srcIndex);
  const stride = Math.max(vertexCount, 1);

  interface EdgeRef {
    tri: number;
    u: number;
    v: number;
  }
  const edgeMap = new Map<number, EdgeRef[]>();
  for (let t = 0; t < triCount; t++) {
    const a = outIndex[t * 3];
    const b = outIndex[t * 3 + 1];
    const c = outIndex[t * 3 + 2];
    for (const [u, v] of [[a, b], [b, c], [c, a]] as const) {
      const k = Math.min(u, v) * stride + Math.max(u, v);
      let list = edgeMap.get(k);
      if (!list) {
        list = [];
        edgeMap.set(k, list);
      }
      list.push({ tri: t, u, v });
    }
  }

  // 构建流形邻接表（仅在恰好被两个三角形共享的边上建立连接）
  const adj: Array<Array<{ neighbor: number; sameDir: boolean }>> = Array.from(
    { length: triCount },
    () => [],
  );
  for (const list of edgeMap.values()) {
    if (list.length !== 2) continue;
    const [e0, e1] = list;
    const sameDir = e0.u === e1.u && e0.v === e1.v;
    adj[e0.tri].push({ neighbor: e1.tri, sameDir });
    adj[e1.tri].push({ neighbor: e0.tri, sameDir });
  }

  const visited = new Uint8Array(triCount);
  const flipped = new Uint8Array(triCount);

  for (let seed = 0; seed < triCount; seed++) {
    if (visited[seed]) continue;
    visited[seed] = 1;
    const component: number[] = [seed];
    const queue: number[] = [seed];
    let head = 0;

    while (head < queue.length) {
      const curr = queue[head++];
      for (const { neighbor, sameDir } of adj[curr]) {
        if (visited[neighbor]) continue;
        visited[neighbor] = 1;
        // 两条边同向时，邻居相对当前三角形绕向相反；若当前已翻转则逻辑取反
        const needFlip = flipped[curr] ? !sameDir : sameDir;
        if (needFlip) flipped[neighbor] = 1;
        queue.push(neighbor);
        component.push(neighbor);
      }
    }

    // 应用分量内局部翻转
    for (const t of component) {
      if (flipped[t]) {
        const tmp = outIndex[t * 3 + 1];
        outIndex[t * 3 + 1] = outIndex[t * 3 + 2];
        outIndex[t * 3 + 2] = tmp;
      }
    }

    // 检查该分量是否闭合；若闭合且有符号体积 < 0，整体翻转使法线朝外
    if (isComponentClosed(component, outIndex, stride) && signedVolumeOf(component, position, outIndex) < 0) {
      for (const t of component) {
        const tmp = outIndex[t * 3 + 1];
        outIndex[t * 3 + 1] = outIndex[t * 3 + 2];
        outIndex[t * 3 + 2] = tmp;
        flipped[t] = flipped[t] ? 0 : 1;
      }
    }
  }

  let flippedTriangles = 0;
  for (let t = 0; t < triCount; t++) {
    if (flipped[t]) flippedTriangles++;
  }

  return { mesh: { ...mesh, index: outIndex }, flippedTriangles };
}

function isComponentClosed(component: number[], index: Uint32Array, stride: number): boolean {
  const directed = new Map<number, number>();
  for (const t of component) {
    const a = index[t * 3];
    const b = index[t * 3 + 1];
    const c = index[t * 3 + 2];
    for (const [u, v] of [[a, b], [b, c], [c, a]] as const) {
      const k = u * stride + v;
      directed.set(k, (directed.get(k) ?? 0) + 1);
    }
  }
  for (const [k] of directed) {
    const u = Math.floor(k / stride);
    const v = k % stride;
    if (!directed.has(v * stride + u)) return false;
  }
  return true;
}

function signedVolumeOf(component: number[], pos: Float32Array, index: Uint32Array): number {
  let vol6 = 0;
  for (const t of component) {
    const i0 = index[t * 3] * 3;
    const i1 = index[t * 3 + 1] * 3;
    const i2 = index[t * 3 + 2] * 3;
    const ax = pos[i0], ay = pos[i0 + 1], az = pos[i0 + 2];
    const bx = pos[i1], by = pos[i1 + 1], bz = pos[i1 + 2];
    const cx = pos[i2], cy = pos[i2 + 1], cz = pos[i2 + 2];
    vol6 += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  return vol6 / 6;
}

/**
 * 收集所有开放边并串联为闭合边界环，对边数 ≤ maxHoleEdges 的环做扇形补洞。
 *
 * 绕向约定：若原网格有向边为 u -> v 且缺失反向边 v -> u，
 * 则补洞三角形使用 (v, u, center) 以保证新面与相邻面绕向一致。
 */
export function fillBoundaryHoles(
  mesh: MeshData,
  maxHoleEdges = 256,
): { mesh: MeshData; filledHoles: number; addedTriangles: number; skippedLargeHoles: number } {
  const { position, index } = mesh;
  if (!index || index.length === 0) {
    return { mesh, filledHoles: 0, addedTriangles: 0, skippedLargeHoles: 0 };
  }

  const vertexCount = Math.floor(position.length / 3);
  const stride = Math.max(vertexCount, 1);
  const directed = new Set<number>();

  for (let t = 0; t < index.length; t += 3) {
    const a = index[t], b = index[t + 1], c = index[t + 2];
    directed.add(a * stride + b);
    directed.add(b * stride + c);
    directed.add(c * stride + a);
  }

  // 仅收集有向边 u->v 存在但 v->u 缺失的开放边
  const nextMap = new Map<number, number[]>();
  const openEdges: Array<[number, number]> = [];
  for (const k of directed) {
    const u = Math.floor(k / stride);
    const v = k % stride;
    if (!directed.has(v * stride + u)) {
      openEdges.push([u, v]);
      let list = nextMap.get(u);
      if (!list) {
        list = [];
        nextMap.set(u, list);
      }
      list.push(v);
    }
  }

  if (openEdges.length === 0) {
    return { mesh, filledHoles: 0, addedTriangles: 0, skippedLargeHoles: 0 };
  }

  const usedEdge = new Set<number>();
  const loops: number[][] = [];

  for (const [startU, startV] of openEdges) {
    const startKey = startU * stride + startV;
    if (usedEdge.has(startKey)) continue;

    const loop: number[] = [startU];
    usedEdge.add(startKey);
    let curr = startV;

    while (curr !== startU) {
      loop.push(curr);
      const candidates = nextMap.get(curr);
      if (!candidates) break;
      let picked = -1;
      for (const nxt of candidates) {
        const ek = curr * stride + nxt;
        if (!usedEdge.has(ek)) {
          picked = nxt;
          usedEdge.add(ek);
          break;
        }
      }
      if (picked === -1) break;
      curr = picked;
      if (loop.length > maxHoleEdges + 16) break;
    }

    if (curr === startU && loop.length >= 3) {
      loops.push(loop);
    }
  }

  const posOut = Array.from(position);
  const idxOut = Array.from(index);
  let filledHoles = 0;
  let addedTriangles = 0;
  let skippedLargeHoles = 0;

  for (const loop of loops) {
    if (loop.length > maxHoleEdges) {
      skippedLargeHoles++;
      continue;
    }

    if (loop.length === 3) {
      // 3 顶点孔洞直接补 1 个反向绕向三角形即可，无需新增质心顶点
      idxOut.push(loop[2], loop[1], loop[0]);
      filledHoles++;
      addedTriangles += 1;
      continue;
    }

    let cx = 0, cy = 0, cz = 0;
    for (const vid of loop) {
      cx += posOut[vid * 3];
      cy += posOut[vid * 3 + 1];
      cz += posOut[vid * 3 + 2];
    }
    const inv = 1 / loop.length;
    const centerId = posOut.length / 3;
    posOut.push(cx * inv, cy * inv, cz * inv);

    for (let i = 0; i < loop.length; i++) {
      const u = loop[i];
      const v = loop[(i + 1) % loop.length];
      idxOut.push(v, u, centerId);
      addedTriangles += 1;
    }
    filledHoles++;
  }

  return {
    mesh: {
      position: new Float32Array(posOut),
      index: new Uint32Array(idxOut),
    },
    filledHoles,
    addedTriangles,
    skippedLargeHoles,
  };
}

function sequentialIndex(vertexCount: number): Uint32Array {
  const arr = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) arr[i] = i;
  return arr;
}
