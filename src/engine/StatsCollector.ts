import type { WebGLRenderer } from 'three';
import type { RenderStats } from './types';

export interface FrameCounters {
  rendered: number;
  skipped: number;
}

/**
 * 性能指标采集（PERF-001）。
 *
 * 逐帧只做 O(1) 累加，每 flushMs 汇总一次，避免 UI 每秒被刷新 60 次。
 * 除了平均 FPS，还统计 1% low：医疗交互中"偶发卡顿"比均值更能反映体感。
 *
 * 按需渲染开启后，"帧"必须区分两种：
 * - 已渲染帧（rendered=true）：才有 draw call、才有帧间隔可言；
 * - 被跳过的帧（rendered=false）：rAF 照常触发，但没有任何 GPU 负载。
 * 把两者混在一起统计会让 FPS 变成一个没有意义的数字（空闲时也会显示 60）。
 * 因此窗口内一帧都没画时，标记 idle=true 并保留上一次实测值，
 * 而不是把 FPS 清零——面板需要如实表达"现在没有在画"。
 */
export class StatsCollector {
  private frames = 0;
  private elapsed = 0;
  private frameTimes: number[] = [];
  private windowStart = performance.now();
  private measured = false;
  private last: RenderStats = {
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

  constructor(
    private readonly renderer: WebGLRenderer,
    private readonly flushMs = 500,
  ) {}

  /**
   * 在渲染循环里每帧调用；返回聚合后的指标或 null。
   *
   * @param deltaSeconds 与上一帧的时间间隔（已钳制，供动画使用）
   * @param rendered 这一帧是否真的提交了渲染
   * @param counters 调度器的累计计数器，用于面板显示"画了多少帧 / 省了多少帧"
   * @param rawFrameMs 未钳制的真实帧间隔；缺省时退回 deltaSeconds
   */
  tick(
    deltaSeconds: number,
    rendered = true,
    counters?: FrameCounters,
    rawFrameMs?: number,
  ): RenderStats | null {
    if (rendered) {
      const frameMs = rawFrameMs ?? deltaSeconds * 1000;
      this.frames += 1;
      this.elapsed += frameMs;
      this.frameTimes.push(frameMs);
    }

    const now = performance.now();
    if (now - this.windowStart < this.flushMs) return null;
    this.windowStart = now;

    const info = this.renderer.info;
    const counts = counters ?? {
      rendered: this.last.renderedFrames,
      skipped: this.last.skippedFrames,
    };

    if (this.frames === 0) {
      // 还没有任何实测窗口时不要发 idle 快照：冷启动阶段 FPS 显示 0 会让人误判
      if (!this.measured) return null;
      this.last = {
        ...this.last,
        idle: true,
        renderedFrames: counts.rendered,
        skippedFrames: counts.skipped,
      };
      return this.last;
    }

    const avgFrameMs = this.elapsed / this.frames;
    const sorted = [...this.frameTimes].sort((a, b) => a - b);
    const lowIndex = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99));
    const slowFrameMs = sorted[lowIndex] ?? avgFrameMs;

    this.last = {
      fps: Math.round(1000 / Math.max(avgFrameMs, 0.01)),
      fpsLow: Math.round(1000 / Math.max(slowFrameMs, 0.01)),
      drawCalls: info.render.calls,
      triangles: info.render.triangles,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      heapMB: readHeapMB(),
      frameMs: Number(avgFrameMs.toFixed(2)),
      idle: false,
      renderedFrames: counts.rendered,
      skippedFrames: counts.skipped,
    };

    this.frames = 0;
    this.elapsed = 0;
    this.frameTimes = [];
    this.measured = true;
    return this.last;
  }

  get stats(): RenderStats {
    return this.last;
  }
}

function readHeapMB(): number | null {
  const perf = performance as Performance & {
    memory?: { usedJSHeapSize: number };
  };
  if (!perf.memory) return null;
  return Number((perf.memory.usedJSHeapSize / 1024 / 1024).toFixed(1));
}

/** GPU / WebGL 环境信息，性能报告需要记录（PRD 7.1） */
export function readGpuInfo(renderer: WebGLRenderer): { vendor: string; renderer: string } {
  try {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (!ext) return { vendor: 'unknown', renderer: 'unknown' };
    return {
      vendor: String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)),
      renderer: String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)),
    };
  } catch {
    return { vendor: 'unknown', renderer: 'unknown' };
  }
}
