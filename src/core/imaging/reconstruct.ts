/**
 * 体数据 → 可交互网格。
 *
 * 这一层把影像算法与既有工作台接起来：输出标准的 `MeshData`（mm、Y-up、原点居中），
 * 之后剖切、测距、BVH 拾取、网格清理全部复用 P0 的模块，不需要为影像结果写第二套逻辑。
 */
import type { MeshData, MeshStats } from '../types';
import { computeMeshStats } from '../geometry/meshStats';
import type { VolumeData } from './types';
import { extractIsoSurfaceAsync, type IsoSurfaceResult } from './marchingCubes';
import { lpsToApp, volumeCenterLps } from './volume';
import { laplacianSmooth } from '../mesh/laplacian';

export interface ReconstructOptions {
  /** 等值面阈值（CT 为 HU） */
  isoValue: number;
  /** 采样步长 1/2/3，越小越精细 */
  step?: number;
  /** 重建后做几次 Laplacian 平滑，0 表示不平滑 */
  smoothIterations?: number;
  onProgress?: (ratio: number) => void;
}

export interface ReconstructResult {
  data: MeshData;
  stats: MeshStats;
  iso: IsoSurfaceResult;
  /** 端到端耗时，含提取、平滑与统计 */
  ms: number;
  /** 提取阶段的纯算法耗时 */
  extractMs: number;
  smoothed: boolean;
}

/**
 * 重建等值面。
 *
 * 坐标处理：MC 输出 LPS 毫米 → 转 Y-up → 减去体积中心，
 * 使模型落在世界原点附近，相机适配与剖切锚点都不必为"模型在几百毫米外"做特例。
 */
export async function reconstructSurface(
  vol: VolumeData,
  options: ReconstructOptions,
): Promise<ReconstructResult> {
  const started = performance.now();
  const center = lpsToApp(volumeCenterLps(vol));

  const iso = await extractIsoSurfaceAsync(
    vol,
    { isoValue: options.isoValue, step: options.step ?? 1 },
    (ratio) => options.onProgress?.(ratio),
  );
  const extractMs = performance.now() - started;

  if (iso.triangleCount === 0) {
    throw new Error(
      `当前阈值 ${options.isoValue} 未提取到等值面，请调整阈值或降低采样步长后重试`,
    );
  }

  const position = new Float32Array(iso.position.length);
  for (let i = 0; i < iso.position.length; i += 3) {
    const app = lpsToApp([iso.position[i], iso.position[i + 1], iso.position[i + 2]]);
    position[i] = app[0] - center[0];
    position[i + 1] = app[1] - center[1];
    position[i + 2] = app[2] - center[2];
  }

  let data: MeshData = { position, index: iso.index };
  const iterations = options.smoothIterations ?? 0;
  if (iterations > 0) {
    // 体数据重建的表面天然有"阶梯感"，轻度平滑能显著改善读图，但会轻微收缩体积
    data = laplacianSmooth(data, { iterations, lambda: 0.4 }).mesh;
  }

  const stats = computeMeshStats(data);
  return {
    data,
    stats,
    iso,
    ms: performance.now() - started,
    extractMs,
    smoothed: iterations > 0,
  };
}
