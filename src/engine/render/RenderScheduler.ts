/**
 * 渲染调度（按需渲染）的纯逻辑部分。
 *
 * 医疗软件的绝大部分时间是"静态看片"：医生盯着屏幕读图，不动相机也不改模型。
 * 这种情况继续每帧重画 50 万面，只是把 GPU 和风扇烧掉，画面一个像素都不会变。
 *
 * 这里刻意不依赖 three：
 * - 决策本身（这一帧画不画）可以脱离 WebGL 做单测；
 * - 引擎层只负责把"相机是否变了"喂进来，判定规则集中在一处，不会散落到各个模块。
 *
 * 判定顺序：
 * 1. 关闭按需渲染 → 每帧都画（用于和优化前做对照）；
 * 2. 预热期内 → 每帧都画（着色器编译、首帧上屏、填满第一个统计窗口）；
 * 3. 相机变了（OrbitControls.update() 返回 true，含阻尼尾段）→ 画；
 * 4. 有人显式调用了 invalidate() → 画。
 *
 * invalidate 默认给 2 帧预算而不是 1 帧：帧回调（onFrame）里也可能改场景
 * （例如 LOD 切换、统计刷新），那时本帧的判定已经做完，只能靠下一帧补上。
 * 多画一帧的代价远小于"画面没更新"这种难以排查的 bug。
 */
export class RenderScheduler {
  /** 累计真正提交给 GPU 的帧数 */
  renderedFrames = 0;
  /** 累计被跳过的帧数（rAF 仍然在跑，但没有 draw call） */
  skippedFrames = 0;

  private onDemand: boolean;
  private readonly warmupMs: number;
  private dirtyFrames = 1;
  private warmupUntil = 0;

  constructor(onDemand = true, warmupMs = 800) {
    this.onDemand = onDemand;
    this.warmupMs = warmupMs;
  }

  get isOnDemand(): boolean {
    return this.onDemand;
  }

  /**
   * 开关按需渲染。关闭时立刻标脏，保证下一次循环恢复连续渲染。
   */
  setOnDemand(enabled: boolean): void {
    this.onDemand = enabled;
    this.invalidate();
  }

  /** 场景内容可能变了：请求接下来若干帧重画 */
  invalidate(frames = 2): void {
    this.dirtyFrames = Math.max(this.dirtyFrames, Math.max(1, Math.floor(frames)));
  }

  /** 启动/恢复循环时调用：进入预热期 */
  beginWarmup(nowMs: number): void {
    this.warmupUntil = nowMs + this.warmupMs;
    this.invalidate();
  }

  /** 预热是否已经结束（统计面板据此判断"空闲"是否可信） */
  isWarmingUp(nowMs: number): boolean {
    return nowMs < this.warmupUntil;
  }

  /**
   * 每帧调用一次，返回这一帧是否需要真正渲染。
   *
   * @param nowMs 与 requestAnimationFrame 同一时间基准的时间戳
   * @param cameraChanged 相机/控制器在本帧是否发生了变化
   */
  shouldRender(nowMs: number, cameraChanged: boolean): boolean {
    const force = !this.onDemand || nowMs < this.warmupUntil;
    if (force || cameraChanged || this.dirtyFrames > 0) {
      if (this.dirtyFrames > 0) this.dirtyFrames -= 1;
      this.renderedFrames += 1;
      return true;
    }
    this.skippedFrames += 1;
    return false;
  }

  resetCounters(): void {
    this.renderedFrames = 0;
    this.skippedFrames = 0;
  }
}
