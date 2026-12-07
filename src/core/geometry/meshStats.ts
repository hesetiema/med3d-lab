import type { MeshData, MeshStats, Vec3 } from '../types';
import { cross, distance } from '../math/vec3';

/**
 * 计算网格统计与健康度指标（MESH-001 的数据基础）。
 *
 * 全部为单遍或多遍线性扫描，不做三角剖分以外的几何重建，
 * 因此可以直接用于刚加载完的大网格。
 */
export function computeMeshStats(mesh: MeshData): MeshStats {
  const { position, index } = mesh;
  const vertexCount = Math.floor(position.length / 3);
  const triangleCount = index ? Math.floor(index.length / 3) : Math.floor(vertexCount / 3);

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < position.length; i += 3) {
    const x = position[i], y = position[i + 1], z = position[i + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) {
    minX = minY = minZ = 0;
    maxX = maxY = maxZ = 0;
  }

  const bboxMin: Vec3 = [minX, minY, minZ];
  const bboxMax: Vec3 = [maxX, maxY, maxZ];
  const size: Vec3 = [maxX - minX, maxY - minY, maxZ - minZ];

  let surfaceArea = 0;
  let signedVolume = 0;
  let degenerateTriangleCount = 0;
  let medianEdgeSampleSum = 0;
  let edgeSampleCount = 0;
  const edgeSamples: number[] = [];

  // 边表：key = min * vertexCount + max
  const edgeCount = new Map<number, number>();
  const usedVertices = new Uint8Array(vertexCount);
  const stride = vertexCount > 0 ? vertexCount : 1;

  const getVertex = (vid: number): Vec3 => [position[vid * 3], position[vid * 3 + 1], position[vid * 3 + 2]];

  for (let t = 0; t < triangleCount; t++) {
    const i0 = index ? index[t * 3] : t * 3;
    const i1 = index ? index[t * 3 + 1] : t * 3 + 1;
    const i2 = index ? index[t * 3 + 2] : t * 3 + 2;
    if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) continue;
    usedVertices[i0] = 1;
    usedVertices[i1] = 1;
    usedVertices[i2] = 1;

    const p0 = getVertex(i0);
    const p1 = getVertex(i1);
    const p2 = getVertex(i2);

    const ab: Vec3 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    const ac: Vec3 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    const n = cross(ab, ac);
    const area2 = Math.hypot(n[0], n[1], n[2]);
    const area = area2 / 2;

    if (area < 1e-12) {
      degenerateTriangleCount++;
      continue;
    }

    surfaceArea += area;
    // 散度定理求体积：V = Σ (p0 · (p1 × p2)) / 6
    signedVolume +=
      (p0[0] * (p1[1] * p2[2] - p1[2] * p2[1]) +
        p0[1] * (p1[2] * p2[0] - p1[0] * p2[2]) +
        p0[2] * (p1[0] * p2[1] - p1[1] * p2[0])) /
      6;

    // 边长采样：三角形三条边都统计，用于估算中位边长
    const e0 = distance(p0, p1);
    const e1 = distance(p1, p2);
    const e2 = distance(p2, p0);
    medianEdgeSampleSum += e0 + e1 + e2;
    edgeSampleCount += 3;
    if (edgeSamples.length < 4096) edgeSamples.push(Math.max(e0, e1, e2));

    addEdge(edgeCount, i0, i1, stride);
    addEdge(edgeCount, i1, i2, stride);
    addEdge(edgeCount, i2, i0, stride);
  }

  let openEdgeCount = 0;
  let nonManifoldEdgeCount = 0;
  for (const count of edgeCount.values()) {
    if (count === 1) openEdgeCount++;
    else if (count > 2) nonManifoldEdgeCount++;
  }

  let isolatedVertexCount = 0;
  for (let v = 0; v < vertexCount; v++) if (!usedVertices[v]) isolatedVertexCount++;

  const duplicateVertexCount = countDuplicateVertices(position);

  edgeSamples.sort((a, b) => a - b);
  const medianEdgeLength = edgeSamples.length > 0 ? edgeSamples[edgeSamples.length >> 1] : 0;
  const meanEdgeLength = edgeSampleCount > 0 ? (medianEdgeSampleSum / edgeSampleCount) : 0;

  // 闭合性只看拓扑：每条边恰好被两个三角形共享。退化三角形另行统计，不影响闭合判断。
  const isClosed = triangleCount > 0 && openEdgeCount === 0 && nonManifoldEdgeCount === 0;

  return {
    vertexCount,
    triangleCount,
    bboxMin,
    bboxMax,
    size,
    surfaceArea,
    volume: isClosed ? Math.abs(signedVolume) : null,
    isClosed,
    openEdgeCount,
    nonManifoldEdgeCount,
    degenerateTriangleCount,
    duplicateVertexCount,
    isolatedVertexCount,
    medianEdgeLength: medianEdgeLength || meanEdgeLength,
  };
}

function addEdge(map: Map<number, number>, a: number, b: number, stride: number): void {
  if (a === b) return;
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  const key = lo * stride + hi;
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** 重复顶点：位置量化到 1e-5 mm 后同键出现多次，计冗余份数 */
function countDuplicateVertices(position: Float32Array): number {
  const inv = 1e5;
  const seen = new Set<string>();
  let duplicates = 0;
  for (let i = 0; i < position.length; i += 3) {
    const key = `${Math.round(position[i] * inv)},${Math.round(position[i + 1] * inv)},${Math.round(position[i + 2] * inv)}`;
    if (seen.has(key)) duplicates++;
    else seen.add(key);
  }
  return duplicates;
}
