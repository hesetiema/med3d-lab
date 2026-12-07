import { describe, expect, it } from 'vitest';
import {
  buildExportFileName,
  EXPORT_FORMATS,
  MeshExportError,
  serializeMesh,
  serializeObj,
  serializePlyBinary,
  serializeStlAscii,
  serializeStlBinary,
} from '@/io/exporters/serialize';
import { parseMeshFile } from '@/io/loaders/createLoader';
import { computeMeshStats } from '@/core/geometry/meshStats';
import { applyRigidTransform } from '@/core/mesh/transform';
import { createBox, createSphere } from '@/io/samples/procedural';
import type { MeshData } from '@/core/types';

function toFile(result: { content: ArrayBuffer | string; extension: string }, name: string): File {
  const part: BlobPart = typeof result.content === 'string' ? result.content : result.content;
  return new File([part], `${name}.${result.extension}`);
}

async function roundTrip(data: MeshData, format: Parameters<typeof serializeMesh>[1]) {
  const result = serializeMesh(data, format, { name: 'round-trip' });
  const parsed = await parseMeshFile(toFile(result, 'round-trip'));
  return { result, parsed };
}

function triangleCount(data: MeshData): number {
  return (data.index?.length ?? data.position.length / 3) / 3;
}

describe('STL 二进制导出', () => {
  it('字节布局：80 头 + uint32 面数 + 每面 50 字节', () => {
    const mesh = createBox(100);
    const result = serializeStlBinary(mesh, { name: 'box' });
    const triangles = triangleCount(mesh);

    expect(result.triangles).toBe(triangles);
    expect(result.vertices).toBe(mesh.position.length / 3);
    expect(result.byteLength).toBe(84 + triangles * 50);

    const view = new DataView(result.content as ArrayBuffer);
    expect(view.getUint32(80, true)).toBe(triangles);
  });

  it('文件头不以 "solid" 开头（否则会被解析器误判成 ASCII）', () => {
    // 模型名故意取成 solid 开头，验证前缀仍然被固定的首字节压掉
    const result = serializeStlBinary(createBox(10), { name: 'solid-ish-model' });
    const bytes = new Uint8Array(result.content as ArrayBuffer);
    const head = String.fromCharCode(...bytes.subarray(0, 5));
    expect(head.startsWith('solid')).toBe(false);
    expect(bytes[0]).toBe(0x4d); // 'M'
  });

  it('面法线是单位向量，且与三角形绕向一致', () => {
    // 单个朝 +Z 的三角形
    const mesh: MeshData = {
      position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    };
    const result = serializeStlBinary(mesh);
    const view = new DataView(result.content as ArrayBuffer);
    expect(view.getFloat32(84, true)).toBeCloseTo(0, 6);
    expect(view.getFloat32(88, true)).toBeCloseTo(0, 6);
    expect(view.getFloat32(92, true)).toBeCloseTo(1, 6);
  });

  it('退化三角形写零法线而不是 NaN', () => {
    const mesh: MeshData = {
      position: new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0]), // 三点共线
    };
    const view = new DataView(serializeStlBinary(mesh).content as ArrayBuffer);
    for (let k = 0; k < 3; k++) {
      const value = view.getFloat32(84 + k * 4, true);
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBe(0);
    }
  });

  it('与导入器往返：面数、包围盒、体积一致', async () => {
    const mesh = createSphere(50, 48, 24);
    const before = computeMeshStats(mesh);
    const { result, parsed } = await roundTrip(mesh, 'stl');

    expect(result.triangles).toBe(before.triangleCount);
    expect(parsed.format).toBe('stl');
    expect(triangleCount(parsed.data)).toBe(before.triangleCount);

    const after = computeMeshStats(parsed.data);
    expect(after.bboxMin[0]).toBeCloseTo(before.bboxMin[0], 3);
    expect(after.bboxMax[2]).toBeCloseTo(before.bboxMax[2], 3);
    expect(after.surfaceArea).toBeCloseTo(before.surfaceArea, 0);
    expect(after.volume ?? 0).toBeCloseTo(before.volume ?? 0, 0);
    // STL 是三角形汤，焊接后必须恢复成闭合流形，否则下游布尔/曲率全废
    expect(after.isClosed).toBe(true);
    expect(after.openEdgeCount).toBe(0);
  });

  it('ASCII 与二进制导出的是同一份几何', async () => {
    const mesh = createBox(40);
    const binary = await roundTrip(mesh, 'stl');
    const ascii = await roundTrip(mesh, 'stl-ascii');

    expect(ascii.result.triangles).toBe(binary.result.triangles);
    const a = computeMeshStats(binary.parsed.data);
    const b = computeMeshStats(ascii.parsed.data);
    expect(b.surfaceArea).toBeCloseTo(a.surfaceArea, 3);
    expect(b.volume ?? 0).toBeCloseTo(a.volume ?? 0, 3);
  });

  it('ASCII STL 结构完整', () => {
    const text = serializeStlAscii(createBox(10), { name: 'box' }).content as string;
    expect(text.startsWith('solid box\n')).toBe(true);
    expect(text.trimEnd().endsWith('endsolid box')).toBe(true);
    expect((text.match(/facet normal/g) ?? []).length).toBe(12);
    expect((text.match(/outer loop/g) ?? []).length).toBe(12);
    expect((text.match(/vertex /g) ?? []).length).toBe(36);
  });
});

describe('OBJ 导出', () => {
  it('f 行用 1 起始下标，且引用全部落在顶点范围内', () => {
    const mesh = createBox(20);
    const text = serializeObj(mesh, { name: 'box' }).content as string;
    const vertexLines = text.split('\n').filter((l) => l.startsWith('v '));
    const faceLines = text.split('\n').filter((l) => l.startsWith('f '));

    expect(vertexLines.length).toBe(mesh.position.length / 3);
    expect(faceLines.length).toBe(triangleCount(mesh));
    for (const line of faceLines) {
      const indices = line.split(/\s+/).slice(1).map((token) => Number(token.split('/')[0]));
      expect(indices.length).toBe(3);
      for (const i of indices) {
        expect(i).toBeGreaterThanOrEqual(1);
        expect(i).toBeLessThanOrEqual(vertexLines.length);
      }
    }
  });

  it('保留共享拓扑：焊接后顶点数回到原值、网格闭合', async () => {
    const mesh = createSphere(30, 24, 12);
    const { parsed } = await roundTrip(mesh, 'obj');
    const stats = computeMeshStats(parsed.data);

    expect(stats.triangleCount).toBe(triangleCount(mesh));
    // three 的 OBJLoader 一律产出非索引几何，导入器必须靠焊接把共享顶点找回来
    expect(stats.vertexCount).toBe(mesh.position.length / 3);
    expect(stats.isClosed).toBe(true);
    expect(stats.openEdgeCount).toBe(0);
    expect(parsed.notes.some((n) => n.includes('焊接'))).toBe(true);
  });

  it('自带顶点法线时才写 vn，并输出 v//vn 形式的面', () => {
    const mesh = createBox(10);
    const withNormals: MeshData = {
      ...mesh,
      normal: new Float32Array(mesh.position.length).fill(1),
    };
    const plain = serializeObj(mesh).content as string;
    const rich = serializeObj(withNormals).content as string;

    expect(plain.includes('\nvn ')).toBe(false);
    expect(rich.includes('\nvn ')).toBe(true);
    expect(rich.includes('//')).toBe(true);
    expect(plain.includes('//')).toBe(false);
  });
});

describe('PLY 导出', () => {
  it('二进制头与字节布局正确', () => {
    const mesh = createBox(10);
    const result = serializePlyBinary(mesh, { name: 'box' });
    const bytes = new Uint8Array(result.content as ArrayBuffer);
    const headerText = new TextDecoder().decode(bytes.subarray(0, 512));
    const headerEnd = headerText.indexOf('end_header\n');
    expect(headerEnd).toBeGreaterThan(0);

    const header = headerText.slice(0, headerEnd);
    expect(header.startsWith('ply\n')).toBe(true);
    expect(header).toContain('format binary_little_endian 1.0');
    expect(header).toContain(`element vertex ${mesh.position.length / 3}`);
    expect(header).toContain(`element face ${triangleCount(mesh)}`);
    expect(header).toContain('property list uchar int vertex_indices');

    const headerLength = new TextEncoder().encode(headerText.slice(0, headerEnd + 'end_header\n'.length))
      .byteLength;
    expect(result.byteLength).toBe(headerLength + (mesh.position.length / 3) * 12 + triangleCount(mesh) * 13);
  });

  it('带标量场时多写一个 float 属性，字节里能原样读回', async () => {
    const mesh = createBox(10);
    const vertexCount = mesh.position.length / 3;
    const values = new Float32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) values[i] = i * 0.5;

    const result = serializePlyBinary(mesh, { name: 'box', scalar: { name: 'curvature', values } });
    const bytes = new Uint8Array(result.content as ArrayBuffer);
    const headerText = new TextDecoder().decode(bytes.subarray(0, 512));
    expect(headerText).toContain('property float curvature');
    expect(result.scalarName).toBe('curvature');

    // 手算头长度后按 16 字节/顶点读回标量，逐个比对
    const headerLength = new TextEncoder().encode(
      headerText.slice(0, headerText.indexOf('end_header\n') + 'end_header\n'.length),
    ).byteLength;
    expect(result.byteLength).toBe(headerLength + vertexCount * 16 + triangleCount(mesh) * 13);

    const view = new DataView(result.content as ArrayBuffer);
    for (let v = 0; v < vertexCount; v++) {
      expect(view.getFloat32(headerLength + v * 16 + 12, true)).toBe(values[v]);
    }

    const parsed = await parseMeshFile(toFile(result, 'box'));
    expect(triangleCount(parsed.data)).toBe(triangleCount(mesh));
    expect(parsed.data.position.length).toBe(mesh.position.length);
  });

  it('标量场长度不匹配时拒绝导出', () => {
    const mesh = createBox(10);
    expect(() =>
      serializePlyBinary(mesh, { scalar: { name: 'curvature', values: new Float32Array(3) } }),
    ).toThrow(MeshExportError);
  });

  it('内部字段名带连字符时清洗成合法 PLY 属性名', () => {
    const mesh = createBox(10);
    const values = new Float32Array(mesh.position.length / 3);
    const result = serializePlyBinary(mesh, {
      scalar: { name: 'mean-curvature', values },
    });
    const headerText = new TextDecoder().decode(
      new Uint8Array(result.content as ArrayBuffer).subarray(0, 512),
    );

    expect(headerText).toContain('property float mean_curvature');
    expect(headerText).not.toContain('mean-curvature');
    // 实际写入的属性名要回传，UI 才能告诉用户文件里叫什么
    expect(result.scalarName).toBe('mean_curvature');
  });

  it('标量场名里的换行不会往 PLY 头里注入新属性', () => {
    const mesh = createBox(10);
    const values = new Float32Array(mesh.position.length / 3);
    const result = serializePlyBinary(mesh, {
      scalar: { name: 'a b\nproperty float injected', values },
    });
    const headerText = new TextDecoder().decode(
      new Uint8Array(result.content as ArrayBuffer).subarray(0, 512),
    );
    const propertyLines = headerText.split('\n').filter((l) => l.startsWith('property float'));

    expect(propertyLines).toEqual(['property float x', 'property float y', 'property float z', 'property float a_b_property_float_injected']);
  });

  it('纯非 ASCII 的标量名回退到 scalar，而不是写一堆下划线', () => {
    const mesh = createBox(10);
    const values = new Float32Array(mesh.position.length / 3);
    const result = serializePlyBinary(mesh, { scalar: { name: '曲率', values } });
    const headerText = new TextDecoder().decode(
      new Uint8Array(result.content as ArrayBuffer).subarray(0, 512),
    );

    expect(headerText).toContain('property float scalar');
    expect(result.scalarName).toBe('scalar');
  });

  it('以数字开头的标量名补下划线前缀', () => {
    const mesh = createBox(10);
    const values = new Float32Array(mesh.position.length / 3);
    const result = serializePlyBinary(mesh, { scalar: { name: '2nd field', values } });
    expect(result.scalarName).toBe('_2nd_field');
  });

  it('ASCII 与二进制导出的是同一份几何', async () => {
    const mesh = createSphere(25, 24, 12);
    const binary = await roundTrip(mesh, 'ply');
    const ascii = await roundTrip(mesh, 'ply-ascii');

    expect(ascii.result.triangles).toBe(binary.result.triangles);
    const a = computeMeshStats(binary.parsed.data);
    const b = computeMeshStats(ascii.parsed.data);
    expect(b.vertexCount).toBe(a.vertexCount);
    expect(b.surfaceArea).toBeCloseTo(a.surfaceArea, 3);
  });
});

describe('导出通用约定', () => {
  it('变换烘焙后再导出，世界坐标与屏幕一致', async () => {
    const mesh = createBox(20);
    const world = applyRigidTransform(mesh, { position: [100, 0, 0], rotationYDeg: 90 });
    const { parsed } = await roundTrip(world, 'stl');
    const stats = computeMeshStats(parsed.data);

    // 20 的方块绕 Y 转 90° 再平移 100：包围盒中心落在 x=100
    expect((stats.bboxMin[0] + stats.bboxMax[0]) / 2).toBeCloseTo(100, 2);
    expect(stats.size[0]).toBeCloseTo(20, 2);
  });

  it('五种格式都能导出并给出扩展名与字节数', () => {
    const mesh = createBox(10);
    for (const { format } of EXPORT_FORMATS) {
      const result = serializeMesh(mesh, format, { name: 'box' });
      expect(result.format).toBe(format);
      expect(result.extension.length).toBeGreaterThan(0);
      expect(result.byteLength).toBeGreaterThan(0);
      expect(result.triangles).toBe(triangleCount(mesh));
    }
  });

  it('空网格与非整除索引被拒绝，而不是导出半个文件', () => {
    expect(() => serializeStlBinary({ position: new Float32Array(0) })).toThrow(MeshExportError);
    expect(() =>
      serializeStlBinary({
        position: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        index: new Uint32Array([0, 1]),
      }),
    ).toThrow(MeshExportError);
    expect(() => serializeStlBinary({ position: new Float32Array([0, 0]) })).toThrow(MeshExportError);
  });

  it('文件名清洗：非法字符与空白换成下划线', () => {
    expect(buildExportFileName('股骨 / 左侧:v2', 'stl')).toBe('股骨_左侧_v2.stl');
    expect(buildExportFileName('   ', 'ply')).toBe('model.ply');
    expect(buildExportFileName('a\\b*c?"d<e>f|g', 'obj')).toBe('a_b_c_d_e_f_g.obj');
  });

  it('名称里的换行不会破坏文件头结构', () => {
    const text = serializeObj(createBox(10), { name: 'evil\nf 1 2 3' }).content as string;
    const oLines = text.split('\n').filter((l) => l.startsWith('o '));
    expect(oLines.length).toBe(1);
  });
});
