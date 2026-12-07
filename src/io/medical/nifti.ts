/**
 * NIfTI-1 / NIfTI-2 解析（.nii / .nii.gz）。
 *
 * NIfTI 是科研与 AI 数据集的事实标准（dcm2niix、FSL、3D Slicer 都用它），
 * 与 DICOM 相比它的优势是单文件 + 内嵌仿射矩阵，劣势是没有患者/设备元数据。
 *
 * 关键细节：NIfTI 的世界坐标是 **RAS**（x 右、y 前、z 上），
 * 与 DICOM 的 LPS 差一次 x/y 取反。这里在解析末尾统一转到 LPS，
 * 之后所有模块（MPR 方位标注、MC 坐标）都不必再关心来源格式。
 */
import type { Vec3 } from '@/core/types';
import type { VoxelArray, VolumeData } from '@/core/imaging/types';
import { ImagingError, buildVolume, normalize, type BinarySource } from './common';
import { decompress, isGzip } from './decompress';

const DATATYPE: Record<number, { name: string; bytes: number; make: (b: ArrayBuffer, o: number, n: number) => VoxelArray }> = {
  2: { name: 'uint8', bytes: 1, make: (b, o, n) => new Uint8Array(b, o, n) },
  4: { name: 'int16', bytes: 2, make: (b, o, n) => new Int16Array(b, o, n) },
  8: { name: 'int32', bytes: 4, make: (b, o, n) => new Int32Array(b, o, n) },
  16: { name: 'float32', bytes: 4, make: (b, o, n) => new Float32Array(b, o, n) },
  64: { name: 'float64', bytes: 8, make: (b, o, n) => new Float64Array(b, o, n) },
  256: { name: 'int8', bytes: 1, make: (b, o, n) => new Int8Array(b, o, n) },
  512: { name: 'uint16', bytes: 2, make: (b, o, n) => new Uint16Array(b, o, n) },
  768: { name: 'uint32', bytes: 4, make: (b, o, n) => new Uint32Array(b, o, n) },
};

export async function parseNifti(src: BinarySource, startedAt: number): Promise<VolumeData> {
  const raw = isGzip(src.bytes) ? await decompress(src.bytes, 'gzip') : src.bytes;
  if (raw.byteLength < 352) throw new ImagingError('NIfTI 文件过短，不足一个头部');

  const view = new DataView(raw.buffer as ArrayBuffer, raw.byteOffset, raw.byteLength);
  const sizeofHdr = view.getInt32(0, true);
  const version = sizeofHdr === 348 ? 1 : sizeofHdr === 540 ? 2 : 0;
  if (version === 0) {
    throw new ImagingError(
      `无法识别的 NIfTI 头（sizeof_hdr=${sizeofHdr}）`,
      '仅支持小端 NIfTI-1（348）与 NIfTI-2（540）',
    );
  }

  const header =
    version === 1 ? readHeaderV1(view, raw) : readHeaderV2(view, raw);

  const info = DATATYPE[header.datatype];
  if (!info) {
    throw new ImagingError(
      `不支持的 NIfTI 数据类型代码 ${header.datatype}`,
      '本项目支持 uint8 / int8 / int16 / uint16 / int32 / uint32 / float32 / float64',
    );
  }

  const [nx, ny, nz] = header.dims;
  if (nx < 2 || ny < 2 || nz < 2) {
    throw new ImagingError(
      `NIfTI 维度异常：${nx}×${ny}×${nz}`,
      header.dims[0] > 3 ? '四维数据请先取出一个时间点再导入' : '至少需要 2×2×2 体素',
    );
  }

  const voxelCount = nx * ny * nz;
  const needed = header.voxOffset + voxelCount * info.bytes;
  if (raw.byteLength < needed) {
    throw new ImagingError(
      `NIfTI 像素数据被截断：需要 ${needed} 字节，实际 ${raw.byteLength} 字节`,
    );
  }

  // 数据段起点若不是元素大小的整数倍，先复制到对齐缓冲区
  const aligned = raw.byteOffset + header.voxOffset;
  const offsetWithinBuffer = aligned % info.bytes;
  let buffer = raw.buffer as ArrayBuffer;
  let byteOffset = aligned;
  if (offsetWithinBuffer !== 0) {
    const copy = raw.slice(header.voxOffset, header.voxOffset + voxelCount * info.bytes);
    buffer = copy.buffer;
    byteOffset = 0;
  }

  let data = info.make(buffer, byteOffset, voxelCount);
  const warnings: string[] = [];
  const notes: string[] = [`${info.name} · ${header.bitpix} bit`];

  const { slope, inter } = header;
  if (slope !== 0 && (slope !== 1 || inter !== 0)) {
    // scl_slope/scl_inter 是实数标定，例如把存储的 uint16 映射回 CT 值
    const scaled = new Float32Array(voxelCount);
    for (let i = 0; i < voxelCount; i++) scaled[i] = data[i] * slope + inter;
    data = scaled;
    notes.push(`已应用 scl_slope=${slope} scl_inter=${inter}`);
  }

  const geometry = header.geometry;
  if (!geometry.hasAffine) {
    warnings.push('文件没有有效的 sform/qform，按 pixdim 与轴向对齐处理');
  }
  if (header.dims[0] > 3) {
    warnings.push(`检测到 ${header.dims[0]} 维数据，仅取第 4 维的第一个时间点`);
  }

  return buildVolume({
    geometry: {
      dims: [nx, ny, nz],
      spacing: geometry.spacing,
      origin: geometry.origin,
      axes: geometry.axes,
    },
    data,
    meta: {
      sourceName: src.name,
      format: `NIfTI-${version}`,
      modality: 'MR/CT',
      valueUnit: 'a.u.',
      parseMs: Number((performance.now() - startedAt).toFixed(1)),
      warnings,
      notes: [
        ...notes,
        geometry.source === 'sform' ? '方向来自 sform 仿射矩阵' : geometry.source === 'qform' ? '方向来自 qform 四元数' : '方向按 pixdim 推定',
        'NIfTI 不携带 HU 标定，窗宽窗位按值域自适应',
      ],
    },
  });
}

interface Header {
  dims: [number, number, number, number];
  datatype: number;
  bitpix: number;
  voxOffset: number;
  slope: number;
  inter: number;
  geometry: {
    spacing: [number, number, number];
    origin: Vec3;
    axes: [Vec3, Vec3, Vec3];
    source: 'sform' | 'qform' | 'pixdim';
    hasAffine: boolean;
  };
}

function readHeaderV1(view: DataView, raw: Uint8Array): Header {
  const magicIdx = 344;
  const magic = String.fromCharCode(raw[magicIdx], raw[magicIdx + 1], raw[magicIdx + 2]);
  if (magic !== 'n+1' && magic !== 'ni1') {
    throw new ImagingError('NIfTI-1 魔数校验失败', '文件可能不是 NIfTI，或已被其他工具改写');
  }

  // dim[8] 是 int16 数组，从偏移 40 开始：dim[0]=维数，dim[1..3]=长宽高，dim[4]=时间点
  const ndim = view.getInt16(40, true);
  const dimsFull: [number, number, number, number] = [
    view.getInt16(42, true) || 1,
    view.getInt16(44, true) || 1,
    view.getInt16(46, true) || 1,
    ndim > 3 ? view.getInt16(48, true) || 1 : 1,
  ];

  const datatype = view.getInt16(70, true);
  const bitpix = view.getInt16(72, true);
  const pixdim = [1, 2, 3].map((i) => view.getFloat32(76 + i * 4, true));
  const voxOffset = view.getFloat32(108, true) || 352;
  const slope = view.getFloat32(112, true);
  const inter = view.getFloat32(116, true);
  const qformCode = view.getInt16(252, true);
  const sformCode = view.getInt16(254, true);

  return {
    dims: dimsFull,
    datatype,
    bitpix,
    voxOffset,
    slope,
    inter,
    geometry: buildGeometry(view, 1, pixdim, qformCode, sformCode),
  };
}

function readHeaderV2(view: DataView, raw: Uint8Array): Header {
  const magic = String.fromCharCode(raw[4], raw[5], raw[6]);
  if (magic !== 'n+2') throw new ImagingError('NIfTI-2 魔数校验失败');

  const dim = (i: number): number => Number(view.getBigInt64(16 + i * 8, true));
  const dimsFull: [number, number, number, number] = [dim(1), dim(2), dim(3), dim(0) > 3 ? dim(4) : 1];

  const datatype = view.getInt16(12, true);
  const bitpix = view.getInt16(14, true);
  const pixdim = [1, 2, 3].map((i) => view.getFloat64(104 + i * 8, true));
  const voxOffset = Number(view.getBigInt64(168, true));
  const slope = view.getFloat64(176, true);
  const inter = view.getFloat64(184, true);
  const qformCode = view.getInt32(344, true);
  const sformCode = view.getInt32(348, true);

  return {
    dims: dimsFull,
    datatype,
    bitpix,
    voxOffset: voxOffset || 544,
    slope,
    inter,
    geometry: buildGeometry(view, 2, pixdim, qformCode, sformCode),
  };
}

/**
 * 由 sform / qform 求出索引到 LPS 的仿射。
 * 优先 sform（显式 4×4），其次 qform（四元数 + 缩放），最后退化为 pixdim。
 */
function buildGeometry(
  view: DataView,
  version: 1 | 2,
  pixdim: number[],
  qformCode: number,
  sformCode: number,
): Header['geometry'] {
  const spacingFromPixdim = pixdim.map((p) => (Number.isFinite(p) && p !== 0 ? Math.abs(p) : 1)) as [
    number,
    number,
    number,
  ];

  let origin: Vec3 = [0, 0, 0];
  let axes: [Vec3, Vec3, Vec3] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  let spacing = spacingFromPixdim;
  let source: 'sform' | 'qform' | 'pixdim' = 'pixdim';
  let hasAffine = false;

  const readSrow = (row: number): number[] => {
    const base = version === 1 ? 280 + row * 16 : 400 + row * 32;
    const get = (i: number) => (version === 1 ? view.getFloat32(base + i * 4, true) : view.getFloat64(base + i * 8, true));
    return [get(0), get(1), get(2), get(3)];
  };

  const readQuaternion = (): number[] => {
    const base = version === 1 ? 256 : 352;
    const get = (i: number) => (version === 1 ? view.getFloat32(base + i * 4, true) : view.getFloat64(base + i * 8, true));
    return [get(0), get(1), get(2)];
  };

  const readQOffset = (): number[] => {
    const base = version === 1 ? 268 : 376;
    const get = (i: number) => (version === 1 ? view.getFloat32(base + i * 4, true) : view.getFloat64(base + i * 8, true));
    return [get(0), get(1), get(2)];
  };

  if (sformCode > 0) {
    const r0 = readSrow(0);
    const r1 = readSrow(1);
    const r2 = readSrow(2);
    const cols: Vec3[] = [
      [r0[0], r1[0], r2[0]],
      [r0[1], r1[1], r2[1]],
      [r0[2], r1[2], r2[2]],
    ];
    const norms = cols.map((c) => Math.hypot(c[0], c[1], c[2]));
    if (norms.every((n) => n > 1e-6)) {
      spacing = norms as [number, number, number];
      axes = cols.map((c) => normalize(c)) as [Vec3, Vec3, Vec3];
      origin = [r0[3], r1[3], r2[3]];
      source = 'sform';
      hasAffine = true;
    }
  }

  if (!hasAffine && qformCode > 0) {
    const [b, c, d] = readQuaternion();
    const a = Math.sqrt(Math.max(0, 1 - (b * b + c * c + d * d)));
    const r: number[][] = [
      [a * a + b * b - c * c - d * d, 2 * (b * c - a * d), 2 * (b * d + a * c)],
      [2 * (b * c + a * d), a * a + c * c - b * b - d * d, 2 * (c * d - a * b)],
      [2 * (b * d - a * c), 2 * (c * d + a * b), a * a + d * d - b * b - c * c],
    ];
    axes = [
      normalize([r[0][0], r[1][0], r[2][0]]),
      normalize([r[0][1], r[1][1], r[2][1]]),
      normalize([r[0][2], r[1][2], r[2][2]]),
    ];
    const q = readQOffset();
    origin = [q[0], q[1], q[2]];
    source = 'qform';
    hasAffine = true;
  }

  // NIfTI 是 RAS，转成项目内部统一使用的 LPS；-0 归一成 0，避免方位判断出现负零
  const flip = (v: number): number => (v === 0 ? 0 : -v);
  return {
    spacing,
    origin: [flip(origin[0]), flip(origin[1]), origin[2]],
    axes: [
      [flip(axes[0][0]), flip(axes[0][1]), axes[0][2]],
      [flip(axes[1][0]), flip(axes[1][1]), axes[1][2]],
      [flip(axes[2][0]), flip(axes[2][1]), axes[2][2]],
    ],
    source,
    hasAffine,
  };
}
