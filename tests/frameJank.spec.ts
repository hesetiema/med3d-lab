import { describe, expect, it } from 'vitest';
import {
  JANK_BASELINE_FACTOR,
  JANK_THRESHOLD_MS,
  resolveJankThreshold,
  stallRatio,
  summarizeFrameGaps,
} from '@/core/perf/frameJank';

describe('summarizeFrameGaps', () => {
  it('空输入返回全零，不产生 NaN', () => {
    const stats = summarizeFrameGaps([]);
    expect(stats.frames).toBe(0);
    expect(stats.maxGapMs).toBe(0);
    expect(stats.worstStallMs).toBe(0);
    expect(stats.p95GapMs).toBe(0);
    expect(stats.medianGapMs).toBe(0);
  });

  it('流畅帧不计入卡顿', () => {
    const gaps = Array.from({ length: 60 }, () => 16.7);
    const stats = summarizeFrameGaps(gaps);
    expect(stats.frames).toBe(60);
    expect(stats.longFrames).toBe(0);
    expect(stats.longFrameMs).toBe(0);
    expect(stats.worstStallMs).toBe(0);
    expect(stats.maxGapMs).toBeCloseTo(16.7, 5);
  });

  it('主线程冻结表现为单个超长间隔', () => {
    // 任务前 3 帧正常，任务期间 rAF 完全不触发，恢复后第一帧记录到 3000 ms
    const stats = summarizeFrameGaps([16.7, 16.7, 16.7, 3000, 16.7, 16.7]);
    expect(stats.longFrames).toBe(1);
    expect(stats.maxGapMs).toBe(3000);
    expect(stats.worstStallMs).toBe(3000);
    expect(stats.longFrameMs).toBe(3000);
    // 中位数仍是流畅帧：说明"大部分时间界面是活的，只是被冻住一段"
    expect(stats.medianGapMs).toBeCloseTo(16.7, 5);
  });

  it('连续长间隔合并为一次卡顿', () => {
    // 一次 3 秒的任务被 GC / 进度回调拆成三段，用户感受到的是连续 3 秒
    const stats = summarizeFrameGaps([16.7, 900, 1200, 900, 16.7]);
    expect(stats.longFrames).toBe(3);
    expect(stats.maxGapMs).toBe(1200);
    expect(stats.worstStallMs).toBe(3000);
  });

  it('被流畅帧隔开的长间隔不合并', () => {
    const stats = summarizeFrameGaps([500, 16.7, 500]);
    expect(stats.longFrames).toBe(2);
    expect(stats.longFrameMs).toBe(1000);
    // 两段各自 500 ms，不该算成连续 1000 ms
    expect(stats.worstStallMs).toBe(500);
  });

  it('恰好等于阈值的间隔不算卡顿（严格大于）', () => {
    const stats = summarizeFrameGaps([JANK_THRESHOLD_MS]);
    expect(stats.longFrames).toBe(0);
    expect(stats.worstStallMs).toBe(0);
  });

  it('自定义阈值生效', () => {
    const stats = summarizeFrameGaps([20, 40], 30);
    expect(stats.longFrames).toBe(1);
    expect(stats.worstStallMs).toBe(40);
  });

  it('丢弃负值与非有限值', () => {
    const stats = summarizeFrameGaps([16.7, -5, Number.NaN, Number.POSITIVE_INFINITY, 16.7]);
    expect(stats.frames).toBe(2);
    expect(stats.maxGapMs).toBeCloseTo(16.7, 5);
  });

  it('P95 取高分位而不是最大值', () => {
    // 100 帧里 1 帧超长：P95 应当仍是流畅帧，最大值才是那一帧
    const gaps = [...Array.from({ length: 99 }, () => 16.7), 5000];
    const stats = summarizeFrameGaps(gaps);
    expect(stats.p95GapMs).toBeCloseTo(16.7, 5);
    expect(stats.maxGapMs).toBe(5000);
  });
});

describe('stallRatio', () => {
  it('完全冻结记为 1', () => {
    const stats = summarizeFrameGaps([16.7, 3000, 16.7]);
    expect(stallRatio(stats, 3000)).toBe(1);
  });

  it('按任务时长归一化', () => {
    const stats = summarizeFrameGaps([1500]);
    expect(stallRatio(stats, 3000)).toBeCloseTo(0.5, 5);
  });

  it('窗口为 0 或非数时返回 0，不产生 Infinity / NaN', () => {
    const stats = summarizeFrameGaps([1500]);
    expect(stallRatio(stats, 0)).toBe(0);
    expect(stallRatio(stats, Number.NaN)).toBe(0);
    expect(stallRatio(stats, -100)).toBe(0);
  });

  it('卡顿超过窗口时封顶到 1', () => {
    // 探针窗口比任务略长（尾部收尾帧），可能出现卡顿 > 窗口
    const stats = summarizeFrameGaps([2000]);
    expect(stallRatio(stats, 1500)).toBe(1);
  });
});

describe('resolveJankThreshold', () => {
  it('基线流畅时退回绝对下限 50 ms', () => {
    expect(resolveJankThreshold(16.7)).toBe(JANK_THRESHOLD_MS);
    expect(resolveJankThreshold(25)).toBe(JANK_THRESHOLD_MS);
  });

  it('基线很慢时按倍数放大，不会把每一帧都判成卡顿', () => {
    // 软件渲染下空闲帧间隔 200–370 ms，写死 50 ms 会让所有帧都算卡顿
    expect(resolveJankThreshold(200)).toBe(200 * JANK_BASELINE_FACTOR);
    expect(resolveJankThreshold(370)).toBe(370 * JANK_BASELINE_FACTOR);
  });

  it('基线为 0 或非数时退回绝对下限，不产生 NaN', () => {
    expect(resolveJankThreshold(0)).toBe(JANK_THRESHOLD_MS);
    expect(resolveJankThreshold(Number.NaN)).toBe(JANK_THRESHOLD_MS);
    expect(resolveJankThreshold(-10)).toBe(JANK_THRESHOLD_MS);
  });

  it('放大的阈值仍能判出真正的冻结', () => {
    // 基线 300 ms → 阈值 600 ms；主线程被占 3 秒的间隔必须被判为卡顿
    const threshold = resolveJankThreshold(300);
    const stats = summarizeFrameGaps([300, 300, 3000, 300], threshold);
    expect(stats.longFrames).toBe(1);
    expect(stats.worstStallMs).toBe(3000);
  });

  it('放大的阈值不会把正常抖动误判成卡顿', () => {
    const threshold = resolveJankThreshold(300);
    const stats = summarizeFrameGaps([300, 350, 420, 280, 310], threshold);
    expect(stats.longFrames).toBe(0);
    expect(stats.worstStallMs).toBe(0);
  });
});
