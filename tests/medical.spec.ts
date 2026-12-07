import { describe, expect, it } from 'vitest';
import { parseNifti } from '@/io/medical/nifti';
import { parseMetaImage } from '@/io/medical/metaImage';
import { parseDicomSeries } from '@/io/medical/dicom';
import { detectFormat, loadVolumeFromFiles } from '@/io/medical';
import { extractSlice } from '@/core/imaging/mpr';

// ---------- 构造测试用二进制 ----------

function ascii(text: string, padByte = 0x20): Uint8Array {
  const bytes = new Uint8Array(text.length + (text.length % 2));
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  for (let i = text.length; i < bytes.length; i++) bytes[i] = padByte;
  return bytes;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u16(value: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, value, true);
  return b;
}

function u32(value: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, value, true);
  return b;
}

/** 写一个 Explicit VR LE 的 DICOM 元素 */
function dicomElement(group: number, element: number, vr: string, value: Uint8Array): Uint8Array {
  const tag = new Uint8Array(4);
  const view = new DataView(tag.buffer);
  view.setUint16(0, group, true);
  view.setUint16(2, element, true);
  const padded = value.length % 2 === 0 ? value : concat([value, new Uint8Array(1)]);
  const longVr = ['OB', 'OW', 'OF', 'SQ', 'UT', 'UN'].includes(vr);
  if (longVr) {
    return concat([tag, ascii(vr), u16(0), u32(padded.length), padded]);
  }
  return concat([tag, ascii(vr), u16(padded.length), padded]);
}

interface SliceSpec {
  instance: number;
  ipp: [number, number, number];
  rows: number;
  cols: number;
  pixels: Int16Array;
}

function buildDicom(spec: SliceSpec, transferSyntax = '1.2.840.10008.1.2.1'): Uint8Array {
  const metaBody = dicomElement(0x0002, 0x0010, 'UI', ascii(transferSyntax, 0x00));
  const meta = concat([dicomElement(0x0002, 0x0000, 'UL', u32(metaBody.length)), metaBody]);

  const pixelBytes = new Uint8Array(spec.pixels.length * 2);
  const pv = new DataView(pixelBytes.buffer);
  for (let i = 0; i < spec.pixels.length; i++) pv.setInt16(i * 2, spec.pixels[i], true);

  const dataset = concat([
    dicomElement(0x0008, 0x0060, 'CS', ascii('CT')),
    dicomElement(0x0008, 0x103e, 'LO', ascii('Test Series')),
    dicomElement(0x0018, 0x0050, 'DS', ascii('2.5')),
    dicomElement(0x0020, 0x0013, 'IS', ascii(String(spec.instance))),
    dicomElement(0x0020, 0x0032, 'DS', ascii(spec.ipp.join('\\'))),
    dicomElement(0x0020, 0x0037, 'DS', ascii('1\\0\\0\\0\\1\\0')),
    dicomElement(0x0028, 0x0008, 'IS', ascii('1')),
    dicomElement(0x0028, 0x0010, 'US', u16(spec.rows)),
    dicomElement(0x0028, 0x0011, 'US', u16(spec.cols)),
    dicomElement(0x0028, 0x0030, 'DS', ascii('0.8\\0.8')),
    dicomElement(0x0028, 0x0100, 'US', u16(16)),
    dicomElement(0x0028, 0x0103, 'US', u16(1)),
    dicomElement(0x0028, 0x1052, 'DS', ascii('-1024')),
    dicomElement(0x0028, 0x1053, 'DS', ascii('1')),
    dicomElement(0x0028, 0x1050, 'DS', ascii('400')),
    dicomElement(0x0028, 0x1051, 'DS', ascii('1800')),
    dicomElement(0x7fe0, 0x0010, 'OW', pixelBytes),
  ]);

  return concat([new Uint8Array(128), ascii('DICM'), meta, dataset]);
}

function buildMha(dims: [number, number, number], spacing: [number, number, number]): Uint8Array {
  const header = [
    'ObjectType = Image',
    'NDims = 3',
    'BinaryData = True',
    'BinaryDataByteOrderMSB = False',
    'CompressedData = False',
    `DimSize = ${dims.join(' ')}`,
    `ElementSpacing = ${spacing.join(' ')}`,
    'TransformMatrix = 1 0 0 0 -1 0 0 0 1',
    'Offset = -10 -20 30',
    'ElementType = MET_SHORT',
    'ElementDataFile = LOCAL',
    '',
  ].join('\n');
  const count = dims[0] * dims[1] * dims[2];
  const pixels = new Uint8Array(count * 2);
  const view = new DataView(pixels.buffer);
  for (let i = 0; i < count; i++) view.setInt16(i * 2, i % 1000, true);
  return concat([ascii(header, 0x20), pixels]);
}

function buildNifti(dims: [number, number, number], spacing: number, originRas: [number, number, number]): Uint8Array {
  const header = new Uint8Array(352);
  const view = new DataView(header.buffer);
  view.setInt32(0, 348, true);
  view.setInt16(40, 3, true);
  view.setInt16(42, dims[0], true);
  view.setInt16(44, dims[1], true);
  view.setInt16(46, dims[2], true);
  view.setInt16(48, 1, true);
  view.setInt16(70, 4, true); // datatype int16
  view.setInt16(72, 16, true);
  for (let i = 1; i <= 3; i++) view.setFloat32(76 + i * 4, spacing, true);
  view.setFloat32(108, 352, true); // vox_offset
  view.setFloat32(112, 1, true); // slope
  view.setInt16(254, 1, true); // sform_code
  // srow：对角矩阵 + 平移（RAS）
  view.setFloat32(280, spacing, true);
  view.setFloat32(296 + 4, spacing, true);
  view.setFloat32(312 + 8, spacing, true);
  view.setFloat32(280 + 12, originRas[0], true);
  view.setFloat32(296 + 12, originRas[1], true);
  view.setFloat32(312 + 12, originRas[2], true);
  header[344] = 'n'.charCodeAt(0);
  header[345] = '+'.charCodeAt(0);
  header[346] = '1'.charCodeAt(0);
  header[347] = 0;

  const count = dims[0] * dims[1] * dims[2];
  const pixels = new Uint8Array(count * 2);
  const pv = new DataView(pixels.buffer);
  for (let i = 0; i < count; i++) pv.setInt16(i * 2, 100, true);
  return concat([header, pixels]);
}

// ---------- 测试 ----------

describe('格式识别', () => {
  it('优先看 DICM 魔数而不是扩展名', () => {
    const dicom = buildDicom({ instance: 1, ipp: [0, 0, 0], rows: 2, cols: 2, pixels: new Int16Array(4) });
    expect(detectFormat('scan.bin', dicom)).toBe('dicom');
    expect(detectFormat('a.nii.gz', new Uint8Array(10))).toBe('nifti');
    expect(detectFormat('a.mha', new Uint8Array(10))).toBe('metaimage');
    expect(detectFormat('a.xyz', new Uint8Array(10))).toBe('unknown');
  });
});

describe('MetaImage', () => {
  it('解析维度、间距与 TransformMatrix 给出的方向', async () => {
    const bytes = buildMha([4, 5, 6], [0.7, 0.8, 1.5]);
    const volume = await parseMetaImage({ name: 'test.mha', bytes }, performance.now());

    expect(volume.dims).toEqual([4, 5, 6]);
    expect(volume.spacing[0]).toBeCloseTo(0.7, 6);
    expect(volume.spacing[2]).toBeCloseTo(1.5, 6);
    // TransformMatrix 第二列为 (0,-1,0)，转换为 LPS 后 y 轴朝负方向
    expect(volume.axes[1]).toEqual([0, -1, 0]);
    expect(volume.origin).toEqual([-10, -20, 30]);
    expect(volume.meta.format).toBe('MetaImage');
    // MetaImage 不声明 HU，不能假装是 HU
    expect(volume.meta.valueUnit).toBe('a.u.');
  });
});

describe('NIfTI', () => {
  it('sform 的 RAS 坐标被转换成 LPS', async () => {
    const bytes = buildNifti([8, 9, 10], 1.2, [10, 20, 30]);
    const volume = await parseNifti({ name: 'test.nii', bytes }, performance.now());

    expect(volume.dims).toEqual([8, 9, 10]);
    expect(volume.spacing[0]).toBeCloseTo(1.2, 6);
    // RAS→LPS：x、y 取反，z 不变
    expect(volume.origin[0]).toBeCloseTo(-10, 5);
    expect(volume.origin[1]).toBeCloseTo(-20, 5);
    expect(volume.origin[2]).toBeCloseTo(30, 5);
    expect(volume.axes[0]).toEqual([-1, 0, 0]);
    expect(volume.meta.notes.join(' ')).toContain('sform');
  });

  it('文件被截断时报错而不是返回半个体积', async () => {
    const bytes = buildNifti([16, 16, 16], 1, [0, 0, 0]).subarray(0, 600);
    await expect(parseNifti({ name: 'cut.nii', bytes }, performance.now())).rejects.toThrow(/截断/);
  });
});

describe('DICOM 序列', () => {
  const rows = 4;
  const cols = 3;
  function slice(instance: number, z: number): Uint8Array {
    const pixels = new Int16Array(rows * cols);
    for (let i = 0; i < pixels.length; i++) pixels[i] = instance * 100 + i;
    return buildDicom({ instance, ipp: [0, 0, z], rows, cols, pixels });
  }

  it('乱序导入也能按 ImagePositionPatient 排好层序', async () => {
    const files = [
      { name: 'c.dcm', bytes: slice(3, 5) },
      { name: 'a.dcm', bytes: slice(1, 0) },
      { name: 'b.dcm', bytes: slice(2, 2.5) },
    ];
    const volume = await parseDicomSeries(files, performance.now());

    expect(volume.dims).toEqual([cols, rows, 3]);
    expect(volume.spacing[2]).toBeCloseTo(2.5, 5);
    expect(volume.origin).toEqual([0, 0, 0]);
    // 第一层是 instance=1 的像素，且已减去 -1024 的 intercept
    expect(volume.data[0]).toBe(100 - 1024);
    expect(volume.data[cols * rows]).toBe(200 - 1024);
    expect(volume.meta.valueUnit).toBe('HU');
  });

  it('层间距不均匀时给出警告而不是默默按中位数处理', async () => {
    const files = [
      { name: 'a.dcm', bytes: slice(1, 0) },
      { name: 'b.dcm', bytes: slice(2, 1) },
      { name: 'c.dcm', bytes: slice(3, 5) },
    ];
    const volume = await parseDicomSeries(files, performance.now());
    expect(volume.meta.warnings.join(' ')).toMatch(/层间距不一致/);
  });

  it('混合不同尺寸的切片时拒绝重建', async () => {
    const other = buildDicom({ instance: 2, ipp: [0, 0, 1], rows: 5, cols: 5, pixels: new Int16Array(25) });
    await expect(
      parseDicomSeries(
        [
          { name: 'a.dcm', bytes: slice(1, 0) },
          { name: 'b.dcm', bytes: other },
        ],
        performance.now(),
      ),
    ).rejects.toThrow(/尺寸不一致/);
  });

  it('压缩传输语法给出可操作的错误信息', async () => {
    const jpeg = buildDicom(
      { instance: 1, ipp: [0, 0, 0], rows: 2, cols: 2, pixels: new Int16Array(4) },
      '1.2.840.10008.1.2.4.70',
    );
    await expect(parseDicomSeries([{ name: 'j.dcm', bytes: jpeg }], performance.now())).rejects.toThrow(
      /不支持的传输语法/,
    );
  });
});

describe('导入调度', () => {
  it('一次选了多个 DICOM 就按序列处理', async () => {
    const pixels = new Int16Array(4);
    const files = [0, 1].map(
      (i) =>
        new File([buildDicom({ instance: i + 1, ipp: [0, 0, i * 2], rows: 2, cols: 2, pixels }) as unknown as BlobPart], `s${i}.dcm`),
    );
    const volume = await loadVolumeFromFiles(files);
    expect(volume.dims[2]).toBe(2);
    expect(volume.spacing[2]).toBe(2);
    const slice0 = extractSlice(volume, 2, 0);
    expect(slice0.cols).toBe(2);
  });

  it('同时选多个非 DICOM 文件时明确拒绝', async () => {
    const files = [
      new File([buildMha([2, 2, 2], [1, 1, 1]) as unknown as BlobPart], 'a.mha'),
      new File([buildMha([2, 2, 2], [1, 1, 1]) as unknown as BlobPart], 'b.mha'),
    ];
    await expect(loadVolumeFromFiles(files)).rejects.toThrow(/一次只能导入一个体数据文件/);
  });
});
