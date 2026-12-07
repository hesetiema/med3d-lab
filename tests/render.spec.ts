import { describe, expect, it } from 'vitest';
import { RenderScheduler } from '@/engine/render/RenderScheduler';

describe('RenderScheduler（按需渲染调度）', () => {
  it('关闭按需渲染时每帧都画', () => {
    const scheduler = new RenderScheduler(false);
    scheduler.beginWarmup(0);
    for (let i = 0; i < 10; i++) expect(scheduler.shouldRender(i * 16, false)).toBe(true);
    expect(scheduler.renderedFrames).toBe(10);
    expect(scheduler.skippedFrames).toBe(0);
  });

  it('预热期内每帧都画，预热结束后静止即跳过', () => {
    const scheduler = new RenderScheduler(true, 800);
    scheduler.beginWarmup(0);

    // 预热期：0 ~ 800 ms
    expect(scheduler.shouldRender(100, false)).toBe(true);
    expect(scheduler.shouldRender(700, false)).toBe(true);
    expect(scheduler.isWarmingUp(700)).toBe(true);

    // 预热结束：没有相机变化、也没有人 invalidate，就应当直接进入空闲
    expect(scheduler.isWarmingUp(900)).toBe(false);
    expect(scheduler.shouldRender(900, false)).toBe(false);
    expect(scheduler.shouldRender(916, false)).toBe(false);
    expect(scheduler.skippedFrames).toBe(2);
  });

  it('相机变化（控制器阻尼尾段）会重新触发渲染', () => {
    const scheduler = new RenderScheduler(true, 0);
    scheduler.beginWarmup(0);
    scheduler.shouldRender(10, false);
    scheduler.shouldRender(20, false); // 预算耗尽

    expect(scheduler.shouldRender(30, false)).toBe(false);
    expect(scheduler.shouldRender(40, true)).toBe(true);
    expect(scheduler.shouldRender(50, true)).toBe(true);
    // 阻尼结束后回到空闲
    expect(scheduler.shouldRender(60, false)).toBe(false);
  });

  it('invalidate 默认给 2 帧预算：帧回调里改场景也能在下一帧补上', () => {
    const scheduler = new RenderScheduler(true, 0);
    scheduler.beginWarmup(0);
    scheduler.shouldRender(10, false);
    scheduler.shouldRender(20, false);
    expect(scheduler.shouldRender(30, false)).toBe(false);

    scheduler.invalidate();
    expect(scheduler.shouldRender(40, false)).toBe(true);
    expect(scheduler.shouldRender(50, false)).toBe(true);
    expect(scheduler.shouldRender(60, false)).toBe(false);
  });

  it('invalidate 取最大值，不会被更小的请求缩短', () => {
    const scheduler = new RenderScheduler(true, 0);
    scheduler.beginWarmup(0);
    scheduler.invalidate(5);
    scheduler.invalidate(1);
    let rendered = 0;
    for (let i = 0; i < 6; i++) if (scheduler.shouldRender(100 + i * 16, false)) rendered += 1;
    expect(rendered).toBe(5);
  });

  it('开关按需渲染会立刻恢复连续渲染', () => {
    const scheduler = new RenderScheduler(true, 0);
    scheduler.beginWarmup(0);
    scheduler.shouldRender(10, false);
    scheduler.shouldRender(20, false);
    expect(scheduler.shouldRender(30, false)).toBe(false);

    scheduler.setOnDemand(false);
    expect(scheduler.isOnDemand).toBe(false);
    expect(scheduler.shouldRender(40, false)).toBe(true);

    scheduler.setOnDemand(true);
    // 重新开启时同样带 dirty 预算，不会出现"开关打开但画面不更新"
    expect(scheduler.shouldRender(50, false)).toBe(true);
  });

  it('计数器可清零，用于基准脚本分段统计', () => {
    const scheduler = new RenderScheduler(true, 0);
    scheduler.beginWarmup(0);
    scheduler.shouldRender(10, false);
    scheduler.shouldRender(20, false);
    scheduler.shouldRender(30, false);
    expect(scheduler.renderedFrames).toBe(2);
    expect(scheduler.skippedFrames).toBe(1);

    scheduler.resetCounters();
    expect(scheduler.renderedFrames).toBe(0);
    expect(scheduler.skippedFrames).toBe(0);
  });
});
