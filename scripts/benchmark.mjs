/**
 * 性能基准脚本（开发期使用，不进入生产构建）。
 *
 * 用法：先 `npm run dev`，再执行 `node scripts/benchmark.mjs`
 *      可选环境变量：APP_URL、BENCH_ROUNDS（默认 3）、BENCH_TRIANGLES（默认 200000）
 *
 * 设计原则：
 * 1. **只写实测值**。任何"预期提升"都不写进报告，报告里的每个数字都来自本次运行。
 * 2. **三轮取中位数**。单次测量会被 GC、编译、后台任务污染，中位数比均值更稳。
 * 3. **优化前后对照**。按需渲染与 LOD 都在同一台机器、同一模型、同一窗口下各测一遍。
 * 4. **样本不足就明说**。软件渲染下帧数可能太少，此时报告里标注"样本不足"，而不是硬算一个 P95。
 *
 * 输出：benchmark/results.json（原始数据）与 docs/perf-report.md（表格）。
 */
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';

const URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/';
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 3);
const TRIANGLES = Number(process.env.BENCH_TRIANGLES ?? 200000);
/** 额外记录一组 50 万面的加载耗时：这是 JD 里"高面数模型加载速度"直接对应的量级 */
const LOAD_TRIANGLES = 500000;
const IDLE_MS = 5000;
const ORBIT_MS = 10000;
const OUT_JSON = 'benchmark/results.json';
const OUT_MD = 'docs/perf-report.md';

mkdirSync('benchmark', { recursive: true });
mkdirSync('docs', { recursive: true });

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round(value, digits = 2) {
  return Number(value.toFixed(digits));
}

const browser = await chromium.launch({
  channel: 'msedge',
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });

const errors = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`[console] ${msg.text()}`);
});
page.on('pageerror', (err) => errors.push(`[pageerror] ${err.message}`));

await page.goto(URL, { waitUntil: 'load' });
await page.waitForFunction(() => Boolean(window.__med3d?.bridge), { timeout: 30000 });
await page.waitForTimeout(2500); // 等启动预热期结束

const environment = await page.evaluate(() => {
  const v = window.__med3d.bridge.viewer;
  const gl = v.renderer.getContext();
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    userAgent: navigator.userAgent,
    gpuVendor: debug ? String(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)) : 'unknown',
    gpuRenderer: debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : 'unknown',
    viewport: `${window.innerWidth} × ${window.innerHeight}`,
    pixelRatio: v.renderer.getPixelRatio(),
    deviceMemoryGB: navigator.deviceMemory ?? null,
    hardwareConcurrency: navigator.hardwareConcurrency ?? null,
  };
});

console.log('环境：', environment.gpuRenderer, '·', environment.viewport);

/* ---------- 场景 1：加载与 BVH 构建 ---------- */

async function clearModels() {
  await page.evaluate(() => {
    const models = window.__med3d.bridge.models;
    for (const summary of models.list()) models.remove(summary.id);
  });
  await page.waitForTimeout(300);
}

async function measureLoad(target = TRIANGLES) {
  await clearModels();
  return page.evaluate(async (target) => {
    const api = window.__med3d;
    const viewer = api.bridge.viewer;
    const baseFrames = viewer.scheduler.renderedFrames;
    const t0 = performance.now();
    const info = api.loadHighPoly(target);
    const addMs = performance.now() - t0;
    await new Promise((resolve) => {
      const tick = () =>
        viewer.scheduler.renderedFrames > baseFrames ? resolve() : requestAnimationFrame(tick);
      tick();
    });
    return { ...info, addMs, firstFrameMs: performance.now() - t0 };
  }, target);
}

/* ---------- 场景 2：静止（按需渲染开 / 关） ---------- */

async function measureIdle(onDemand) {
  await page.evaluate((enabled) => {
    const api = window.__med3d;
    api.bridge.setRenderOnDemand(enabled);
    api.bridge.viewer.scheduler.resetCounters();
  }, onDemand);
  await page.waitForTimeout(IDLE_MS);
  return page.evaluate(() => {
    const s = window.__med3d.bridge.viewer.scheduler;
    return { rendered: s.renderedFrames, skipped: s.skippedFrames };
  });
}

/* ---------- 场景 3：轨道交互（LOD 关 / 开） ---------- */

async function orbit(ms) {
  const box = await page.locator('canvas').first().boundingBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  const start = Date.now();
  let i = 0;
  while (Date.now() - start < ms) {
    const angle = (i % 60) / 60 * Math.PI * 2;
    await page.mouse.move(cx + Math.cos(angle) * 120, cy + Math.sin(angle) * 60, { steps: 2 });
    i += 1;
  }
  await page.mouse.up();
}

/** 把相机摆到指定"距离 / 半径"比值上 */
async function setDistanceRatio(ratio) {
  await page.evaluate((target) => {
    const viewer = window.__med3d.bridge.viewer;
    const models = window.__med3d.bridge.models;
    const meshes = models.getMeshes();
    const sphere = meshes[0].geometry.boundingSphere;
    const controls = viewer.rig.controls;
    const dir = viewer.camera.position.clone().sub(controls.target).normalize();
    const distance = sphere.radius * (1 + target);
    viewer.camera.position.copy(controls.target).addScaledVector(dir, distance);
    viewer.camera.far = distance * 20;
    viewer.camera.updateProjectionMatrix();
    controls.update();
    viewer.requestRender();
  }, ratio);
  await page.waitForTimeout(800);
}

async function measureOrbit(ratio, lodEnabled) {
  await page.evaluate((enabled) => {
    const api = window.__med3d;
    const models = api.bridge.models;
    const id = models.list()[0].id;
    api.bridge.setLodEnabled(id, enabled);
    api.bridge.viewer.frameLog.length = 0;
    api.bridge.viewer.scheduler.resetCounters();
  }, lodEnabled);
  await setDistanceRatio(ratio);
  await orbit(ORBIT_MS);

  return page.evaluate(() => {
    const viewer = window.__med3d.bridge.viewer;
    const log = [...viewer.frameLog];
    const info = viewer.renderer.info;
    const sorted = [...log].sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
    const slowCount = Math.max(1, Math.floor(sorted.length * 0.01));
    const slowest = sorted.slice(sorted.length - slowCount);
    const mean = log.reduce((sum, value) => sum + value, 0) / Math.max(log.length, 1);
    const slowMean = slowest.reduce((sum, value) => sum + value, 0) / slowest.length;
    return {
      frames: log.length,
      avgFps: 1000 / Math.max(mean, 0.01),
      low1Fps: 1000 / Math.max(slowMean, 0.01),
      p95Ms: p95,
      renderedTriangles: info.render.triangles,
      drawCalls: info.render.calls,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1024 / 1024 : null,
    };
  });
}

/* ---------- 执行 ---------- */

const results = { environment, config: { rounds: ROUNDS, triangles: TRIANGLES, idleMs: IDLE_MS, orbitMs: ORBIT_MS } };

console.log(`\n1) 加载与 BVH（${TRIANGLES.toLocaleString()} 面 × ${ROUNDS} 轮）`);
const loads = [];
for (let i = 0; i < ROUNDS; i++) {
  const load = await measureLoad();
  loads.push(load);
  console.log(`  · 第 ${i + 1} 轮：生成 ${load.generateMs} ms · BVH ${load.bvhMs} ms · 首个渲染帧 ${load.firstFrameMs.toFixed(0)} ms`);
}
results.load = {
  triangles: loads[0].triangles,
  generateMs: round(median(loads.map((l) => l.generateMs)), 1),
  bvhMs: round(median(loads.map((l) => l.bvhMs)), 1),
  addMs: round(median(loads.map((l) => l.addMs)), 1),
  firstFrameMs: round(median(loads.map((l) => l.firstFrameMs)), 1),
};

console.log(`\n1b) ${LOAD_TRIANGLES.toLocaleString()} 面加载（仅加载，不参与后续场景）`);
const loads500 = [];
for (let i = 0; i < ROUNDS; i++) {
  const load = await measureLoad(LOAD_TRIANGLES);
  loads500.push(load);
  console.log(`  · 第 ${i + 1} 轮：BVH ${load.bvhMs} ms · 首个渲染帧 ${load.firstFrameMs.toFixed(0)} ms`);
}
results.load500k = {
  triangles: loads500[0].triangles,
  generateMs: round(median(loads500.map((l) => l.generateMs)), 1),
  bvhMs: round(median(loads500.map((l) => l.bvhMs)), 1),
  addMs: round(median(loads500.map((l) => l.addMs)), 1),
  firstFrameMs: round(median(loads500.map((l) => l.firstFrameMs)), 1),
};
// 后续场景统一用 TRIANGLES 那个模型
await measureLoad();

console.log(`\n2) LOD 档位生成（Worker）`);
const lod = await page.evaluate(async () => {
  const api = window.__med3d;
  const id = api.bridge.models.list()[0].id;
  const started = performance.now();
  const result = await api.bridge.buildLod(id);
  return { ...result, wallMs: performance.now() - started };
});
console.log(`  · ${lod.levels.map((l) => `${Math.round(l.ratio * 100)}% → ${l.triangles.toLocaleString()} 面 / ${l.ms.toFixed(0)} ms`).join('，')}`);
results.lodBuild = {
  levels: lod.levels.map((l) => ({ ratio: l.ratio, triangles: l.triangles, ms: round(l.ms, 1) })),
  totalMs: round(lod.totalMs, 1),
  wallMs: round(lod.wallMs, 1),
  mode: lod.mode,
};

console.log(`\n3) 静止 ${IDLE_MS / 1000} s：按需渲染开 / 关`);
const idleOn = [];
const idleOff = [];
for (let i = 0; i < ROUNDS; i++) {
  idleOn.push(await measureIdle(true));
  idleOff.push(await measureIdle(false));
}
results.idle = {
  onDemand: {
    rendered: median(idleOn.map((r) => r.rendered)),
    skipped: median(idleOn.map((r) => r.skipped)),
  },
  always: {
    rendered: median(idleOff.map((r) => r.rendered)),
    skipped: median(idleOff.map((r) => r.skipped)),
  },
};
console.log(`  · 按需渲染：已渲染 ${results.idle.onDemand.rendered} 帧 / 跳过 ${results.idle.onDemand.skipped} 帧`);
console.log(`  · 每帧重画：已渲染 ${results.idle.always.rendered} 帧 / 跳过 ${results.idle.always.skipped} 帧`);

console.log(`\n4) 轨道交互 ${ORBIT_MS / 1000} s：LOD 关 / 开`);
const ORBIT_CASES = [
  { label: '近景（比值 1.5，原始档）', ratio: 1.5 },
  { label: '中景（比值 12，50% 档）', ratio: 12 },
  { label: '远景（比值 30，25% 档）', ratio: 30 },
];
results.orbit = [];
for (const item of ORBIT_CASES) {
  const off = [];
  const on = [];
  for (let i = 0; i < ROUNDS; i++) {
    off.push(await measureOrbit(item.ratio, false));
    on.push(await measureOrbit(item.ratio, true));
  }
  const summarize = (list) => ({
    frames: median(list.map((r) => r.frames)),
    avgFps: round(median(list.map((r) => r.avgFps)), 1),
    low1Fps: round(median(list.map((r) => r.low1Fps)), 1),
    p95Ms: round(median(list.map((r) => r.p95Ms)), 1),
    renderedTriangles: median(list.map((r) => r.renderedTriangles)),
    drawCalls: median(list.map((r) => r.drawCalls)),
    geometries: median(list.map((r) => r.geometries)),
    textures: median(list.map((r) => r.textures)),
    heapMB: list[0].heapMB === null ? null : round(median(list.map((r) => r.heapMB)), 1),
  });
  const entry = { ...item, lodOff: summarize(off), lodOn: summarize(on) };
  results.orbit.push(entry);
  console.log(
    `  · ${item.label}：LOD 关 ${entry.lodOff.avgFps} fps（${entry.lodOff.renderedTriangles.toLocaleString()} 面） → LOD 开 ${entry.lodOn.avgFps} fps（${entry.lodOn.renderedTriangles.toLocaleString()} 面）`,
  );
}

console.log(`\n5) 拾取：BVH vs 暴力线性扫描`);
// 面数越大，暴力路径越吃亏，所以射线数按面数递减；两条路径始终用同一批射线，
// 报告里用"每条射线耗时"归一化，避免射线数不同造成的误读。
const PICK_CASES = [
  { triangles: 20000, rays: 500 },
  { triangles: 100000, rays: 200 },
  { triangles: 200000, rays: 100 },
];
results.picking = [];
for (const item of PICK_CASES) {
  const load = await measureLoad(item.triangles);
  // 先整体跑一遍并丢弃：首次调用会把 BVH 遍历与暴力扫描的代码路径都交给 JIT，
  // 不丢掉这一遍的话第一档的 BVH 数字会被编译时间污染（实测 20k 面档差 5 倍）
  await page.evaluate(([id, rays]) => window.__med3d.benchmarkPicking(id, rays), [load.id, item.rays]);
  const runs = [];
  for (let i = 0; i < ROUNDS; i++) {
    runs.push(
      await page.evaluate(
        ([id, rays]) => window.__med3d.benchmarkPicking(id, rays),
        [load.id, item.rays],
      ),
    );
  }
  const entry = {
    triangles: load.triangles,
    rays: item.rays,
    bvhUsPerRay: round(median(runs.map((r) => r.bvhUsPerRay)), 2),
    bruteUsPerRay: round(median(runs.map((r) => r.bruteUsPerRay)), 2),
    speedup: round(median(runs.map((r) => r.speedup)), 1),
    hits: median(runs.map((r) => r.hits)),
    presenceMismatch: runs.reduce((sum, r) => sum + r.presenceMismatch, 0),
    indexMismatch: runs.reduce((sum, r) => sum + r.indexMismatch, 0),
    maxDistanceDelta: Math.max(...runs.map((r) => r.maxDistanceDelta)),
  };
  results.picking.push(entry);
  console.log(
    `  · ${entry.triangles.toLocaleString()} 面 × ${entry.rays} 条射线：BVH ${entry.bvhUsPerRay} µs/条 → 暴力 ${entry.bruteUsPerRay} µs/条（${entry.speedup}×）· 命中 ${entry.hits} · 落空不一致 ${entry.presenceMismatch}`,
  );
}
// 场景跑完后恢复成基准用的那个模型，方便后续手工调试
await measureLoad();

console.log(`\n6) 阻塞对照：同一减面任务放主线程 vs Worker`);
// 这组对照比的不是"谁更快"——两条路径跑同一份 QEM，耗时应当接近；
// 比的是任务期间界面还能不能响应，信号是 rAF 间隔（见 core/perf/frameJank）。
//
// 必须先固定渲染状态：软件渲染下渲染线程会和 Worker 抢 CPU，
// 按需渲染关闭时 Worker 反而比主线程慢一倍以上（主线程冻结时没人渲染，算法独占 CPU）。
// 因此主测量固定"按需渲染开 + LOD 关"，另外单独记一组"每帧重画"作为现象说明。
const BLOCK_CASES = [
  { triangles: 50000, ratio: 0.5 },
  { triangles: 200000, ratio: 0.5 },
];
results.blocking = [];
for (const item of BLOCK_CASES) {
  const load = await measureLoad(item.triangles);
  // 预热并丢弃：首次调用要付出 JIT 编译与 Worker 启动的代价，
  // 不丢掉的话第一条路径会背这个锅
  for (const mode of ['worker', 'sync']) {
    await page.evaluate(
      ([id, ratio, m]) => window.__med3d.benchmarkBlocking(id, ratio, m),
      [load.id, item.ratio, mode],
    );
  }

  const entry = { triangles: load.triangles, ratio: item.ratio };
  for (const onDemand of [true, false]) {
    const key = onDemand ? 'idle' : 'always';
    for (const mode of ['worker', 'sync']) {
      const runs = [];
      for (let i = 0; i < ROUNDS; i++) {
        // 每轮都重新固定状态并等预热期过去，避免上一轮的任务尾迹污染基线
        await page.evaluate((od) => {
          const api = window.__med3d;
          const id = api.bridge.models.list()[0]?.id;
          if (id) api.bridge.setLodEnabled(id, false);
          api.bridge.setRenderOnDemand(od);
        }, onDemand);
        await page.waitForTimeout(1200);
        runs.push(
          await page.evaluate(
            ([id, ratio, m]) => window.__med3d.benchmarkBlocking(id, ratio, m),
            [load.id, item.ratio, mode],
          ),
        );
      }
      entry[`${key}_${mode}`] = {
        taskMs: round(median(runs.map((r) => r.taskMs)), 1),
        framesDuringTask: median(runs.map((r) => r.framesDuringTask)),
        progressCalls: median(runs.map((r) => r.progressCalls)),
        baselineMedianMs: round(median(runs.map((r) => r.baseline.medianGapMs)), 1),
        thresholdMs: round(median(runs.map((r) => r.thresholdMs)), 1),
        maxGapMs: round(median(runs.map((r) => r.jank.maxGapMs)), 1),
        worstStallMs: round(median(runs.map((r) => r.jank.worstStallMs)), 1),
        longFrames: median(runs.map((r) => r.jank.longFrames)),
        stallRatio: round(median(runs.map((r) => r.stallRatio)), 3),
        frozen: runs.every((r) => r.frozen),
        afterTriangles: runs[0].after.triangles,
      };
    }
  }
  // 两条路径必须产出同一份结果，否则"阻塞时长"不可比
  entry.consistent =
    entry.idle_worker.afterTriangles === entry.idle_sync.afterTriangles &&
    entry.always_worker.afterTriangles === entry.always_sync.afterTriangles;
  results.blocking.push(entry);
  console.log(
    `  · ${entry.triangles.toLocaleString()} 面（按需渲染开）：Worker 卡顿 ${entry.idle_worker.worstStallMs} ms（期间 ${entry.idle_worker.framesDuringTask} 帧）· 主线程卡顿 ${entry.idle_sync.worstStallMs} ms（期间 ${entry.idle_sync.framesDuringTask} 帧${entry.idle_sync.frozen ? '，完全冻结' : ''}）`,
  );
  console.log(
    `    每帧重画时：Worker 任务 ${entry.always_worker.taskMs} ms vs 主线程 ${entry.always_sync.taskMs} ms（渲染线程与 Worker 抢 CPU）`,
  );
}
// 场景跑完后恢复成基准用的那个模型，方便后续手工调试
await measureLoad();

// 场景跑完后恢复成基准用的那个模型，方便后续手工调试
await measureLoad();

// 收尾：恢复默认开关，避免影响后续手工调试
await page.evaluate(() => {
  const api = window.__med3d;
  const id = api.bridge.models.list()[0]?.id;
  if (id) api.bridge.setLodEnabled(id, false);
  api.bridge.setRenderOnDemand(true);
});

results.errors = errors;
results.generatedAt = new Date().toISOString();

writeFileSync(OUT_JSON, `${JSON.stringify(results, null, 2)}\n`, 'utf8');
writeFileSync(OUT_MD, renderMarkdown(results), 'utf8');

console.log(`\n已写入 ${OUT_JSON} 与 ${OUT_MD}`);
console.log(errors.length ? `运行时错误：\n${errors.join('\n')}` : '运行时错误：无');

await browser.close();

/* ---------- 报告渲染 ---------- */

function renderMarkdown(data) {
  const { environment: env, load, lodBuild, idle, orbit, picking, blocking } = data;
  const software = /swiftshader|llvmpipe|software/i.test(env.gpuRenderer);
  const lines = [];

  lines.push('# 性能报告（实测）');
  lines.push('');
  lines.push(`> 生成时间：${data.generatedAt}`);
  lines.push(`> 生成方式：\`node scripts/benchmark.mjs\`（无头浏览器，固定脚本，三轮取中位数）`);
  lines.push('> **本报告只写实测值**。没有测到的项目一律列在最后一节，不写"预期"。');
  lines.push('');
  lines.push('## 1. 运行环境');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('| --- | --- |');
  lines.push(`| GPU 渲染器 | \`${env.gpuRenderer}\` |`);
  lines.push(`| GPU 厂商 | \`${env.gpuVendor}\` |`);
  lines.push(`| 视口 | ${env.viewport}（像素比 ${env.pixelRatio}） |`);
  lines.push(`| 逻辑核心 | ${env.hardwareConcurrency ?? '未知'} |`);
  lines.push(`| 设备内存 | ${env.deviceMemoryGB === null ? '未知' : env.deviceMemoryGB + ' GB'} |`);
  lines.push(`| User Agent | \`${env.userAgent}\` |`);
  lines.push('');
  if (software) {
    lines.push(
      '> ⚠️ 本次运行在**软件渲染**（SwiftShader）下完成：GPU 负载全部由 CPU 承担。' +
        '因此绝对帧率不能代表真实显卡上的表现，**只有同一环境下的前后对照才有意义**。' +
        '这也是本报告刻意把"优化前 / 优化后"成对列出的原因。',
    );
    lines.push('');
  }
  lines.push(`配置：模型 ${data.config.triangles.toLocaleString()} 面 · ${data.config.rounds} 轮取中位数 · 静止窗口 ${data.config.idleMs / 1000} s · 交互窗口 ${data.config.orbitMs / 1000} s`);
  lines.push('');

  lines.push('## 2. 加载与 BVH 构建');
  lines.push('');
  lines.push('| 指标 | 中位数 |');
  lines.push('| --- | --- |');
  lines.push(`| 三角面 | ${load.triangles.toLocaleString()} |`);
  lines.push(`| 程序化生成顶点 | ${load.generateMs} ms |`);
  lines.push(`| 加入工作台（几何 + 法线 + 统计 + BVH） | ${load.addMs} ms |`);
  lines.push(`| 其中 BVH 构建 | ${load.bvhMs} ms |`);
  lines.push(`| 从调用到下一个渲染帧上屏 | ${load.firstFrameMs} ms |`);
  lines.push('');
  lines.push('说明：`addMs` 包含 BVH 构建，是主线程同步耗时；这就是高面数模型导入时会"卡一下"的来源。');
  lines.push('');
  if (data.load500k) {
    lines.push(`### ${data.load500k.triangles.toLocaleString()} 面`);
    lines.push('');
    lines.push('| 指标 | 中位数 |');
    lines.push('| --- | --- |');
    lines.push(`| 程序化生成顶点 | ${data.load500k.generateMs} ms |`);
    lines.push(`| 加入工作台（几何 + 法线 + 统计 + BVH） | ${data.load500k.addMs} ms |`);
    lines.push(`| 其中 BVH 构建 | ${data.load500k.bvhMs} ms |`);
    lines.push(`| 从调用到下一个渲染帧上屏 | ${data.load500k.firstFrameMs} ms |`);
    lines.push('');
  }

  lines.push('## 3. LOD 档位生成');
  lines.push('');
  lines.push('| 档位 | 三角面 | 减面耗时 |');
  lines.push('| --- | --- | --- |');
  lines.push(`| 原始 | ${load.triangles.toLocaleString()} | — |`);
  for (const level of lodBuild.levels) {
    lines.push(`| ${Math.round(level.ratio * 100)}% | ${level.triangles.toLocaleString()} | ${level.ms} ms |`);
  }
  lines.push('');
  lines.push(`合计 ${lodBuild.totalMs} ms（端到端 ${lodBuild.wallMs} ms），执行位置：${lodBuild.mode === 'worker' ? 'Worker 线程' : '主线程（Worker 不可用）'}。`);
  lines.push('');

  lines.push('## 4. 按需渲染：静止 5 秒');
  lines.push('');
  lines.push('| 策略 | 已渲染帧 | 跳过帧 |');
  lines.push('| --- | --- | --- |');
  lines.push(`| 按需渲染（默认） | ${idle.onDemand.rendered} | ${idle.onDemand.skipped} |`);
  lines.push(`| 每帧重画（优化前） | ${idle.always.rendered} | ${idle.always.skipped} |`);
  lines.push('');
  const saved = idle.always.rendered - idle.onDemand.rendered;
  if (idle.always.rendered > 0) {
    lines.push(
      `静止 ${data.config.idleMs / 1000} s 内少提交 ${saved} 次绘制（${round((saved / idle.always.rendered) * 100, 1)}%）。` +
        '被跳过的帧没有任何 draw call，GPU 负载为 0。',
    );
    lines.push('');
  }

  lines.push('## 5. 轨道交互：LOD 关 / 开');
  lines.push('');
  lines.push('| 视角 | LOD | 帧数 | 平均 FPS | 1% low | 帧间隔 P95 | 渲染三角面 | Draw call |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const entry of orbit) {
    for (const [label, row] of [
      ['关', entry.lodOff],
      ['开', entry.lodOn],
    ]) {
      const enough = row.frames >= 30;
      lines.push(
        `| ${entry.label} | ${label} | ${row.frames}${enough ? '' : ' ⚠️'} | ${row.avgFps} | ${row.low1Fps} | ${row.p95Ms} ms | ${row.renderedTriangles.toLocaleString()} | ${row.drawCalls} |`,
      );
    }
  }
  lines.push('');
  lines.push('⚠️ 表示该格样本不足 30 帧，P95 / 1% low 的统计意义有限（软件渲染下常见）。');
  lines.push('');
  lines.push('帧间隔取自 `Viewer.frameLog`，是**未钳制**的真实 rAF 间隔（动画用的 delta 会被钳到 250 ms，统计不能用钳制后的值）。');
  lines.push('');
  lines.push('档位切换规则见 `src/core/mesh/lod.ts`：按"相机到包围球表面的距离 ÷ 包围球半径"在 8 / 16 两个阈值上切档，并带 12% 滞回。');
  lines.push('');

  lines.push('## 6. 拾取：BVH vs 暴力线性扫描');
  lines.push('');
  lines.push('| 三角面 | 射线数 | BVH | 暴力 | 加速比 | 命中 | 落空不一致 | 下标不一致 | 最大距离差 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const entry of data.picking ?? []) {
    lines.push(
      `| ${entry.triangles.toLocaleString()} | ${entry.rays} | ${entry.bvhUsPerRay} µs/条 | ${entry.bruteUsPerRay} µs/条 | ${entry.speedup}× | ${entry.hits} | ${entry.presenceMismatch} | ${entry.indexMismatch} | ${entry.maxDistanceDelta} mm |`,
    );
  }
  lines.push('');
  lines.push('两条路径用**同一批确定性射线**、同一份全分辨率几何、同一种背面剔除（FrontSide），见 `src/engine/picking/PickBenchmark.ts`。');
  lines.push('');
  lines.push('"落空不一致"必须为 0：一边命中一边落空说明两条路径的求交判定不同，加速再快也没有意义。');
  lines.push('"下标不一致"是并列命中（射线正好压在边或顶点上），此时两边距离必须相等；单测里对此有断言。');
  lines.push('');

  lines.push('## 7. 阻塞对照：主线程 vs Worker');
  lines.push('');
  lines.push('同一份 QEM 减面任务、同一份输入、同一个 ratio，两条路径各跑一遍。**任务耗时接近，差别在界面能不能响应。**');
  lines.push('');
  lines.push('### 主测量：按需渲染开（界面空闲）');
  lines.push('');
  lines.push('| 三角面 | 路径 | 任务耗时 | 任务期间 rAF 帧数 | 最长连续卡顿 | 最长单帧间隔 | 基线帧间隔 | 卡顿阈值 | 完全冻结 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const entry of data.blocking ?? []) {
    for (const mode of ['worker', 'sync']) {
      const r = entry[`idle_${mode}`];
      lines.push(
        `| ${entry.triangles.toLocaleString()} | ${mode === 'worker' ? 'Worker' : '主线程'} | ${r.taskMs} ms | ${r.framesDuringTask} | ${r.worstStallMs} ms | ${r.maxGapMs} ms | ${r.baselineMedianMs} ms | ${r.thresholdMs} ms | ${r.frozen ? '是' : '否'} |`,
      );
    }
  }
  lines.push('');
  lines.push('### 现象：每帧重画时 Worker 反而更慢');
  lines.push('');
  lines.push('| 三角面 | Worker 任务耗时 | 主线程任务耗时 | Worker 期间帧数 | 主线程最长卡顿 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const entry of data.blocking ?? []) {
    lines.push(
      `| ${entry.triangles.toLocaleString()} | ${entry.always_worker.taskMs} ms | ${entry.always_sync.taskMs} ms | ${entry.always_worker.framesDuringTask} | ${entry.always_sync.worstStallMs} ms |`,
    );
  }
  lines.push('');
  lines.push('软件渲染下这个结果不违反直觉：主线程被占住时**没有任何帧被渲染**，算法独占 CPU；');
  lines.push('而 Worker 执行时渲染线程仍在跑 20 万面的光栅化，和 Worker 抢同一批核心。');
  lines.push('真实显卡上渲染开销在 GPU 上，不会出现这种倒挂——但这正是必须显式固定渲染状态再测量的原因。');
  lines.push('');
  lines.push('口径（`src/core/perf/frameJank.ts` / `src/engine/perf/BlockingBenchmark.ts`）：');
  lines.push('');
  lines.push('- **卡顿阈值由基线推出**，取 `max(50 ms, 基线帧间隔中位数 × 2)`。写死 50 ms 在软件渲染下会把每一帧都判成卡顿（空闲帧间隔本身 200–370 ms），"连续卡顿"会退化成整个窗口长度；');
  lines.push('- "最长连续卡顿"会把被流畅帧隔开的长间隔**合并**，因为用户感受到的是连续冻结；');
  lines.push('- 统计窗口只含任务区间：任务前跑 8 帧建立基线，任务后跑 3 帧收尾——跨任务的那个长间隔是在恢复后的第一帧才被记录的，所以右边界必须等那一帧；');
  lines.push('- 主线程路径是**故意**让它冻住界面的：这是对照组的定义。生产路径只有在 Worker 不可用时才退回它。');
  lines.push('');
  lines.push('两条路径产出的三角面数一致：' + ((data.blocking ?? []).every((e) => e.consistent) ? '是' : '**否，对照无效**'));
  lines.push('');

  lines.push('## 8. 内存与显存计数');
  lines.push('');
  lines.push('| 视角 | 几何体 | 纹理 | JS 堆 |');
  lines.push('| --- | --- | --- | --- |');
  for (const entry of orbit) {
    lines.push(
      `| ${entry.label}（LOD 开） | ${entry.lodOn.geometries} | ${entry.lodOn.textures} | ${entry.lodOn.heapMB === null ? '不可用' : entry.lodOn.heapMB + ' MB'} |`,
    );
  }
  lines.push('');
  lines.push('几何体计数含 LOD 档位（每档一份顶点/索引缓冲）；档位不建 BVH，因此不占 BVH 内存。');
  lines.push('');
  lines.push('加载/卸载的泄漏回归不在本脚本里：见 `npm run leak`（`benchmark/leak-results.json`），它额外统计驱动视角的 GL 存活对象。');
  lines.push('');

  lines.push('## 9. 本报告没有覆盖的内容');
  lines.push('');
  lines.push('- **真实 GPU 上的绝对帧率**：本次是软件渲染，见第 1 节说明。');
  lines.push('- **多模型 / 多器械场景**：只测了单模型，instancing 与合并几何未实现。');
  lines.push('- **移动端**：项目首版只面向桌面，未测。');
  lines.push('- **纹理显存**：项目目前几乎不用纹理（只有色带 LUT 与 G-buffer），`renderer.info.memory.textures` 只能反映数量，不能反映字节数。');
  lines.push('- **长时泄漏**：10 轮加载/卸载回归由独立脚本覆盖（`npm run leak` → `benchmark/leak-results.json`，三层计数逐轮回到基线）；没有做小时级 soak 测试。');
  lines.push('- **Worker 传输开销的拆解**：第 7 节的 Worker 任务耗时包含 `postMessage` 的结构化克隆，但没有单独把克隆耗时拆出来量。');
  lines.push('');
  lines.push(`运行时错误：${data.errors.length === 0 ? '无' : data.errors.length + ' 条，见 results.json'}`);
  lines.push('');

  return lines.join('\n');
}
