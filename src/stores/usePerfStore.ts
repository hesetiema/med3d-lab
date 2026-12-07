import { defineStore } from 'pinia';

/**
 * 渲染优化设置（按需渲染 / LOD）。
 *
 * 与其它 store 同样的分层：这里只存"用户意图"，引擎侧的调度器与档位由
 * engineBridge 监听后下发。档位状态本身挂在模型摘要里（ModelSummary.lod），
 * 因为它是"某个模型的属性"而不是全局开关。
 */
export const usePerfStore = defineStore('perf', {
  state: () => ({
    /** 按需渲染：无变化时不提交 draw call */
    renderOnDemand: true,
    /** LOD 总开关（仅对已生成档位的模型生效） */
    lodEnabled: false,
    /** 正在生成档位 */
    lodBuilding: false,
    /** 生成进度 0～1 */
    lodProgress: 0,
    /** 生成失败原因；null 表示无 */
    lodError: null as string | null,
    /** 最近一次生成的结果文本，用于面板展示实测耗时 */
    lodLog: [] as string[],
  }),

  actions: {
    setLodBuilding(building: boolean, progress = 0) {
      this.lodBuilding = building;
      this.lodProgress = progress;
      if (building) this.lodError = null;
    },
    setLodProgress(progress: number) {
      this.lodProgress = Math.min(1, Math.max(0, progress));
    },
    setLodError(message: string | null) {
      this.lodError = message;
    },
    setLodLog(log: string[]) {
      this.lodLog = log;
    },
  },
});
