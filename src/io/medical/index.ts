/**
 * 影像导入入口：识别格式 → 调用对应解析器 → 统一返回 `VolumeData`。
 *
 * 识别顺序刻意先看魔数再看扩展名：真实场景里 .dcm 后缀经常被改掉，
 * 而 DICM 前缀（偏移 128）是 DICOM 的强特征，比扩展名可靠。
 */
import type { VolumeData } from '@/core/imaging/types';
import { ImagingError, type BinarySource } from './common';
import { parseDicomSeries } from './dicom';
import { parseMetaImage } from './metaImage';
import { parseNifti } from './nifti';

export { ImagingError } from './common';

const DICOM_EXT = /\.(dcm|dicom|ima|img)$/i;
const NIFTI_EXT = /\.(nii|nii\.gz|hdr|hdr\.gz)$/i;
const MHA_EXT = /\.(mha|mhd)$/i;

type Format = 'dicom' | 'nifti' | 'metaimage' | 'unknown';

export function detectFormat(name: string, bytes: Uint8Array): Format {
  if (
    bytes.length > 132 &&
    bytes[128] === 0x44 &&
    bytes[129] === 0x49 &&
    bytes[130] === 0x43 &&
    bytes[131] === 0x4d
  ) {
    return 'dicom';
  }
  if (DICOM_EXT.test(name)) return 'dicom';
  if (MHA_EXT.test(name)) return 'metaimage';
  if (NIFTI_EXT.test(name)) return 'nifti';
  // 无扩展名时按内容猜：NIfTI 的魔数在 344，MetaImage 头部是纯文本
  if (bytes.length > 348) {
    const magic = String.fromCharCode(bytes[344], bytes[345], bytes[346]);
    if (magic === 'n+1' || magic === 'ni1') return 'nifti';
  }
  if (bytes.length > 348) {
    const magic = String.fromCharCode(bytes[4], bytes[5], bytes[6]);
    if (magic === 'n+2') return 'nifti';
  }
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(64, bytes.length)));
  if (/^(NDims|ObjectType|ElementType)\s*=/m.test(head)) return 'metaimage';
  return 'unknown';
}

/** 单个体数据文件（不含 DICOM 序列） */
export async function parseVolumeFile(source: BinarySource, startedAt: number): Promise<VolumeData> {
  const format = detectFormat(source.name, source.bytes);
  switch (format) {
    case 'nifti':
      return parseNifti(source, startedAt);
    case 'metaimage':
      return parseMetaImage(source, startedAt);
    case 'dicom':
      return parseDicomSeries([source], startedAt);
    default:
      throw new ImagingError(
        `无法识别 ${source.name} 的影像格式`,
        '支持 DICOM 序列、NIfTI（.nii/.nii.gz）、MetaImage（.mha/.mhd）',
      );
  }
}

/**
 * 从用户选择的文件构建体数据。
 * 只要命中多个 DICOM，就按"一个序列"处理——这是影像科最常用的导入方式（整目录多选）。
 */
export async function loadVolumeFromFiles(files: File[]): Promise<VolumeData> {
  if (files.length === 0) throw new ImagingError('没有选择任何文件');
  const startedAt = performance.now();

  const sources: BinarySource[] = [];
  for (const file of files) {
    const buffer = await file.arrayBuffer();
    sources.push({ name: file.name, bytes: new Uint8Array(buffer) });
  }

  const dicomSources = sources.filter((s) => detectFormat(s.name, s.bytes) === 'dicom');
  if (dicomSources.length > 0) {
    if (dicomSources.length === 1 && sources.length > 1) {
      // 单张 DICOM 混在其他文件里：仍然按 DICOM 处理，反正会给出"只有一张切片"的提示
      return parseDicomSeries(dicomSources, startedAt);
    }
    return parseDicomSeries(dicomSources, startedAt);
  }

  if (sources.length > 1) {
    throw new ImagingError(
      '一次只能导入一个体数据文件',
      'DICOM 序列可以多选，NIfTI / MetaImage 请逐个导入',
    );
  }
  return parseVolumeFile(sources[0], startedAt);
}

/** 内置样本：从 public/data 拉取，避免把 2 MB 二进制打进 bundle */
export async function fetchVolume(url: string, displayName: string): Promise<VolumeData> {
  const startedAt = performance.now();
  const response = await fetch(url);
  if (!response.ok) {
    throw new ImagingError(
      `样本数据加载失败（HTTP ${response.status}）`,
      `请确认 ${url} 存在；离线环境下请改用"导入"按钮选择本地 DICOM 序列`,
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const volume = await parseVolumeFile({ name: displayName, bytes }, startedAt);
  return volume;
}
