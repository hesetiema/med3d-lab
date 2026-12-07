import { defineStore } from 'pinia';
import { angleAt, distance2 } from '@/core/geometry/measure';
import type { Vec3 } from '@/core/types';
import type { Annotation, ToolId } from '@/engine/types';

let annotationSeq = 0;

/**
 * 工具状态：当前工具、待完成测量的临时点、已完成的注释。
 *
 * 数值计算（距离/角度）在这里用 core 层纯函数完成，
 * 引擎只负责把结果画出来，两者互不依赖。
 */
export const useToolStore = defineStore('tool', {
  state: () => ({
    activeTool: 'orbit' as ToolId,
    pending: [] as Vec3[],
    annotations: [] as Annotation[],
  }),

  getters: {
    isMeasuring(state): boolean {
      return state.activeTool === 'measure-distance' || state.activeTool === 'measure-angle';
    },
    requiredPoints(state): number {
      if (state.activeTool === 'measure-distance') return 2;
      if (state.activeTool === 'measure-angle') return 3;
      return 0;
    },
    hint(state): string {
      if (state.activeTool === 'measure-distance') {
        return state.pending.length === 0 ? '点击模型表面选择起点' : '再点击一次选择终点';
      }
      if (state.activeTool === 'measure-angle') {
        const steps = ['点击角的起点', '点击角的顶点', '点击角的另一端点'];
        return steps[state.pending.length] ?? '';
      }
      if (state.activeTool === 'marker') return '点击模型表面添加标记';
      return '左键旋转 · 中键平移 · 滚轮缩放';
    },
  },

  actions: {
    setTool(tool: ToolId) {
      this.activeTool = tool;
      this.pending = [];
    },

    cancelPending() {
      this.pending = [];
    },

    /** 拾取到表面点后调用；返回本次是否完成了一条注释 */
    addPoint(point: Vec3): Annotation | null {
      if (this.activeTool === 'marker') {
        return this.addAnnotation({
          kind: 'marker',
          points: [point],
          value: null,
          label: `标记 ${this.annotations.filter((a) => a.kind === 'marker').length + 1}`,
        });
      }
      if (!this.isMeasuring) return null;

      this.pending = [...this.pending, point];
      if (this.pending.length < this.requiredPoints) return null;

      const points = this.pending;
      this.pending = [];

      if (this.activeTool === 'measure-distance') {
        const value = distance2(points[0], points[1]);
        return this.addAnnotation({ kind: 'distance', points, value, label: '距离' });
      }
      const { degrees } = angleAt(points[1], points[0], points[2]);
      return this.addAnnotation({ kind: 'angle', points, value: degrees, label: '角度' });
    },

    addAnnotation(input: Pick<Annotation, 'kind' | 'points' | 'value' | 'label'>): Annotation {
      annotationSeq += 1;
      const annotation: Annotation = {
        id: `a${annotationSeq}`,
        createdAt: Date.now(),
        ...input,
      };
      this.annotations = [...this.annotations, annotation];
      return annotation;
    },

    renameAnnotation(id: string, label: string) {
      this.annotations = this.annotations.map((a) => (a.id === id ? { ...a, label } : a));
    },

    removeAnnotation(id: string) {
      this.annotations = this.annotations.filter((a) => a.id !== id);
    },

    clearAnnotations() {
      this.annotations = [];
      this.pending = [];
    },
  },
});
