import { BufferAttribute, BufferGeometry } from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import type { MeshData } from '@/core/types';
import { weldVertices } from '@/core/mesh/weld';

export type MeshFormat = 'stl' | 'obj' | 'ply';

export interface ParsedMesh {
  data: MeshData;
  format: MeshFormat;
  parseMs: number;
  /** 导入时发生的规格化处理说明，展示在导入日志里 */
  notes: string[];
}

export class MeshLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MeshLoadError';
  }
}

export function detectFormat(fileName: string): MeshFormat | null {
  const ext = fileName.split('.').pop()?.toLowerCase();
  if (ext === 'stl') return 'stl';
  if (ext === 'obj') return 'obj';
  if (ext === 'ply') return 'ply';
  return null;
}

/**
 * 解析本地网格文件。
 *
 * 使用 three 官方 Loader 作为解析基线（PRD 8.2）；
 * 手写解析器只用于 DATA-005 的对照实验，不进入生产路径。
 */
export async function parseMeshFile(file: File): Promise<ParsedMesh> {
  const format = detectFormat(file.name);
  if (!format) {
    throw new MeshLoadError(`不支持的文件类型：${file.name}（仅支持 STL / OBJ / PLY）`);
  }
  if (file.size === 0) {
    throw new MeshLoadError('文件内容为空');
  }

  const payload = format === 'obj' ? await file.text() : await file.arrayBuffer();
  return parseMeshBuffer(format, payload);
}

/**
 * 纯内存网格解析 + 焊接（无 File/DOM 依赖，可在 Worker 内复用）。
 */
export function parseMeshBuffer(format: MeshFormat, payload: ArrayBuffer | string): ParsedMesh {
  const started = performance.now();
  const notes: string[] = [];

  let geometry: BufferGeometry;
  try {
    if (format === 'obj') {
      const text = typeof payload === 'string' ? payload : new TextDecoder().decode(payload);
      geometry = geometryFromObj(text);
    } else {
      const buffer =
        payload instanceof ArrayBuffer ? payload : new TextEncoder().encode(payload).buffer;
      geometry =
        format === 'stl'
          ? new STLLoader().parse(buffer)
          : new PLYLoader().parse(buffer);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new MeshLoadError(`解析失败：${detail}`);
  }

  const raw = toMeshData(geometry);
  geometry.dispose();

  if (raw.position.length === 0) {
    throw new MeshLoadError('解析结果为空，文件可能已损坏或不包含三角面');
  }

  // STL 是无索引的三角形汤，OBJ 经 three 的 OBJLoader 也会退化成三角形汤。
  // 导入时焊接重复顶点以恢复共享拓扑，否则后续法线平均、截面闭环、布尔运算都会失效。
  let data = raw;
  if (!raw.index) {
    const welded = weldVertices(raw, 1e-4);
    data = welded.mesh;
    const before = raw.position.length / 3;
    const after = data.position.length / 3;
    notes.push(`焊接重复顶点：${before.toLocaleString()} → ${after.toLocaleString()}`);
    if (welded.collapsedTriangles > 0) {
      notes.push(`剔除退化三角形：${welded.collapsedTriangles}`);
    }
  }

  return {
    data,
    format,
    parseMs: Number((performance.now() - started).toFixed(1)),
    notes,
  };
}

function geometryFromObj(text: string): BufferGeometry {
  if (text.trim().length === 0) throw new MeshLoadError('OBJ 内容为空');
  const group = new OBJLoader().parse(text);

  const positions: number[] = [];
  const indices: number[] = [];
  let vertexOffset = 0;
  /** three 的 OBJLoader 会按 (v, vt, vn) 组合去重，产出的一律是非索引几何 */
  let sawIndex = false;

  group.traverse((child) => {
    const geometry = (child as { geometry?: BufferGeometry }).geometry;
    if (!geometry) return;
    const position = geometry.getAttribute('position');
    if (!position) return;

    for (let i = 0; i < position.count; i++) {
      positions.push(position.getX(i), position.getY(i), position.getZ(i));
    }

    const index = geometry.getIndex();
    if (index) {
      sawIndex = true;
      for (let i = 0; i < index.count; i++) indices.push(index.getX(i) + vertexOffset);
    }
    vertexOffset += position.count;
  });

  if (positions.length === 0) throw new MeshLoadError('OBJ 中未找到网格数据');

  const merged = new BufferGeometry();
  merged.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  // 关键：不要给非索引几何补顺序索引。
  // 补了索引 `parseMeshFile` 就会跳过焊接，OBJ 导入的模型顶点全是重复的，
  // 开放边数等于三角形数，布尔校验、曲率有效性、截面闭环全部失效。
  if (sawIndex) merged.setIndex(indices);
  return merged;
}

function toMeshData(geometry: BufferGeometry): MeshData {
  const positionAttr = geometry.getAttribute('position');
  if (!positionAttr) throw new MeshLoadError('几何体缺少 position 属性');

  const position = new Float32Array(positionAttr.count * 3);
  for (let i = 0; i < positionAttr.count; i++) {
    position[i * 3] = positionAttr.getX(i);
    position[i * 3 + 1] = positionAttr.getY(i);
    position[i * 3 + 2] = positionAttr.getZ(i);
  }

  const indexAttr = geometry.getIndex();
  const index = indexAttr
    ? Uint32Array.from({ length: indexAttr.count }, (_, i) => indexAttr.getX(i))
    : undefined;

  return { position, index };
}
