/**
 * 影像工作区的应用服务：持有体数据、驱动 MPR 取片、执行三维重建。
 *
 * 为什么不把 `VolumeData` 放进 Pinia：250×250×113 的 int16 体素是 14 MB，
 * 放进响应式 store 会被 Vue 递归代理、被 devtools 序列化，交互立刻卡死。
 * 因此沿用引擎层的老规矩——重对象由服务持有，store 只存摘要与版本号。
 */
import type { Vec3 } from '@/core/types';
import type { VolumeData } from '@/core/imaging/types';
import { extractSlice, type MprAxis } from '@/core/imaging/mpr';
import { otsuThreshold, percentile } from '@/core/imaging/histogram';
import { reconstructSurfaceAsync } from '@/app/meshTasks';
import { lpsToVoxelContinuous, sampleTrilinear, volumeSizeMm, voxelToLps } from '@/core/imaging/volume';
import { fetchVolume, ImagingError, loadVolumeFromFiles } from '@/io/medical';
import { getEngine } from './engineBridge';
import { useImagingStore, type VolumeSummary } from '@/stores/useImagingStore';
import { useSceneStore } from '@/stores/useSceneStore';

export interface SampleVolumeSpec {
  id: string;
  url: string;
  remoteUrl?: string;
  fileName: string;
  label: string;
  modality: 'CTA' | 'CT' | 'MRI';
  anatomy: string;
  format: 'MHA' | 'NIfTI';
  note: string;
}

/**
 * 内置真实医学影像样本清单（来源与许可详见 public/data/SOURCES.md）。
 * 本地优先读取 `public/data/`，若本地未下载且提供 `remoteUrl` 则自动回退远程 CORS 源。
 */
export const SAMPLE_VOLUMES: SampleVolumeSpec[] = [
  {
    id: 'cta-brain',
    url: 'data/CTA-Brain-small.mha',
    fileName: 'CTA-Brain-small.mha',
    label: '头颈 CTA 血管造影',
    modality: 'CTA',
    anatomy: '头颈',
    format: 'MHA',
    note: 'Kitware 匿名头颈 CTA（250×250×113，0.83 mm 各向同性），适合骨/血管重建',
  },
  {
    id: 'mni152-mri',
    url: 'data/mni152.nii.gz',
    remoteUrl: 'https://niivue.github.io/niivue-demo-images/mni152.nii.gz',
    fileName: 'mni152.nii.gz',
    label: '标准人脑 T1 MRI（MNI152）',
    modality: 'MRI',
    anatomy: '脑部',
    format: 'NIfTI',
    note: '国际标准 MNI152 脑模板，适合三视图 MPR 解剖定位与皮层表面重建',
  },
  {
    id: 'ct-abdo',
    url: 'data/CT_Abdo.nii.gz',
    remoteUrl: 'https://niivue.github.io/niivue-demo-images/CT_Abdo.nii.gz',
    fileName: 'CT_Abdo.nii.gz',
    label: '腹部增强 CT（3D Slicer）',
    modality: 'CT',
    anatomy: '腹部',
    format: 'NIfTI',
    note: '3D Slicer 经典腹部 CT，清晰呈现脊柱、肋骨与腹腔实质器官',
  },
  {
    id: 'ct-avm',
    url: 'data/CT_AVM.nii.gz',
    remoteUrl: 'https://niivue.github.io/niivue-demo-images/CT_AVM.nii.gz',
    fileName: 'CT_AVM.nii.gz',
    label: '脑动静脉畸形 CTA（AVM）',
    modality: 'CTA',
    anatomy: '脑血管',
    format: 'NIfTI',
    note: '脑动静脉畸形血管造影，适合高密度血管与颅骨阈值分割对比',
  },
  {
    id: 'chris-t1',
    url: 'data/chris_t1.nii.gz',
    remoteUrl: 'https://niivue.github.io/niivue-demo-images/chris_t1.nii.gz',
    fileName: 'chris_t1.nii.gz',
    label: '临床头颅 T1 MRI',
    modality: 'MRI',
    anatomy: '头颅',
    format: 'NIfTI',
    note: '高软组织对比度 T1 加权磁共振，适合观察脑沟回与脑室结构',
  },
];

/** 默认示例：保持向后兼容 */
export const SAMPLE_VOLUME = SAMPLE_VOLUMES[0];

let volume: VolumeData | null = null;
let loadingTask: Promise<void> | null = null;
/** 上一次重建的结果：同参数重复重建时替换而不是叠加，避免模型树里堆一串同名模型 */
let lastRebuild: { id: string; signature: string } | null = null;

export function getVolume(): VolumeData | null {
  return volume;
}

function summarize(vol: VolumeData): VolumeSummary {
  return {
    name: vol.meta.sourceName,
    format: vol.meta.format,
    modality: vol.meta.modality,
    valueUnit: vol.meta.valueUnit,
    dims: [vol.dims[0], vol.dims[1], vol.dims[2]],
    spacing: [vol.spacing[0], vol.spacing[1], vol.spacing[2]],
    sizeMm: volumeSizeMm(vol) as [number, number, number],
    min: vol.min,
    max: vol.max,
    notes: vol.meta.notes,
    warnings: vol.meta.warnings,
    parseMs: vol.meta.parseMs,
  };
}

function pickInitialWindow(vol: VolumeData): { center: number; width: number } {
  const suggested = vol.meta.suggestedWindow;
  if (suggested && suggested.width > 0) return suggested;
  if (vol.meta.valueUnit === 'HU') return { center: 400, width: 1800 };
  const low = percentile(vol.data, 0.02, vol.min, vol.max);
  const high = percentile(vol.data, 0.995, vol.min, vol.max);
  const width = Math.max(1, high - low);
  return { center: Math.round((low + high) / 2), width: Math.round(width) };
}

function adopt(vol: VolumeData): void {
  const store = useImagingStore();
  volume = vol;

  store.setVolume(summarize(vol));
  store.setCrosshair([
    Math.floor(vol.dims[0] / 2),
    Math.floor(vol.dims[1] / 2),
    Math.floor(vol.dims[2] / 2),
  ]);

  // 窗：DICOM 自带 WindowCenter/Width 优先；CT 没有标签时用骨窗；
  // 未标定单位的数据用 2%～99.5% 分位带，既压掉空气又不让高密度过曝
  const win = pickInitialWindow(vol);
  store.setWindow(win.center, win.width);

  const auto = otsuThreshold(vol.data, vol.min, vol.max);
  const high = percentile(vol.data, 0.994, vol.min, vol.max);
  store.setAutoThresholds(auto, high);
  // CT 默认按骨/增强血管的阈值起步，这是手术规划里最常用的重建对象；
  // 其它模态没有 HU 标定，交给 Otsu 从数据里找组织边界
  store.setThreshold(vol.meta.valueUnit === 'HU' ? 250 : auto);

  store.setReconstruction(null);
  store.setProgress(null);
  store.setError(null);
  store.setMode('imaging');
}

async function runLoad(task: () => Promise<VolumeData>, stageLabel: string): Promise<void> {
  const store = useImagingStore();
  const scene = useSceneStore();
  if (loadingTask) return loadingTask;

  store.setLoading(true, stageLabel);
  store.setError(null);
  loadingTask = (async () => {
    try {
      const vol = await task();
      adopt(vol);
      scene.setMessage({
        type: 'success',
        text: `已载入体数据 ${vol.meta.sourceName}（${vol.dims.join('×')}）`,
      });
    } catch (error) {
      const hint = error instanceof ImagingError ? error.hint : undefined;
      const message = (error as Error).message;
      store.setError(message, hint ?? null);
      scene.setMessage({ type: 'error', text: message, detail: hint ? [hint] : undefined });
    } finally {
      store.setLoading(false);
      loadingTask = null;
    }
  })();
  return loadingTask;
}

export function openSampleVolume(id = SAMPLE_VOLUME.id): Promise<void> {
  const sample = SAMPLE_VOLUMES.find((item) => item.id === id) ?? SAMPLE_VOLUME;
  const base = import.meta.env.BASE_URL.endsWith('/')
    ? import.meta.env.BASE_URL
    : `${import.meta.env.BASE_URL}/`;
  const localUrl = `${base}${sample.url}`;

  return runLoad(async () => {
    try {
      return await fetchVolume(localUrl, sample.fileName);
    } catch (localErr) {
      if (sample.remoteUrl) {
        return fetchVolume(sample.remoteUrl, sample.fileName);
      }
      throw localErr;
    }
  }, `正在载入 ${sample.label}`);
}

export function openVolumeFiles(files: File[]): Promise<void> {
  return runLoad(() => loadVolumeFromFiles(files), '正在解析影像文件');
}

/** 取某个方位的切片（层号取自十字线） */
export function currentSlice(axis: MprAxis) {
  if (!volume) return null;
  const store = useImagingStore();
  return extractSlice(volume, axis, store.crosshair[axis]);
}

export function crosshairWorld(): Vec3 | null {
  if (!volume) return null;
  const { crosshair } = useImagingStore();
  return voxelToLps(volume, crosshair[0], crosshair[1], crosshair[2]);
}

/** 十字线处的体素值（HU 或仪器单位） */
export function valueAtCrosshair(): number | null {
  if (!volume) return null;
  const { crosshair } = useImagingStore();
  return sampleTrilinear(volume, crosshair[0], crosshair[1], crosshair[2]);
}

/** 任一视图点击/拖拽 → 世界坐标 → 统一回写三视图共用的十字线 */
export function moveCrosshairTo(world: Vec3): void {
  if (!volume) return;
  const store = useImagingStore();
  const v = lpsToVoxelContinuous(volume, world);
  store.setCrosshair([
    clamp(Math.round(v[0]), volume.dims[0]),
    clamp(Math.round(v[1]), volume.dims[1]),
    clamp(Math.round(v[2]), volume.dims[2]),
  ]);
}

/** 滚轮翻层：只动当前视图对应的轴 */
export function shiftSlice(axis: MprAxis, delta: number): void {
  if (!volume) return;
  const store = useImagingStore();
  const next: [number, number, number] = [...store.crosshair];
  next[axis] = clamp(next[axis] + delta, volume.dims[axis]);
  store.setCrosshair(next);
}

/** 执行三维重建，并把结果直接送进工作台（复用剖切、测距、网格处理） */
export async function rebuildSurface(): Promise<void> {
  const store = useImagingStore();
  const scene = useSceneStore();
  if (!volume || store.progress !== null) return;

  const isoValue = store.threshold;
  const step = store.step;
  const smoothIterations = store.smoothIterations;
  const signature = `${isoValue}|${step}|${smoothIterations}`;
  store.setProgress(0);
  try {
    const result = await reconstructSurfaceAsync(volume, {
      isoValue,
      step,
      smoothIterations,
      onProgress: (ratio) => store.setProgress(ratio),
    });

    // 同一体数据、同一组参数重复点"生成三维模型"只是在重复劳动，
    // 直接替换上一次的结果；参数不同则保留，方便两个阈值并排对比
    if (lastRebuild && lastRebuild.signature === signature && getEngine().models.summary(lastRebuild.id)) {
      getEngine().removeModel(lastRebuild.id);
    }

    const unit = volume.meta.valueUnit === 'HU' ? ' HU' : '';
    const summary = await getEngine().addMeshAsync(result.data, {
      name: `影像重建 · ${Math.round(isoValue)}${unit}`,
      kind: 'bone',
      format: 'Marching Cubes',
      source: 'imaging',
      parseMs: Number(result.ms.toFixed(1)),
    });
    lastRebuild = { id: summary.id, signature };

    store.setReconstruction({
      triangles: result.stats.triangleCount,
      vertices: result.stats.vertexCount,
      ms: Number(result.ms.toFixed(1)),
      extractMs: Number(result.extractMs.toFixed(1)),
      isoValue,
      step,
      smoothIterations,
      smoothed: result.smoothed,
      format: `${volume.meta.format} → MC`,
    });
    store.setMode('model');

    scene.setMessage({
      type: 'success',
      text: `重建完成：${result.stats.triangleCount.toLocaleString()} 三角面 · ${result.ms.toFixed(0)} ms`,
    });
    scene.setImportLog([
      `影像重建：${volume.meta.sourceName}`,
      `阈值 ${Math.round(isoValue)}${unit} · 采样步长 ${step} · 平滑 ${smoothIterations} 次 · 提取 ${result.extractMs.toFixed(0)} ms`,
      `结果 ${result.stats.triangleCount.toLocaleString()} 面 / ${result.stats.vertexCount.toLocaleString()} 顶点 · 包围盒 ${result.stats.size
        .map((v) => v.toFixed(1))
        .join(' × ')} mm`,
      `几何体 ID ${summary.id} · BVH ${summary.bvhMs.toFixed(0)} ms`,
    ]);
  } catch (error) {
    const message = (error as Error).message;
    // 解析/重建的 ImagingError 自带修复建议，别在应用层丢掉
    const hint = error instanceof ImagingError ? error.hint : undefined;
    store.setError(message, hint ?? null);
    scene.setMessage({ type: 'error', text: message, detail: hint ? [hint] : undefined });
  } finally {
    store.setProgress(null);
  }
}

/** 关闭影像（不清场景中的重建模型） */
export function closeVolume(): void {
  volume = null;
  lastRebuild = null;
  const store = useImagingStore();
  store.setVolume(null);
  store.setReconstruction(null);
  store.setProgress(null);
  store.setError(null);
  store.setMode('model');
}

function clamp(value: number, size: number): number {
  return Math.min(size - 1, Math.max(0, value));
}
