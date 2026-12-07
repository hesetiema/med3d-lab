import type { MeshData } from '../types';

export interface WeldResult {
  mesh: MeshData;
  /** 被合并掉的顶点数量 */
  mergedVertices: number;
  /** 焊接后因索引重复而消失的三角形数量 */
  collapsedTriangles: number;
}

/**
 * 重复顶点焊接（MESH-002）。
 *
 * 坐标按容差量化后哈希，同一 key 的顶点复用首个索引。
 * 焊接会让原本"看起来闭合"的网格真正在拓扑上闭合，
 * 这是布尔运算与封口的前置条件。
 */
export function weldVertices(mesh: MeshData, tolerance = 1e-4): WeldResult {
  const { position } = mesh;
  const vertexCount = Math.floor(position.length / 3);
  const index = mesh.index ?? sequentialIndex(vertexCount);
  const inv = 1 / Math.max(tolerance, 1e-9);

  const keyToNew = new Map<string, number>();
  const remap = new Int32Array(vertexCount);
  const newPositions: number[] = [];

  for (let v = 0; v < vertexCount; v++) {
    const x = position[v * 3];
    const y = position[v * 3 + 1];
    const z = position[v * 3 + 2];
    const key = `${Math.round(x * inv)},${Math.round(y * inv)},${Math.round(z * inv)}`;
    const existing = keyToNew.get(key);
    if (existing !== undefined) {
      remap[v] = existing;
    } else {
      const newIndex = newPositions.length / 3;
      keyToNew.set(key, newIndex);
      newPositions.push(x, y, z);
      remap[v] = newIndex;
    }
  }

  const newIndex: number[] = [];
  let collapsedTriangles = 0;
  for (let t = 0; t < index.length; t += 3) {
    const a = remap[index[t]];
    const b = remap[index[t + 1]];
    const c = remap[index[t + 2]];
    if (a === b || b === c || a === c) {
      collapsedTriangles++;
      continue;
    }
    newIndex.push(a, b, c);
  }

  return {
    mesh: {
      position: new Float32Array(newPositions),
      index: new Uint32Array(newIndex),
    },
    mergedVertices: vertexCount - newPositions.length / 3,
    collapsedTriangles,
  };
}

function sequentialIndex(vertexCount: number): Uint32Array {
  const arr = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) arr[i] = i;
  return arr;
}
