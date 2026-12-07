/**
 * 帧间隔卡顿统计（纯逻辑，零依赖）。
 *
 * 为什么需要它：主线程 vs Worker 的对照不能只比"任务总耗时"——两条路径的算法
 * 完全一样，总耗时几乎相同，真正的差别是**主线程在这期间能不能响应**。
 * 衡量这件事的唯一可靠信号是 requestAnimationFrame 的间隔：主线程被占住时
 * rAF 不会触发，恢复后第一个间隔会接近任务时长。
 *
 * ⚠️ 阈值必须是**相对基线**的，不能写死 50 ms。软件渲染（SwiftShader）下
 * 空闲帧间隔本身就有 200–370 ms，写死阈值会把每一帧都判成卡顿，
 * 于是"连续卡顿"退化成"整个窗口长度"，结论完全失真。
 * 因此调用方要先量一段基线帧，再用 {@link resolveJankThreshold} 推出阈值。
 */

/** 判定为"卡顿"的帧间隔下限，ms。实际阈值取它与基线倍数的较大者 */
export const JANK_THRESHOLD_MS = 50;

/**
 * 基线帧间隔的倍数：超过基线这么多倍才算卡顿。
 *
 * 取 2 是为了容忍正常抖动（GC、合成器调度），同时仍能捕捉到真正的冻结——
 * 主线程被占住时那个间隔通常是基线的几十到上百倍，不会漏判。
 */
export const JANK_BASELINE_FACTOR = 2;

/**
 * 由基线帧间隔推出卡顿阈值。
 *
 * @param baselineMedianMs 任务开始前那段空闲窗口的帧间隔中位数
 */
export function resolveJankThreshold(baselineMedianMs: number): number {
  if (!Number.isFinite(baselineMedianMs) || baselineMedianMs <= 0) return JANK_THRESHOLD_MS;
  return Math.max(JANK_THRESHOLD_MS, baselineMedianMs * JANK_BASELINE_FACTOR);
}

export interface FrameJankStats {
  /** 参与统计的帧间隔数 */
  frames: number;
  /** 最长单帧间隔，ms */
  maxGapMs: number;
  /** 超过阈值的帧数 */
  longFrames: number;
  /** 超过阈值的帧间隔总和，ms */
  longFrameMs: number;
  /**
   * 最长连续卡顿时长，ms。
   *
   * 与 maxGapMs 的区别：一次 3 秒的任务在主线程上通常表现为**一个** 3 秒的间隔，
   * 但也可能被拆成几个连续的长间隔（GC、进度回调穿插）。连续合并后才是用户
   * 真正感受到的"界面冻住了多久"。
   */
  worstStallMs: number;
  /** 帧间隔 P95，ms */
  p95GapMs: number;
  /** 中位帧间隔，ms；用它判断"这段时间界面到底有没有在动" */
  medianGapMs: number;
}

/**
 * 统计一组帧间隔。
 *
 * @param gaps 帧间隔（ms）。非有限值与负值会被丢弃——rAF 时间戳在标签页切回时
 *             可能出现异常值，不能让它们污染结论。
 * @param thresholdMs 卡顿阈值，默认 {@link JANK_THRESHOLD_MS}
 */
export function summarizeFrameGaps(
  gaps: readonly number[],
  thresholdMs = JANK_THRESHOLD_MS,
): FrameJankStats {
  const valid = gaps.filter((g) => Number.isFinite(g) && g >= 0);
  if (valid.length === 0) {
    return {
      frames: 0,
      maxGapMs: 0,
      longFrames: 0,
      longFrameMs: 0,
      worstStallMs: 0,
      p95GapMs: 0,
      medianGapMs: 0,
    };
  }

  const sorted = [...valid].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];

  let longFrames = 0;
  let longFrameMs = 0;
  let worstStallMs = 0;
  let currentStall = 0;
  for (const gap of valid) {
    if (gap > thresholdMs) {
      longFrames += 1;
      longFrameMs += gap;
      currentStall += gap;
      worstStallMs = Math.max(worstStallMs, currentStall);
    } else {
      currentStall = 0;
    }
  }

  return {
    frames: valid.length,
    maxGapMs: sorted[sorted.length - 1],
    longFrames,
    longFrameMs,
    worstStallMs,
    p95GapMs: pick(0.95),
    medianGapMs: pick(0.5),
  };
}

/**
 * 把探针窗口内的卡顿换算成"界面冻结占比"。
 *
 * 单独看最长卡顿不够直观：3 秒任务卡 3 秒是 100%，但 10 秒任务卡 3 秒只有 30%。
 * 占比能同时反映"冻多久"和"冻掉多少"。
 */
export function stallRatio(stats: FrameJankStats, windowMs: number): number {
  if (!Number.isFinite(windowMs) || windowMs <= 0) return 0;
  return Math.min(1, stats.worstStallMs / windowMs);
}
