import { defineStore } from 'pinia';
import type { SectionSummary } from '@/engine/types';

/**
 * 剖切参数与截面统计。
 *
 * 参数是"用户意图"，实际平面对象在 ClippingController 中；
 * engineBridge 监听这里的变化并下发命令。
 */
export const useClippingStore = defineStore('clipping', {
  state: () => ({
    enabled: false,
    /** 法线俯仰角，度 */
    pitch: 0,
    /** 法线偏航角，度 */
    yaw: 0,
    /** 沿法线的偏移，mm */
    offset: 0,
    section: null as SectionSummary | null,
    showOutline: true,
  }),

  actions: {
    setEnabled(enabled: boolean) {
      this.enabled = enabled;
    },
    toggle() {
      this.enabled = !this.enabled;
    },
    setNormal(pitch: number, yaw: number) {
      this.pitch = pitch;
      this.yaw = yaw;
    },
    setOffset(offset: number) {
      this.offset = offset;
    },
    reset() {
      this.pitch = 0;
      this.yaw = 0;
      this.offset = 0;
    },
    setSection(section: SectionSummary | null) {
      this.section = section;
    },
    toggleOutline() {
      this.showOutline = !this.showOutline;
    },
  },
});
