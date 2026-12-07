import type { MeshData } from '@/core/types';

/**
 * 网格导出（STL / OBJ / PLY）。
 *
 * 约定：
 * - 本文件不依赖 three，可被 Worker 与 Node 单测直接引用。
 * - 坐标单位 mm，与 core 层一致；导出前由调用方决定是否烘焙世界变换。
 * - 只写三角面。导出是"有损"的：STL 本身是三角形汤，共享拓扑会丢失，
 *   再导入时靠 `weldVertices` 恢复（见 `io/loaders/createLoader.ts`）。
 */

export type ExportFormat = 'stl' | 'stl-ascii' | 'obj' | 'ply' | 'ply-ascii';

export interface ExportScalar {
  /** 写入 PLY 的属性名，只允许 [A-Za-z_][A-Za-z0-9_]* */
  name: string;
  values: Float32Array;
}

export interface ExportOptions {
  /** 写进文件头的名称：STL 80 字节头 / OBJ 的 o 行 / PLY 的 comment */
  name?: string;
  /** 顶点标量场（如曲率）。只有 PLY 支持，STL / OBJ 会被忽略 */
  scalar?: ExportScalar | null;
}

export interface ExportResult {
  format: ExportFormat;
  extension: string;
  mimeType: string;
  /** 二进制格式为 ArrayBuffer，ASCII 格式为 string */
  content: ArrayBuffer | string;
  triangles: number;
  vertices: number;
  /** 实际字节数；ASCII 按 UTF-8 计 */
  byteLength: number;
  /** 实际写进文件的标量属性名（已清洗）；未写入为 null */
  scalarName: string | null;
}

export class MeshExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MeshExportError';
  }
}

const FORMAT_META: Record<ExportFormat, { extension: string; mimeType: string }> = {
  stl: { extension: 'stl', mimeType: 'model/stl' },
  'stl-ascii': { extension: 'stl', mimeType: 'model/stl' },
  obj: { extension: 'obj', mimeType: 'model/obj' },
  ply: { extension: 'ply', mimeType: 'application/octet-stream' },
  'ply-ascii': { extension: 'ply', mimeType: 'application/octet-stream' },
};

export const EXPORT_FORMATS: { format: ExportFormat; label: string; note: string }[] = [
  { format: 'stl', label: 'STL（二进制）', note: '3D 打印与手术导板通用，体积最小' },
  { format: 'stl-ascii', label: 'STL（ASCII）', note: '可读但体积约为二进制的 5 倍' },
  { format: 'obj', label: 'OBJ', note: '通用交换格式，保留共享顶点拓扑' },
  { format: 'ply', label: 'PLY（二进制）', note: '唯一能带顶点标量场（曲率/厚度）的格式' },
  { format: 'ply-ascii', label: 'PLY（ASCII）', note: '便于肉眼核对，不建议用于大模型' },
];

interface Triangles {
  count: number;
  /** 第 t 个三角形的三个顶点下标 */
  at(t: number): [number, number, number];
}

function readTriangles(data: MeshData): Triangles {
  const { position, index } = data;
  if (position.length % 3 !== 0) {
    throw new MeshExportError(`position 长度 ${position.length} 不是 3 的倍数`);
  }
  if (position.length === 0) throw new MeshExportError('网格没有顶点');

  if (index) {
    if (index.length % 3 !== 0) {
      throw new MeshExportError(`index 长度 ${index.length} 不是 3 的倍数`);
    }
    if (index.length === 0) throw new MeshExportError('网格没有三角面');
    return {
      count: index.length / 3,
      at: (t) => [index[t * 3], index[t * 3 + 1], index[t * 3 + 2]],
    };
  }

  const count = position.length / 9;
  if (count === 0) throw new MeshExportError('网格没有三角面');
  return {
    count,
    at: (t) => [t * 3, t * 3 + 1, t * 3 + 2],
  };
}

/** 三角形几何法线（未归一化的叉积长度即两倍面积）；退化三角形返回零向量 */
function facetNormal(
  position: Float32Array,
  a: number,
  b: number,
  c: number,
  out: Float32Array | number[],
  offset: number,
): void {
  const ax = position[a * 3];
  const ay = position[a * 3 + 1];
  const az = position[a * 3 + 2];
  const e1x = position[b * 3] - ax;
  const e1y = position[b * 3 + 1] - ay;
  const e1z = position[b * 3 + 2] - az;
  const e2x = position[c * 3] - ax;
  const e2y = position[c * 3 + 1] - ay;
  const e2z = position[c * 3 + 2] - az;

  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const length = Math.hypot(nx, ny, nz);

  // 退化三角形（零面积）没有定义良好的法线。写 0 而不是 NaN：
  // 很多 CAD 软件读到 NaN 会直接拒绝整个文件。
  if (length < 1e-20) {
    out[offset] = 0;
    out[offset + 1] = 0;
    out[offset + 2] = 0;
    return;
  }
  out[offset] = nx / length;
  out[offset + 1] = ny / length;
  out[offset + 2] = nz / length;
}

function sanitizeName(name: string | undefined, fallback: string): string {
  const trimmed = (name ?? '').replace(/[\r\n]+/g, ' ').trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

/** 文件名里不能出现的字符（含 Windows 保留字符与控制字符）统一换成下划线 */
export function buildExportFileName(modelName: string, extension: string): string {
  const base = modelName
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `${base.length > 0 ? base : 'model'}.${extension}`;
}

const utf8 = new TextEncoder();

function asciiResult(
  format: ExportFormat,
  text: string,
  triangles: number,
  vertices: number,
  scalarName: string | null = null,
): ExportResult {
  return {
    format,
    ...FORMAT_META[format],
    content: text,
    triangles,
    vertices,
    byteLength: utf8.encode(text).byteLength,
    scalarName,
  };
}

function binaryResult(
  format: ExportFormat,
  buffer: ArrayBuffer,
  triangles: number,
  vertices: number,
  scalarName: string | null = null,
): ExportResult {
  return {
    format,
    ...FORMAT_META[format],
    content: buffer,
    triangles,
    vertices,
    byteLength: buffer.byteLength,
    scalarName,
  };
}

/**
 * 二进制 STL：80 字节头 + uint32 面数 + 每面 50 字节（法线 3f + 顶点 9f + uint16 属性）。
 *
 * 文件头**不能**以 "solid" 开头：不少解析器靠这个前缀区分 ASCII 与二进制，
 * 二进制文件一旦被误判成 ASCII 就会读出乱码。
 */
export function serializeStlBinary(data: MeshData, options: ExportOptions = {}): ExportResult {
  const tris = readTriangles(data);
  const { position } = data;
  const vertexCount = position.length / 3;

  const buffer = new ArrayBuffer(84 + tris.count * 50);
  const view = new DataView(buffer);
  const header = utf8.encode(`Med3D Workbench ${sanitizeName(options.name, 'model')}`.slice(0, 79));
  // 第一个字节固定写 'M'，即便模型名被截断也不会出现 "solid" 前缀
  view.setUint8(0, 0x4d);
  for (let i = 1; i < header.length; i++) view.setUint8(i, header[i]);
  view.setUint32(80, tris.count, true);

  const normal = [0, 0, 0];
  let offset = 84;
  for (let t = 0; t < tris.count; t++) {
    const [a, b, c] = tris.at(t);
    facetNormal(position, a, b, c, normal, 0);
    for (let k = 0; k < 3; k++) view.setFloat32(offset + k * 4, normal[k], true);
    offset += 12;
    for (const v of [a, b, c]) {
      view.setFloat32(offset, position[v * 3], true);
      view.setFloat32(offset + 4, position[v * 3 + 1], true);
      view.setFloat32(offset + 8, position[v * 3 + 2], true);
      offset += 12;
    }
    view.setUint16(offset, 0, true); // 属性字节数，恒为 0
    offset += 2;
  }

  return binaryResult('stl', buffer, tris.count, vertexCount);
}

export function serializeStlAscii(data: MeshData, options: ExportOptions = {}): ExportResult {
  const tris = readTriangles(data);
  const { position } = data;
  const name = sanitizeName(options.name, 'model');
  const normal = [0, 0, 0];
  const lines: string[] = [`solid ${name}`];

  for (let t = 0; t < tris.count; t++) {
    const [a, b, c] = tris.at(t);
    facetNormal(position, a, b, c, normal, 0);
    lines.push(`  facet normal ${normal[0]} ${normal[1]} ${normal[2]}`);
    lines.push('    outer loop');
    for (const v of [a, b, c]) {
      lines.push(`      vertex ${position[v * 3]} ${position[v * 3 + 1]} ${position[v * 3 + 2]}`);
    }
    lines.push('    endloop');
    lines.push('  endfacet');
  }
  lines.push(`endsolid ${name}`);

  return asciiResult('stl-ascii', `${lines.join('\n')}\n`, tris.count, position.length / 3);
}

/**
 * OBJ：v 行写全部顶点（含未被引用的），f 行用 **1 起始**下标。
 *
 * 保留索引是 OBJ 相对 STL 的核心价值——共享顶点拓扑不丢，
 * 导入后无需焊接就能直接做曲率、布尔、截面。
 */
export function serializeObj(data: MeshData, options: ExportOptions = {}): ExportResult {
  const tris = readTriangles(data);
  const { position, normal } = data;
  const vertexCount = position.length / 3;
  const name = sanitizeName(options.name, 'model');
  const lines: string[] = [
    '# Med3D Workbench 导出',
    '# 单位 mm，Y-up 右手系',
    `o ${name}`,
  ];

  for (let v = 0; v < vertexCount; v++) {
    lines.push(`v ${position[v * 3]} ${position[v * 3 + 1]} ${position[v * 3 + 2]}`);
  }

  // 法线可选：只在数据自带顶点法线时写，避免给没有法线的网格凭空造一份
  const hasNormals = !!normal && normal.length === position.length;
  if (hasNormals && normal) {
    for (let v = 0; v < vertexCount; v++) {
      lines.push(`vn ${normal[v * 3]} ${normal[v * 3 + 1]} ${normal[v * 3 + 2]}`);
    }
  }

  for (let t = 0; t < tris.count; t++) {
    const [a, b, c] = tris.at(t);
    if (hasNormals) {
      lines.push(`f ${a + 1}//${a + 1} ${b + 1}//${b + 1} ${c + 1}//${c + 1}`);
    } else {
      lines.push(`f ${a + 1} ${b + 1} ${c + 1}`);
    }
  }

  return asciiResult('obj', `${lines.join('\n')}\n`, tris.count, vertexCount);
}

const PLY_SCALAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 把标量场名清洗成 PLY 属性名。
 *
 * 内部字段名允许连字符（`mean-curvature`），但 PLY 属性名应当是纯标识符：
 * 严格解析器遇到 `property float mean-curvature` 会直接报错。
 * 这里统一把非法字符换成下划线——比"拒绝导出"有用得多，
 * 因为用户并没有做错什么，只是我们的内部命名带了连字符。
 *
 * 纯非 ASCII 的名字（例如中文标签）清洗后只剩下划线，写进文件毫无意义，
 * 此时回退到 `scalar`，实际写入的名字通过 `ExportResult.scalarName` 回传给 UI。
 */
export function sanitizePlyPropertyName(name: string): string {
  let cleaned = name.replace(/[^A-Za-z0-9_]/g, '_');
  if (/^[0-9]/.test(cleaned)) cleaned = `_${cleaned}`;
  if (!/[A-Za-z0-9]/.test(cleaned)) return 'scalar';
  if (!PLY_SCALAR_NAME.test(cleaned)) {
    throw new MeshExportError(`标量场名清洗后仍不合法：${name}`);
  }
  return cleaned;
}

function plyHeader(
  format: 'binary_little_endian 1.0' | 'ascii 1.0',
  vertexCount: number,
  triangleCount: number,
  name: string,
  scalar: ExportScalar | null,
): string[] {
  const lines = ['ply', `format ${format}`, `comment Med3D Workbench ${name}`, 'comment unit mm'];
  lines.push(`element vertex ${vertexCount}`);
  lines.push('property float x', 'property float y', 'property float z');
  if (scalar) lines.push(`property float ${scalar.name}`);
  lines.push(`element face ${triangleCount}`);
  lines.push('property list uchar int vertex_indices');
  lines.push('end_header');
  return lines;
}

function resolveScalar(data: MeshData, scalar: ExportScalar | null | undefined): ExportScalar | null {
  if (!scalar) return null;
  if (scalar.values.length !== data.position.length / 3) {
    throw new MeshExportError(
      `标量场长度 ${scalar.values.length} 与顶点数 ${data.position.length / 3} 不一致`,
    );
  }
  return { name: sanitizePlyPropertyName(scalar.name), values: scalar.values };
}

/**
 * 二进制 PLY（little-endian）。
 *
 * PLY 是这三种格式里唯一能带**逐顶点属性**的，因此曲率/厚度伪彩结果
 * 只有导出成 PLY 才能在别的软件里继续看——这是它在这里存在的理由。
 */
export function serializePlyBinary(data: MeshData, options: ExportOptions = {}): ExportResult {
  const tris = readTriangles(data);
  const { position } = data;
  const vertexCount = position.length / 3;
  const scalar = resolveScalar(data, options.scalar);
  const name = sanitizeName(options.name, 'model');

  const headerText = `${plyHeader('binary_little_endian 1.0', vertexCount, tris.count, name, scalar).join('\n')}\n`;
  const headerBytes = utf8.encode(headerText);
  const vertexStride = 12 + (scalar ? 4 : 0);
  const faceStride = 1 + 12;
  const total = headerBytes.byteLength + vertexCount * vertexStride + tris.count * faceStride;

  const buffer = new ArrayBuffer(total);
  new Uint8Array(buffer, 0, headerBytes.byteLength).set(headerBytes);
  const view = new DataView(buffer);
  let offset = headerBytes.byteLength;

  for (let v = 0; v < vertexCount; v++) {
    view.setFloat32(offset, position[v * 3], true);
    view.setFloat32(offset + 4, position[v * 3 + 1], true);
    view.setFloat32(offset + 8, position[v * 3 + 2], true);
    offset += 12;
    if (scalar) {
      view.setFloat32(offset, scalar.values[v], true);
      offset += 4;
    }
  }

  for (let t = 0; t < tris.count; t++) {
    const [a, b, c] = tris.at(t);
    view.setUint8(offset, 3);
    view.setInt32(offset + 1, a, true);
    view.setInt32(offset + 5, b, true);
    view.setInt32(offset + 9, c, true);
    offset += faceStride;
  }

  return binaryResult('ply', buffer, tris.count, vertexCount, scalar ? scalar.name : null);
}

export function serializePlyAscii(data: MeshData, options: ExportOptions = {}): ExportResult {
  const tris = readTriangles(data);
  const { position } = data;
  const vertexCount = position.length / 3;
  const scalar = resolveScalar(data, options.scalar);
  const name = sanitizeName(options.name, 'model');

  const lines = plyHeader('ascii 1.0', vertexCount, tris.count, name, scalar);
  for (let v = 0; v < vertexCount; v++) {
    const row = [position[v * 3], position[v * 3 + 1], position[v * 3 + 2]];
    if (scalar) row.push(scalar.values[v]);
    lines.push(row.join(' '));
  }
  for (let t = 0; t < tris.count; t++) {
    const [a, b, c] = tris.at(t);
    lines.push(`3 ${a} ${b} ${c}`);
  }

  return asciiResult(
    'ply-ascii',
    `${lines.join('\n')}\n`,
    tris.count,
    vertexCount,
    scalar ? scalar.name : null,
  );
}

export function serializeMesh(
  data: MeshData,
  format: ExportFormat,
  options: ExportOptions = {},
): ExportResult {
  switch (format) {
    case 'stl':
      return serializeStlBinary(data, options);
    case 'stl-ascii':
      return serializeStlAscii(data, options);
    case 'obj':
      return serializeObj(data, options);
    case 'ply':
      return serializePlyBinary(data, options);
    case 'ply-ascii':
      return serializePlyAscii(data, options);
    default: {
      const never: never = format;
      throw new MeshExportError(`不支持的导出格式：${String(never)}`);
    }
  }
}
