import type { MeshData } from '../types';

/** 移除退化三角形（面积过小或索引重复），返回新的索引数组 */
export function removeDegenerateTriangles(mesh: MeshData, minArea = 1e-10): MeshData {
  const { position, index } = mesh;
  const vertexCount = Math.floor(position.length / 3);
  const srcIndex = index ?? sequentialIndex(vertexCount);
  const kept: number[] = [];

  for (let t = 0; t < srcIndex.length; t += 3) {
    const a = srcIndex[t], b = srcIndex[t + 1], c = srcIndex[t + 2];
    if (a === b || b === c || a === c) continue;
    if (triangleArea(position, a, b, c) < minArea) continue;
    kept.push(a, b, c);
  }

  return { ...mesh, index: new Uint32Array(kept) };
}

/** 删除未被任何三角形引用的孤立顶点，并重映射索引 */
export function removeUnusedVertices(mesh: MeshData): MeshData {
  const { position, index } = mesh;
  const vertexCount = Math.floor(position.length / 3);
  const srcIndex = index ?? sequentialIndex(vertexCount);

  const used = new Uint8Array(vertexCount);
  for (let i = 0; i < srcIndex.length; i++) used[srcIndex[i]] = 1;

  const remap = new Int32Array(vertexCount).fill(-1);
  const positions: number[] = [];
  for (let v = 0; v < vertexCount; v++) {
    if (!used[v]) continue;
    remap[v] = positions.length / 3;
    positions.push(position[v * 3], position[v * 3 + 1], position[v * 3 + 2]);
  }

  const newIndex = new Uint32Array(srcIndex.length);
  for (let i = 0; i < srcIndex.length; i++) newIndex[i] = remap[srcIndex[i]];

  return { position: new Float32Array(positions), index: newIndex };
}

function triangleArea(position: Float32Array, a: number, b: number, c: number): number {
  const ax = position[a * 3], ay = position[a * 3 + 1], az = position[a * 3 + 2];
  const abx = position[b * 3] - ax, aby = position[b * 3 + 1] - ay, abz = position[b * 3 + 2] - az;
  const acx = position[c * 3] - ax, acy = position[c * 3 + 1] - ay, acz = position[c * 3 + 2] - az;
  const cx = aby * acz - abz * acy;
  const cy = abz * acx - abx * acz;
  const cz = abx * acy - aby * acx;
  return Math.hypot(cx, cy, cz) / 2;
}

function sequentialIndex(vertexCount: number): Uint32Array {
  const arr = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) arr[i] = i;
  return arr;
}
