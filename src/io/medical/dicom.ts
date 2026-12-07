/**
 * DICOM 序列解析（本地、无依赖）。
 *
 * 为什么不用 dicom-parser / Cornerstone：
 * 本项目只需要"未压缩 CT 序列 → 规则体数据"这一条最常用路径，
 * 自己实现可以把错误信息写成"缺哪个标签、为什么不能重建"，
 * 也避免为了几个标签引入整套影像栈（Cornerstone 还带渲染与工具框架）。
 *
 * 支持范围（覆盖绝大多数导出为未压缩的 CT/MR）：
 * - 传输语法：Implicit VR LE、Explicit VR LE、Deflated Explicit VR LE
 * - 8/16 bit、有/无符号像素，单帧序列与多帧文件
 * - Rescale Slope/Intercept、PixelSpacing、ImagePositionPatient、ImageOrientationPatient
 *
 * 不支持（明确报错，不静默出错）：
 * - JPEG / JPEG-LS / JPEG2000 等有损或无损压缩传输语法
 * - 大端（Explicit VR BE）
 */
import type { Vec3 } from '@/core/types';
import type { VolumeData } from '@/core/imaging/types';
import { ImagingError, buildVolume, normalize, type BinarySource } from './common';
import { decompress } from './decompress';

const TS_IMPLICIT_LE = '1.2.840.10008.1.2';
const TS_EXPLICIT_LE = '1.2.840.10008.1.2.1';
const TS_DEFLATED = '1.2.840.10008.1.2.1.99';
const TS_EXPLICIT_BE = '1.2.840.10008.1.2.2';

interface DicomSlice {
  name: string;
  rows: number;
  cols: number;
  frames: number;
  /** 行间距（y，相邻行中心距离）、列间距（x） */
  pixelSpacing: [number, number];
  position: Vec3;
  rowDir: Vec3;
  colDir: Vec3;
  slope: number;
  intercept: number;
  window?: { center: number; width: number };
  thickness?: number;
  spacingBetweenSlices?: number;
  instance?: number;
  modality?: string;
  seriesDescription?: string;
  transferSyntax: string;
  pixels: Int16Array | Uint16Array | Uint8Array;
  /** 像素值位深，用于提示 */
  bitsAllocated: number;
  pixelRepresentation: number;
  warnings: string[];
}

export async function parseDicomSeries(
  sources: BinarySource[],
  startedAt: number,
): Promise<VolumeData> {
  if (sources.length === 0) throw new ImagingError('没有可解析的 DICOM 文件');

  const slices: DicomSlice[] = [];
  const failures: string[] = [];
  const errors: Error[] = [];
  for (const source of sources) {
    try {
      slices.push(await parseDicomFile(source));
    } catch (error) {
      failures.push(`${source.name}：${(error as Error).message}`);
      errors.push(error as Error);
    }
  }
  if (slices.length === 0) {
    // 只有一张图时直接把真实原因抛出去，否则用户看到的永远是"全都解析失败"
    if (sources.length === 1 && errors.length === 1) throw errors[0];
    throw new ImagingError(
      '所有文件都无法解析为 DICOM',
      failures.slice(0, 3).join('；') || '请确认选择的是 .dcm 或 DICOMDIR 中的原始文件',
    );
  }
  // 允许少量文件失败（例如目录里混入了其他文件），但必须在提示里说清楚
  const warnings = failures.length
    ? [`${failures.length} 个文件解析失败：${failures.slice(0, 3).join('；')}`]
    : [];
  for (const slice of slices) warnings.push(...slice.warnings);
  return assembleVolume(slices, warnings, startedAt);
}

function assembleVolume(slices: DicomSlice[], warnings: string[], startedAt: number): VolumeData {
  const first = slices[0];
  const { rows, cols } = first;

  for (const slice of slices) {
    if (slice.rows !== rows || slice.cols !== cols) {
      throw new ImagingError(
        `序列内切片尺寸不一致：${slice.name} 为 ${slice.cols}×${slice.rows}，首张为 ${cols}×${rows}`,
        '请只选择同一序列（SeriesInstanceUID 相同）的文件',
      );
    }
    const dotRow = dot(slice.rowDir, first.rowDir);
    const dotCol = dot(slice.colDir, first.colDir);
    if (dotRow < 0.999 || dotCol < 0.999) {
      throw new ImagingError(
        `序列内切片方向不一致：${slice.name} 与首张的方向余弦为 ${dotRow.toFixed(3)} / ${dotCol.toFixed(3)}`,
        '混合了不同体位或不同序列的切片',
      );
    }
  }

  const normal = normalize(cross(first.rowDir, first.colDir));
  const rowSpacing = first.pixelSpacing[0];
  const colSpacing = first.pixelSpacing[1];

  // 多帧文件：帧内按 SliceThickness / SpacingBetweenSlices 推定层间距
  const multiframe = first.frames > 1;
  let ordered: Array<{ slice: DicomSlice; frame: number; pos: number }> = [];

  if (multiframe) {
    const step = first.spacingBetweenSlices ?? first.thickness ?? 1;
    if (!first.spacingBetweenSlices && !first.thickness) {
      warnings.push('多帧文件缺少 SliceThickness，层间距按 1 mm 估计');
    }
    const base = dot(first.position, normal);
    for (let f = 0; f < first.frames; f++) {
      ordered.push({ slice: first, frame: f, pos: base + f * step });
    }
  } else {
    if (slices.length === 1) {
      warnings.push('只导入了一张切片，三维重建结果没有意义，仅可用于 MPR 查看');
    }
    ordered = slices.map((slice) => ({ slice, frame: 0, pos: dot(slice.position, normal) }));
    ordered.sort((a, b) => a.pos - b.pos);
  }

  const positions = ordered.map((o) => o.pos);
  const diffs: number[] = [];
  for (let i = 1; i < positions.length; i++) diffs.push(positions[i] - positions[i - 1]);

  let sliceSpacing = first.thickness ?? 1;
  if (diffs.length > 0) {
    const sorted = [...diffs].sort((a, b) => a - b);
    sliceSpacing = sorted[Math.floor(sorted.length / 2)];
    const maxDeviation = Math.max(...diffs.map((d) => Math.abs(d - sliceSpacing)));
    if (sliceSpacing <= 1e-6) {
      throw new ImagingError('切片位置重复，无法构成体数据', '请检查是否重复选择了同一张切片');
    }
    if (maxDeviation > 0.05 * sliceSpacing) {
      // 层间距不均匀会让层方向的几何比例失真，必须告知而不是悄悄按平均处理
      warnings.push(
        `层间距不一致：中位数 ${sliceSpacing.toFixed(3)} mm，最大偏差 ${maxDeviation.toFixed(
          3,
        )} mm，MPR 与重建结果在层方向存在比例误差`,
      );
    }
  } else if (first.thickness) {
    sliceSpacing = first.thickness;
  } else {
    warnings.push('单张切片缺少 SliceThickness，层间距按 1 mm 处理');
  }

  const depth = ordered.length;
  const voxelCount = cols * rows * depth;
  const useFloat = ordered.some((o) => o.slice.slope !== 1 || o.slice.intercept !== 0);
  const data = useFloat ? new Float32Array(voxelCount) : new Int16Array(voxelCount);
  const frameSize = rows * cols;

  for (let k = 0; k < depth; k++) {
    const { slice, frame } = ordered[k];
    const base = k * frameSize;
    const offset = frame * frameSize;
    const src = slice.pixels;
    if (useFloat) {
      const slope = slice.slope;
      const intercept = slice.intercept;
      for (let i = 0; i < frameSize; i++) data[base + i] = src[offset + i] * slope + intercept;
    } else {
      for (let i = 0; i < frameSize; i++) data[base + i] = src[offset + i];
    }
  }

  const isCT = (first.modality ?? '').toUpperCase() === 'CT';
  const notes = [
    `${cols}×${rows}×${depth} 体素 · ${ordered.length} 层`,
    `层间距 ${sliceSpacing.toFixed(2)} mm · 像素间距 ${colSpacing.toFixed(3)}×${rowSpacing.toFixed(3)} mm`,
    first.modality ? `模态 ${first.modality}` : '未标注模态',
    `传输语法 ${describeTransferSyntax(first.transferSyntax)}`,
  ];
  if (first.seriesDescription) notes.push(`序列描述 ${first.seriesDescription}`);
  if (isCT) notes.push('像素值已按 Rescale 换算为 HU');

  return buildVolume({
    geometry: {
      dims: [cols, rows, depth],
      spacing: [colSpacing, rowSpacing, sliceSpacing],
      origin: ordered[0].slice.position,
      axes: [first.rowDir, first.colDir, normal],
    },
    data,
    meta: {
      sourceName: `${slices.length} 个 DICOM 文件`,
      format: 'DICOM',
      modality: first.modality ?? 'DICOM',
      valueUnit: isCT ? 'HU' : 'a.u.',
      parseMs: Number((performance.now() - startedAt).toFixed(1)),
      warnings,
      notes,
      suggestedWindow: first.window,
    },
  });
}

/** 解析单个 DICOM 文件（含多帧） */
async function parseDicomFile(source: BinarySource): Promise<DicomSlice> {
  let bytes = source.bytes;
  let offset = 0;

  const hasPreamble =
    bytes.length > 132 &&
    bytes[128] === 0x44 && // D
    bytes[129] === 0x49 && // I
    bytes[130] === 0x43 && // C
    bytes[131] === 0x4d; // M
  if (hasPreamble) offset = 132;

  const view = new DataView(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
  let transferSyntax = TS_IMPLICIT_LE;

  // 文件元信息组（0002）固定用 Explicit VR LE
  if (hasPreamble) {
    while (offset + 8 <= bytes.length) {
      const group = view.getUint16(offset, true);
      if (group !== 0x0002) break;
      const element = parseElementHeader(view, offset, false);
      if (element.tag === 0x00020010) {
        transferSyntax = readString(bytes, element.valueOffset, element.length);
      }
      offset = element.next;
    }
  }

  if (transferSyntax === TS_EXPLICIT_BE) {
    throw new ImagingError('不支持大端（Explicit VR Big Endian）DICOM', '请先用工具转换为小端再导入');
  }
  if (transferSyntax === TS_DEFLATED) {
    bytes = await decompress(bytes.subarray(offset), 'deflate');
    offset = 0;
  } else if (transferSyntax !== TS_IMPLICIT_LE && transferSyntax !== TS_EXPLICIT_LE) {
    throw new ImagingError(
      `不支持的传输语法：${transferSyntax}`,
      '当前只解析未压缩序列；JPEG / JPEG-LS / JPEG2000 需要先转码为未压缩',
    );
  }

  const implicit = transferSyntax === TS_IMPLICIT_LE;
  const body = new DataView(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);

  let rows = 0;
  let cols = 0;
  let frames = 1;
  let bitsAllocated = 16;
  let pixelRepresentation = 0;
  let slope = 1;
  let intercept = 0;
  let pixelSpacing: [number, number] = [1, 1];
  let position: Vec3 = [0, 0, 0];
  let rowDir: Vec3 = [1, 0, 0];
  let colDir: Vec3 = [0, 1, 0];
  let thickness: number | undefined;
  let spacingBetweenSlices: number | undefined;
  let instance: number | undefined;
  let modality: string | undefined;
  let seriesDescription: string | undefined;
  let window: { center: number; width: number } | undefined;
  let pixelOffset = -1;
  let pixelLength = 0;
  let sawOrientation = false;
  let sawPosition = false;

  while (offset + 8 <= bytes.length) {
    const element = parseElementHeader(body, offset, implicit);
    const { tag } = element;

    if (tag === 0x7fe00010) {
      pixelOffset = element.valueOffset;
      pixelLength = element.length;
      break;
    }

    if (element.length === 0xffffffff) {
      // 未定义长度：序列/封装数据，跳过整段
      offset = skipUndefinedLength(body, element.valueOffset);
      continue;
    }

    switch (tag) {
      case 0x00080060:
        modality = readString(bytes, element.valueOffset, element.length);
        break;
      case 0x0008103e:
        seriesDescription = readString(bytes, element.valueOffset, element.length);
        break;
      case 0x00200013:
        instance = Number(readString(bytes, element.valueOffset, element.length));
        break;
      case 0x00280010:
        rows = readUShort(body, element);
        break;
      case 0x00280011:
        cols = readUShort(body, element);
        break;
      case 0x00280008:
        frames = Number(readString(bytes, element.valueOffset, element.length)) || 1;
        break;
      case 0x00280030: {
        const values = readNumbers(body, element);
        if (values.length >= 2 && values[0] > 0 && values[1] > 0) pixelSpacing = [values[0], values[1]];
        break;
      }
      case 0x00280100:
        bitsAllocated = readUShort(body, element);
        break;
      case 0x00280103:
        pixelRepresentation = readUShort(body, element);
        break;
      case 0x00281053:
        slope = Number(readString(bytes, element.valueOffset, element.length)) || 1;
        break;
      case 0x00281052:
        intercept = Number(readString(bytes, element.valueOffset, element.length)) || 0;
        break;
      case 0x00281050: {
        const values = readNumbers(body, element);
        if (values.length) window = { center: values[0], width: window?.width ?? 400 };
        break;
      }
      case 0x00281051: {
        const values = readNumbers(body, element);
        if (values.length) window = { center: window?.center ?? 40, width: values[0] };
        break;
      }
      case 0x00180050:
        thickness = Number(readString(bytes, element.valueOffset, element.length)) || undefined;
        break;
      case 0x00180088:
        spacingBetweenSlices = Number(readString(bytes, element.valueOffset, element.length)) || undefined;
        break;
      case 0x00200037: {
        const v = readNumbers(body, element);
        if (v.length >= 6) {
          rowDir = normalize([v[0], v[1], v[2]]);
          colDir = normalize([v[3], v[4], v[5]]);
          sawOrientation = true;
        }
        break;
      }
      case 0x00200032: {
        const v = readNumbers(body, element);
        if (v.length >= 3) {
          position = [v[0], v[1], v[2]];
          sawPosition = true;
        }
        break;
      }
      default:
        break;
    }
    offset = element.next;
  }

  if (pixelOffset < 0) throw new ImagingError(`${source.name} 中没有 PixelData`);
  if (!rows || !cols) throw new ImagingError(`${source.name} 缺少 Rows/Columns 标签`);

  const expected = rows * cols * frames * (bitsAllocated / 8);
  if (pixelLength !== 0xffffffff && pixelLength < expected) {
    throw new ImagingError(
      `${source.name} 像素数据不足：期望 ${expected} 字节，实际 ${pixelLength} 字节`,
    );
  }
  if (pixelOffset + expected > bytes.length) {
    throw new ImagingError(`${source.name} 像素数据被截断`);
  }

  const unsigned = pixelRepresentation === 0;
  const pixels =
    bitsAllocated === 8
      ? new Uint8Array(bytes.buffer, bytes.byteOffset + pixelOffset, rows * cols * frames)
      : unsigned
        ? new Uint16Array(bytes.buffer, bytes.byteOffset + pixelOffset, rows * cols * frames)
        : new Int16Array(bytes.buffer, bytes.byteOffset + pixelOffset, rows * cols * frames);

  const warnings: string[] = [];
  if (!sawOrientation) warnings.push('缺少 ImageOrientationPatient，按轴位处理');
  if (!sawPosition) warnings.push('缺少 ImagePositionPatient，无法保证层序，按文件名顺序');

  return {
    name: source.name,
    rows,
    cols,
    frames,
    pixelSpacing,
    position,
    rowDir,
    colDir,
    slope,
    intercept,
    window,
    thickness,
    spacingBetweenSlices,
    instance,
    modality,
    seriesDescription,
    transferSyntax,
    pixels,
    bitsAllocated,
    pixelRepresentation,
    warnings,
  };
}

interface ElementHeader {
  tag: number;
  vr?: string;
  length: number;
  valueOffset: number;
  next: number;
}

const LONG_VR = new Set(['OB', 'OW', 'OF', 'SQ', 'UT', 'UN', 'OD', 'OL', 'OV', 'UC', 'UR']);

function parseElementHeader(view: DataView, offset: number, implicit: boolean): ElementHeader {
  const group = view.getUint16(offset, true);
  const element = view.getUint16(offset + 2, true);
  const tag = (group << 16) | element;

  if (implicit) {
    const length = view.getUint32(offset + 4, true);
    return { tag, length, valueOffset: offset + 8, next: offset + 8 + (length === 0xffffffff ? 0 : length) };
  }

  const vr = String.fromCharCode(view.getUint8(offset + 4), view.getUint8(offset + 5));
  if (LONG_VR.has(vr)) {
    const length = view.getUint32(offset + 8, true);
    return {
      tag,
      vr,
      length,
      valueOffset: offset + 12,
      next: offset + 12 + (length === 0xffffffff ? 0 : length),
    };
  }
  const length = view.getUint16(offset + 6, true);
  return { tag, vr, length, valueOffset: offset + 8, next: offset + 8 + length };
}

/** 跳过未定义长度的序列（按 Item 逐层推进，直到 Sequence Delimitation） */
function skipUndefinedLength(view: DataView, offset: number): number {
  let cursor = offset;
  while (cursor + 8 <= view.byteLength) {
    const group = view.getUint16(cursor, true);
    const element = view.getUint16(cursor + 2, true);
    const length = view.getUint32(cursor + 4, true);
    if (group === 0xfffe && element === 0xe0dd) return cursor + 8; // 序列结束
    if (group === 0xfffe && element === 0xe000) {
      cursor = length === 0xffffffff ? skipUndefinedLength(view, cursor + 8) : cursor + 8 + length;
      continue;
    }
    if (length === 0xffffffff) {
      cursor = skipUndefinedLength(view, cursor + 12);
      continue;
    }
    cursor += 12 + length;
  }
  return cursor;
}

function readString(bytes: Uint8Array, offset: number, length: number): string {
  const slice = bytes.subarray(offset, offset + length);
  let text = '';
  for (let i = 0; i < slice.length; i++) text += String.fromCharCode(slice[i]);
  return text.replace(/[\u0000\s]+$/, '').trim();
}

function readUShort(view: DataView, element: ElementHeader): number {
  return view.getUint16(element.valueOffset, true);
}

/** DS/IS 多值：以反斜杠分隔，统一解析为数组 */
function readNumbers(view: DataView, element: ElementHeader): number[] {
  const bytes = new Uint8Array(view.buffer, view.byteOffset + element.valueOffset, element.length);
  let text = '';
  for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
  return text
    .split(/[\\]/)
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isFinite(n));
}

function describeTransferSyntax(ts: string): string {
  if (ts === TS_IMPLICIT_LE) return 'Implicit VR LE';
  if (ts === TS_EXPLICIT_LE) return 'Explicit VR LE';
  if (ts === TS_DEFLATED) return 'Deflated Explicit VR LE';
  return ts;
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
