/**
 * MetaImage（.mha / .mhd）解析。
 *
 * 选它是因为 Kitware 的公共数据集大量以该格式发布，且格式极简：
 * 纯文本头 + 原始/压缩像素体，没有私有转移语法。
 *
 * 几何约定：MetaImage 用
 *   x_physical = TransformMatrix · (index ⊙ ElementSpacing) + Offset
 * 描述索引到物理坐标的映射，物理空间为 LPS。因此
 *   axes[k]   = normalize(TransformMatrix 第 k 列)
 *   spacing[k]= |TransformMatrix 第 k 列| · ElementSpacing[k]
 */
import type { Vec3 } from '@/core/types';
import type { VoxelArray, VolumeData } from '@/core/imaging/types';
import { ImagingError, buildVolume, normalize, type BinarySource } from './common';
import { decompress } from './decompress';

type ElementType = 'MET_UCHAR' | 'MET_CHAR' | 'MET_USHORT' | 'MET_SHORT' | 'MET_UINT' | 'MET_INT' | 'MET_FLOAT' | 'MET_DOUBLE';

const ELEMENT_INFO: Record<ElementType, { bytes: number; signed: boolean; float: boolean }> = {
  MET_UCHAR: { bytes: 1, signed: false, float: false },
  MET_CHAR: { bytes: 1, signed: true, float: false },
  MET_USHORT: { bytes: 2, signed: false, float: false },
  MET_SHORT: { bytes: 2, signed: true, float: false },
  MET_UINT: { bytes: 4, signed: false, float: false },
  MET_INT: { bytes: 4, signed: true, float: false },
  MET_FLOAT: { bytes: 4, signed: true, float: true },
  MET_DOUBLE: { bytes: 8, signed: true, float: true },
};

function numbers(value: string | undefined, count: number, fallback: number): number[] {
  if (!value) return new Array(count).fill(fallback);
  const parts = value
    .split(/\s+/)
    .filter(Boolean)
    .map(Number);
  if (parts.some((n) => !Number.isFinite(n))) {
    throw new ImagingError(`MetaImage 头部数值无法解析：${value}`);
  }
  return parts;
}

export async function parseMetaImage(src: BinarySource, startedAt: number): Promise<VolumeData> {
  const text = new TextDecoder('latin1').decode(src.bytes.subarray(0, Math.min(src.bytes.length, 8192)));
  const dataFileIdx = text.indexOf('ElementDataFile');
  if (dataFileIdx < 0) throw new ImagingError('不是有效的 MetaImage 文件：缺少 ElementDataFile 字段');

  // 头部以 ElementDataFile 所在行的换行结束，其后就是像素数据
  const lineEndInText = text.indexOf('\n', dataFileIdx);
  if (lineEndInText < 0) throw new ImagingError('MetaImage 头部不完整：ElementDataFile 行没有结束');

  const header: Record<string, string> = {};
  for (const line of text.slice(0, lineEndInText).split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z]+)\s*=\s*(.*?)\s*$/);
    if (match) header[match[1]] = match[2];
  }

  if (header.NDims && Number(header.NDims) !== 3) {
    throw new ImagingError(`只支持三维 MetaImage，当前 NDims=${header.NDims}`, '二维单张切片无法做 MPR 与三维重建');
  }
  if (header.ElementDataFile && header.ElementDataFile.toUpperCase() !== 'LOCAL') {
    throw new ImagingError(
      `MetaImage 使用了外部数据文件（${header.ElementDataFile}）`,
      '请把 .mhd 与同名 .raw 一起导入，或改用 .mha 单文件格式',
    );
  }

  const type = (header.ElementType ?? 'MET_SHORT').toUpperCase() as ElementType;
  const info = ELEMENT_INFO[type];
  if (!info) throw new ImagingError(`不支持的 MetaImage 元素类型：${header.ElementType}`);

  const dims = numbers(header.DimSize, 3, 0);
  if (dims.length < 3) throw new ImagingError('MetaImage 缺少 DimSize（三维尺寸）');
  const spacingRaw = numbers(header.ElementSpacing, 3, 1);
  const msb = (header.BinaryDataByteOrderMSB ?? 'False').toLowerCase() === 'true';

  let body = src.bytes.subarray(lineEndInText + 1);
  let compressionNote = '未压缩';
  if ((header.CompressedData ?? 'False').toLowerCase() === 'true') {
    body = await decompress(body, 'deflate');
    compressionNote = 'zlib 压缩';
  }

  const voxelCount = dims[0] * dims[1] * dims[2];
  const expectedBytes = voxelCount * info.bytes;
  if (body.byteLength < expectedBytes) {
    throw new ImagingError(
      `像素数据不足：需要 ${expectedBytes} 字节，实际 ${body.byteLength} 字节`,
      '文件可能下载不完整',
    );
  }

  // 视口偏移可能不是元素大小的整数倍，先复制到对齐缓冲区再建视图
  const aligned = new Uint8Array(body.subarray(0, expectedBytes));
  if (msb && info.bytes > 1) swapBytes(aligned, info.bytes);
  const data = toTypedArray(aligned, type);

  const matrix = numbers(header.TransformMatrix, 9, 0);
  const hasMatrix = matrix.some((v) => v !== 0);
  const m = hasMatrix
    ? [
        [matrix[0], matrix[1], matrix[2]],
        [matrix[3], matrix[4], matrix[5]],
        [matrix[6], matrix[7], matrix[8]],
      ]
    : [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ];

  const axes: [Vec3, Vec3, Vec3] = [
    normalize([m[0][0], m[1][0], m[2][0]]),
    normalize([m[0][1], m[1][1], m[2][1]]),
    normalize([m[0][2], m[1][2], m[2][2]]),
  ];
  const spacing: [number, number, number] = [
    Math.hypot(m[0][0], m[1][0], m[2][0]) * spacingRaw[0],
    Math.hypot(m[0][1], m[1][1], m[2][1]) * spacingRaw[1],
    Math.hypot(m[0][2], m[1][2], m[2][2]) * spacingRaw[2],
  ];

  const offset = numbers(header.Offset, 3, 0);
  const warnings: string[] = [];
  if (!hasMatrix) warnings.push('文件未声明 TransformMatrix，按轴向对齐处理');
  if (spacing.some((s) => !(s > 0))) throw new ImagingError('MetaImage 的 ElementSpacing 非法（必须为正）');

  return buildVolume({
    geometry: {
      dims: [dims[0], dims[1], dims[2]],
      spacing,
      origin: [offset[0], offset[1], offset[2]],
      axes,
    },
    data,
    meta: {
      sourceName: src.name,
      format: 'MetaImage',
      modality: header.AnatomicalOrientation ? 'CT/MR' : 'Image',
      // MetaImage 不携带 HU 标定信息，不能假设体素值等于 CT 值
      valueUnit: 'a.u.',
      parseMs: Number((performance.now() - startedAt).toFixed(1)),
      warnings,
      notes: [
        `${type} · ${info.bytes * 8} bit · ${compressionNote}`,
        header.AnatomicalOrientation ? `解剖方位 ${header.AnatomicalOrientation}` : '未声明解剖方位',
        'MetaImage 不携带 HU 标定，窗宽窗位按值域自适应',
      ],
    },
  });
}

function toTypedArray(bytes: Uint8Array, type: ElementType): VoxelArray {
  const count = bytes.byteLength / ELEMENT_INFO[type].bytes;
  const buffer = bytes.buffer;
  switch (type) {
    case 'MET_UCHAR':
      return new Uint8Array(buffer, bytes.byteOffset, count);
    case 'MET_CHAR':
      return new Int8Array(buffer, bytes.byteOffset, count);
    case 'MET_USHORT':
      return new Uint16Array(buffer, bytes.byteOffset, count);
    case 'MET_SHORT':
      return new Int16Array(buffer, bytes.byteOffset, count);
    case 'MET_UINT':
      return new Uint32Array(buffer, bytes.byteOffset, count);
    case 'MET_INT':
      return new Int32Array(buffer, bytes.byteOffset, count);
    case 'MET_FLOAT':
      return new Float32Array(buffer, bytes.byteOffset, count);
    case 'MET_DOUBLE':
      // 体素用双精度没有收益，转成 float32 省一半内存
      return Float32Array.from(new Float64Array(buffer, bytes.byteOffset, count));
  }
}

function swapBytes(bytes: Uint8Array, width: number): void {
  for (let i = 0; i + width <= bytes.length; i += width) {
    for (let a = 0, b = width - 1; a < b; a++, b--) {
      const tmp = bytes[i + a];
      bytes[i + a] = bytes[i + b];
      bytes[i + b] = tmp;
    }
  }
}
