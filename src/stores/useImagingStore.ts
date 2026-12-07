import { defineStore } from 'pinia';

/** 体数据摘要：只保留可序列化的标量与文本，体素数组留在 service 里 */
export interface VolumeSummary {
  name: string;
  format: string;
  modality: string;
  valueUnit: 'HU' | 'a.u.';
  dims: [number, number, number];
  spacing: [number, number, number];
  sizeMm: [number, number, number];
  min: number;
  max: number;
  notes: string[];
  warnings: string[];
  parseMs: number;
}

export interface ReconstructionSummary {
  triangles: number;
  vertices: number;
  ms: number;
  extractMs: number;
  isoValue: number;
  step: number;
  smoothIterations: number;
  smoothed: boolean;
  format: string;
}

export type WorkspaceMode = 'model' | 'imaging';

/**
 * 影像工作区状态。
 *
 * 与 sceneStore 同样的边界：这里只有 UI 需要的快照，
 * 4800 万字节的体素数组不进 Pinia（否则 devtools 序列化会卡死浏览器）。
 */
export const useImagingStore = defineStore('imaging', {
  state: () => ({
    mode: 'model' as WorkspaceMode,
    volume: null as VolumeSummary | null,
    /** 当前窗宽窗位 */
    window: { center: 400, width: 1800 },
    /** 重建阈值（与体数据同单位） */
    threshold: 300,
    /** 采样步长：1 精细 / 2 标准 / 3 快速 */
    step: 2 as 1 | 2 | 3,
    /** 重建后 Laplacian 平滑次数，0 表示保留 MC 原始台阶 */
    smoothIterations: 0 as 0 | 1 | 2 | 3,
    /** 十字线位置，体素下标 */
    crosshair: [0, 0, 0] as [number, number, number],
    /** 自动阈值（Otsu）与高密度分位，供 UI 一键切换 */
    autoThreshold: 0,
    highDensityThreshold: 0,
    loading: false,
    loadStage: '',
    progress: null as number | null,
    reconstruction: null as ReconstructionSummary | null,
    error: null as string | null,
    errorHint: null as string | null,
  }),

  getters: {
    hasVolume: (state) => state.volume !== null,
    isCT: (state) => state.volume?.valueUnit === 'HU',
    windowLabel(state): string {
      const unit = state.volume?.valueUnit === 'HU' ? 'HU' : '';
      return `C ${Math.round(state.window.center)} / W ${Math.round(state.window.width)}${unit}`;
    },
  },

  actions: {
    setMode(mode: WorkspaceMode) {
      this.mode = mode;
    },
    setVolume(volume: VolumeSummary | null) {
      this.volume = volume;
    },
    setWindow(center: number, width: number) {
      this.window = { center, width: Math.max(1, width) };
    },
    setThreshold(value: number) {
      this.threshold = value;
    },
    setStep(step: 1 | 2 | 3) {
      this.step = step;
    },
    setSmoothIterations(iterations: 0 | 1 | 2 | 3) {
      this.smoothIterations = iterations;
    },
    setCrosshair(index: [number, number, number]) {
      this.crosshair = index;
    },
    setAutoThresholds(auto: number, high: number) {
      this.autoThreshold = auto;
      this.highDensityThreshold = high;
    },
    setLoading(loading: boolean, stage = '') {
      this.loading = loading;
      this.loadStage = stage;
    },
    setProgress(progress: number | null) {
      this.progress = progress;
    },
    setReconstruction(reconstruction: ReconstructionSummary | null) {
      this.reconstruction = reconstruction;
    },
    setError(message: string | null, hint: string | null = null) {
      this.error = message;
      this.errorHint = hint;
    },
  },
});
