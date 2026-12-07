/**
 * 医学影像解析的公共部分。
 *
 * 三个解析器（DICOM / NIfTI / MetaImage）都只做一件事：
 * 把各自格式的元数据翻译成 `VolumeGeometry`，然后交给 `buildVolume` 统一校验、
 * 计算值域并生成 `VolumeData`。这样"单位、方向、值域"这类共性逻辑只存在一份。
 */
import type { Vec3 } from '@/core/types';
import type { VoxelArray, VolumeData, VolumeGeometry, VolumeMeta } from '@/core/imaging/types';
import { assertOrthonormal, computeValueRange, describeVolume, volumeSizeMm } from '@/core/imaging/volume';

export class ImagingError extends Error {
  readonly hint?: string;

  constructor(message: string, hint?: string) {
    super(message);
    this.name = 'ImagingError';
    this.hint = hint;
  }
}

export interface BinarySource {
  name: string;
  bytes: Uint8Array;
}

export interface BuildVolumeParams {
  geometry: VolumeGeometry;
  data: VoxelArray;
  meta: Omit<VolumeMeta, 'notes'> & { notes?: string[] };
}

/** 校验维度与数据长度一致，统一计算值域，并补齐描述性信息 */
export function buildVolume(params: BuildVolumeParams): VolumeData {
  const { geometry, data, meta } = params;
  const [nx, ny, nz] = geometry.dims;
  const expected = nx * ny * nz;

  if (!nx || !ny || !nz || nx < 2 || ny < 2 || nz < 2) {
    throw new ImagingError(`体数据维度异常：${nx}×${ny}×${nz}`, '至少要 2×2×2 才能重建三维表面');
  }
  if (data.length !== expected) {
    throw new ImagingError(
      `像素数量与维度不匹配：期望 ${expected}，实际 ${data.length}`,
      '文件可能被截断，或压缩数据只解开了一部分',
    );
  }

  assertOrthonormal(geometry, meta.sourceName);

  const { min, max } = computeValueRange(data);
  const size = volumeSizeMm(geometry);
  const notes = [...(meta.notes ?? []), ...describeVolume(geometry)];
  notes.push(
    `物理尺寸 ${size[0].toFixed(1)} × ${size[1].toFixed(1)} × ${size[2].toFixed(1)} mm`,
  );

  return {
    ...geometry,
    data,
    min,
    max,
    meta: { ...meta, notes },
  };
}

/** 三轴单位向量：由 3×3 方向矩阵的三个列向量得到 */
export function columns(matrix: number[][]): [Vec3, Vec3, Vec3] {
  return [
    [matrix[0][0], matrix[1][0], matrix[2][0]],
    [matrix[0][1], matrix[1][1], matrix[2][1]],
    [matrix[0][2], matrix[1][2], matrix[2][2]],
  ];
}

export function normalize(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}
