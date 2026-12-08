import { defineStore } from 'pinia';
import type { ModelSummary, RenderStats } from '@/engine/types';

export interface SceneMessage {
  type: 'info' | 'error' | 'success';
  text: string;
  detail?: string[];
}

const EMPTY_STATS: RenderStats = {
  fps: 0,
  fpsLow: 0,
  drawCalls: 0,
  triangles: 0,
  geometries: 0,
  textures: 0,
  heapMB: null,
  frameMs: 0,
  idle: false,
  renderedFrames: 0,
  skippedFrames: 0,
};

/**
 * 场景状态：模型清单、选中项、渲染指标、提示消息。
 *
 * 这里只存"纯数据快照"，所有 THREE 对象归引擎层所有，
 * 因此 Pinia devtools 可以安全地序列化整个状态。
 */
export const useSceneStore = defineStore('scene', {
  state: () => ({
    models: [] as ModelSummary[],
    selectedId: null as string | null,
    stats: EMPTY_STATS,
    busy: false,
    message: null as SceneMessage | null,
    /** 最近一次导入的解析日志 */
    importLog: [] as string[],
    helpersVisible: true,
    /** 是否手动关闭了空场景引导页 */
    homeDismissed: false,
  }),

  getters: {
    selected(state): ModelSummary | null {
      return state.models.find((m) => m.id === state.selectedId) ?? null;
    },
    totalTriangles(state): number {
      return state.models.reduce((sum, m) => sum + m.stats.triangleCount, 0);
    },
    hasModels(state): boolean {
      return state.models.length > 0;
    },
  },

  actions: {
    setModels(models: ModelSummary[]) {
      this.models = models;
    },
    setStats(stats: RenderStats) {
      this.stats = stats;
    },
    select(id: string | null) {
      this.selectedId = id;
    },
    setBusy(busy: boolean) {
      this.busy = busy;
    },
    setMessage(message: SceneMessage | null) {
      this.message = message;
    },
    setImportLog(log: string[]) {
      this.importLog = log;
    },
    toggleHelpers() {
      this.helpersVisible = !this.helpersVisible;
    },
    setHomeDismissed(dismissed: boolean) {
      this.homeDismissed = dismissed;
    },
  },
});
