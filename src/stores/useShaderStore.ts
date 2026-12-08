import { defineStore } from 'pinia';
import type { ShaderSettings } from '@/engine/types';

export type CapMode = 'geometry' | 'stencil';

/**
 * 着色器与渲染效果设置（P0-2）。
 *
 * 与 clippingStore 同样的分层：这里只存"用户意图"，
 * 引擎侧的 uniform / render target 由 engineBridge 监听后下发。
 */
export const useShaderStore = defineStore('shader', {
  state: () => ({
    pseudoColor: false,
    ramp: 'viridis' as ShaderSettings['ramp'],
    rangeMode: 'auto' as ShaderSettings['rangeMode'],
    rangeMin: 0,
    rangeMax: 1,
    pseudoMix: 1,

    fresnel: false,
    fresnelStrength: 0.9,
    fresnelPower: 2.5,
    fresnelColor: '#37e0c8',

    screenEdge: false,
    edgeThreshold: 0.35,
    edgeStrength: 0.9,
    edgeColor: '#37e0c8',

    twoPassTransparency: true,
    /** 多透明体顺序无关透明（Weighted Blended OIT） */
    oitEnabled: false,

    /** 截面填充方案：几何（轮廓三角化）/ stencil（双 pass 计数） */
    capMode: 'geometry' as CapMode,
    /** stencil 方案当前参与封口的模型数与被跳过的非闭合模型数 */
    capStats: { models: 0, skipped: 0 },
  }),

  getters: {
    settings(state): ShaderSettings {
      return {
        pseudoColor: state.pseudoColor,
        ramp: state.ramp,
        rangeMode: state.rangeMode,
        rangeMin: state.rangeMin,
        rangeMax: state.rangeMax,
        pseudoMix: state.pseudoMix,
        fresnel: state.fresnel,
        fresnelStrength: state.fresnelStrength,
        fresnelPower: state.fresnelPower,
        fresnelColor: state.fresnelColor,
        screenEdge: state.screenEdge,
        edgeThreshold: state.edgeThreshold,
        edgeStrength: state.edgeStrength,
        edgeColor: state.edgeColor,
        twoPassTransparency: state.twoPassTransparency,
      };
    },
    /** 当前开启的效果数量，用于在面板标题上给出"开了几项"的提示 */
    activeCount(state): number {
      return (
        (state.pseudoColor ? 1 : 0) +
        (state.fresnel ? 1 : 0) +
        (state.screenEdge ? 1 : 0) +
        (state.twoPassTransparency ? 1 : 0) +
        (state.oitEnabled ? 1 : 0)
      );
    },
  },

  actions: {
    setCapMode(mode: CapMode) {
      this.capMode = mode;
    },
    setCapStats(models: number, skipped: number) {
      this.capStats = { models, skipped };
    },
    reset() {
      this.pseudoColor = false;
      this.ramp = 'viridis';
      this.rangeMode = 'auto';
      this.pseudoMix = 1;
      this.fresnel = false;
      this.fresnelStrength = 0.9;
      this.fresnelPower = 2.5;
      this.screenEdge = false;
      this.edgeThreshold = 0.35;
      this.edgeStrength = 0.9;
      this.twoPassTransparency = true;
      this.oitEnabled = false;
      this.capMode = 'geometry';
    },
  },
});
