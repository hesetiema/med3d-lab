/**
 * 主线程 vs Worker 的阻塞对照。
 *
 * 这个基准要回答的问题**不是**"哪条路径更快"——两条路径跑的是同一份
 * `core/mesh/decimate`，算法耗时应当接近。它要回答的是：
 * **任务执行期间，界面还能不能响应。**
 *
 * 衡量手段是 requestAnimationFrame 的间隔：
 * - 主线程执行时 rAF 完全不触发，任务结束后第一个间隔 ≈ 任务时长；
 * - Worker 执行时 rAF 照常触发，间隔维持在基线水平。
 *
 * 公平性约束（与 `PickBenchmark` 同一条原则）：
 * 1. **同一份输入**：两条路径用同一个 `MeshData` 实例、同一个 ratio；
 * 2. **同一个探针**：基线帧与任务窗口用同一套统计口径；
 * 3. **同一条阈值**：阈值由**基线帧间隔**推出，不写死常数——
 *    否则软件渲染下（基线本身 200–370 ms）每一帧都会被判成卡顿。
 */
import type { MeshData } from '@/core/types';
import {
  resolveJankThreshold,
  stallRatio,
  summarizeFrameGaps,
  type FrameJankStats,
} from '@/core/perf/frameJank';
import { decimateMesh, type TaskMode } from '@/app/meshTasks';

export interface BlockingBenchmarkOptions {
  /** 保留比例，默认 0.5 */
  ratio?: number;
  /** 走哪条路径，默认 worker */
  mode?: TaskMode;
  /** 任务前先空跑几帧建立基线，默认 8 */
  baselineFrames?: number;
  /** 任务后等几帧收尾，默认 3 */
  tailFrames?: number;
}

export interface BlockingBenchmarkResult {
  mode: TaskMode;
  triangles: number;
  ratio: number;
  /** 从发起任务到拿到结果的总耗时（含 Worker 传输与结构化克隆） */
  taskMs: number;
  /** 任务期间 rAF 触发次数：主线程路径为 0，Worker 路径接近 帧率 × 时长 */
  framesDuringTask: number;
  /** 进度回调次数。主线程路径下它照样触发，但界面无法重绘——这正是问题所在 */
  progressCalls: number;
  /** 任务**前**的基线帧统计；阈值由它的中位数推出 */
  baseline: FrameJankStats;
  /** 本次实际使用的卡顿阈值，ms */
  thresholdMs: number;
  /** 任务**窗口内**的帧统计（不含基线与收尾帧） */
  jank: FrameJankStats;
  /** 最长连续卡顿占任务时长的比例，0～1 */
  stallRatio: number;
  /** 任务期间主线程是否完全冻结（一次 rAF 都没跑） */
  frozen: boolean;
  after: { vertices: number; triangles: number };
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/**
 * rAF 间隔探针。
 *
 * 用 `performance.now()` 而不是 rAF 回调参数：后者是帧起始时间，
 * 在主线程刚被占住又恢复时可能与真实间隔不一致。
 */
class FrameProbe {
  private gaps: number[] = [];
  private last = 0;
  private rafId = 0;
  private running = false;

  start(): void {
    this.gaps = [];
    this.last = performance.now();
    this.running = true;
    const loop = () => {
      if (!this.running) return;
      const now = performance.now();
      this.gaps.push(now - this.last);
      this.last = now;
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  get frameCount(): number {
    return this.gaps.length;
  }

  /** 取 [from, to) 区间内的间隔；越界自动裁剪 */
  slice(from: number, to: number): number[] {
    return this.gaps.slice(Math.max(0, from), Math.min(this.gaps.length, to));
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.rafId);
  }
}

/**
 * 跑一次阻塞对照。
 *
 * 注意主线程路径是**故意**让它冻住界面的：这是对照组的定义，不是缺陷。
 * 真实产品里 `decimateMesh` 只有在 Worker 不可用时才退回这条路径。
 */
export async function benchmarkBlocking(
  data: MeshData,
  options: BlockingBenchmarkOptions = {},
): Promise<BlockingBenchmarkResult> {
  const ratio = options.ratio ?? 0.5;
  const mode = options.mode ?? 'worker';
  const baselineFrames = options.baselineFrames ?? 8;
  const tailFrames = options.tailFrames ?? 3;

  const probe = new FrameProbe();
  probe.start();
  // 先让探针跑几帧：一方面建立"界面本来是什么节奏"的基线，
  // 另一方面避免把启动瞬间的抖动算进任务窗口
  for (let i = 0; i < baselineFrames; i++) await nextFrame();

  const baselineEnd = probe.frameCount;
  let progressCalls = 0;
  const started = performance.now();
  const result = await decimateMesh(
    data,
    { ratio },
    () => {
      progressCalls += 1;
    },
    mode === 'sync',
  );
  const taskMs = performance.now() - started;

  // 关键：跨任务的那个长间隔是在"恢复后的第一帧"才被记录的，
  // 所以必须先等到那一帧，才能确定任务窗口的右边界
  await nextFrame();
  const taskEnd = probe.frameCount;
  const framesDuringTask = Math.max(0, taskEnd - baselineEnd - 1);

  for (let i = 0; i < tailFrames; i++) await nextFrame();
  probe.stop();

  const baseline = summarizeFrameGaps(probe.slice(0, baselineEnd));
  const thresholdMs = resolveJankThreshold(baseline.medianGapMs);
  const jank = summarizeFrameGaps(probe.slice(baselineEnd, taskEnd), thresholdMs);

  return {
    mode: result.mode,
    triangles: (data.index ? data.index.length : data.position.length / 3) / 3,
    ratio,
    taskMs: Number(taskMs.toFixed(1)),
    framesDuringTask,
    progressCalls,
    baseline,
    thresholdMs: Number(thresholdMs.toFixed(1)),
    jank,
    stallRatio: Number(stallRatio(jank, taskMs).toFixed(3)),
    frozen: framesDuringTask === 0,
    after: result.after,
  };
}
