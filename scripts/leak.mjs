/**
 * 加载 / 卸载泄漏回归（PERF-005，开发期使用，不进入生产构建）。
 *
 * 用法：先 `npm run dev`，再执行 `node scripts/leak.mjs`
 *      可选环境变量：APP_URL、LEAK_CYCLES（默认 10）、LEAK_TRIANGLES（默认 60000）
 *
 * 一轮 = 加载 → 真实使用（半透明双 pass / 曲率伪彩 / LOD 档位 / 剖切截面 /
 * stencil 封口 / 原地替换几何）→ 卸载，全部走 bridge 的真实代码路径，
 * 见 `src/app/leakHarness.ts`。
 *
 * 断言分两类，缺一不可：
 * 1. **卸载后回到基线**（geometries / textures / programs / GL 存活对象 /
 *    场景对象数 / DOM 节点数）——这是"没有泄漏"；
 * 2. **峰值高于基线**（geometries、GL buffer）——这是"这一轮真的分配过资源"，
 *    否则第 1 类断言就是空跑。
 *
 * 另用 CDP 强制 GC 后读 JS 堆，作为"three 记账之外的 JS 侧引用"佐证；
 * 堆有 GC 抖动，只做宽松阈值 + 报告实测值，不做逐轮相等断言。
 *
 * 输出：benchmark/leak-results.json（原始数据）与终端表格。
 */
import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';

const URL = process.env.APP_URL ?? 'http://127.0.0.1:5173/';
const CYCLES = Number(process.env.LEAK_CYCLES ?? 10);
const TRIANGLES = Number(process.env.LEAK_TRIANGLES ?? 60000);
const OUT_JSON = 'benchmark/leak-results.json';
/** 强制 GC 后堆增长上限：低于它算抖动，超过它说明有 JS 侧引用在累积 */
const HEAP_GROWTH_LIMIT_MB = 8;

mkdirSync('benchmark', { recursive: true });

const failures = [];
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(`${label} ${detail}`);
    console.log(`  ✗ ${label} ${detail}`);
  }
}

const browser = await chromium.launch({
  channel: 'msedge',
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
const cdp = await page.context().newCDPSession(page);
await cdp.send('HeapProfiler.enable');

const errors = [];
page.on('console', (msg) => {
  if (msg.type() === 'error') errors.push(`[console] ${msg.text()}`);
});
page.on('pageerror', (err) => errors.push(`[pageerror] ${err.message}`));

await page.goto(URL, { waitUntil: 'load' });
await page.waitForFunction(() => Boolean(window.__med3d?.bridge), { timeout: 30000 });
await page.waitForTimeout(2500);

/** 强制 GC 后读堆（MB）。CDP 的 Runtime.getHeapUsage 不受 performance.memory 的量化影响 */
async function readHeapMB() {
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  return Number((usedSize / 1024 / 1024).toFixed(2));
}

/**
 * 帧间隔柱状图的条数。
 *
 * `PerfPanel` 用 `history.slice(-36)` 维护一个 36 格滚动窗口，统计每 500 ms
 * tick 一次就会多一根柱子——它随**时间**增长，与加载/卸载无关。
 * 所以 DOM 断言必须把它单独扣出来，并额外断言它有上限（是滚动窗口，不是累积）。
 */
const readSparkBars = () =>
  page.evaluate(() => document.querySelectorAll('.spark__bar').length);

const environment = await page.evaluate(() => {
  const v = window.__med3d.bridge.viewer;
  const gl = v.renderer.getContext();
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    userAgent: navigator.userAgent,
    gpuRenderer: debug ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)) : 'unknown',
    viewport: `${window.innerWidth} × ${window.innerHeight}`,
    pixelRatio: v.renderer.getPixelRatio(),
  };
});

console.log('环境：', environment.gpuRenderer, '·', environment.viewport);
console.log(`配置：${CYCLES} 轮 × ${TRIANGLES.toLocaleString()} 面`);

await page.evaluate(() => window.__med3d.leakProbeInstall());

/** 空场景基线：预热前先读一次，确认起点是干净的 */
const coldBaseline = await page.evaluate(() => window.__med3d.leakSnapshot());

console.log('\n0) 预热（丢弃）：JIT、Worker 启动、色带 LUT 缓存都在第一轮付账');
const warmup = await page.evaluate(
  (triangles) => window.__med3d.leakCycle({ triangles, decimate: true }),
  TRIANGLES,
);
await page.waitForTimeout(500);
const baseline = await page.evaluate(() => window.__med3d.leakSnapshot());
const baselineSparkBars = await readSparkBars();
const baselineHeap = await readHeapMB();
console.log(
  `  预热轮 ${warmup.ms} ms · 基线 geometries ${baseline.geometries} / textures ${baseline.textures} / programs ${baseline.programs} · 堆 ${baselineHeap} MB`,
);

const cycles = [];
for (let i = 1; i <= CYCLES; i++) {
  const result = await page.evaluate(
    (triangles) => window.__med3d.leakCycle({ triangles, decimate: true }),
    TRIANGLES,
  );
  await page.waitForTimeout(300);
  const heapMB = await readHeapMB();
  const sparkBars = await readSparkBars();
  cycles.push({ index: i, ...result, heapMB, sparkBars });
  const gl = result.after.glLive;
  console.log(
    `  第 ${String(i).padStart(2, ' ')} 轮 ${String(result.ms).padStart(7, ' ')} ms · 峰值 geo ${result.peak.geometries} → 卸载后 ${result.after.geometries} · GL buffer ${result.peak.glLive?.buffer} → ${gl?.buffer} · 堆 ${heapMB} MB`,
  );
}

await page.evaluate(() => window.__med3d.leakProbeRestore());

/* ---------- 断言 ---------- */

console.log('\n1) 每一轮都真的跑到了要测的路径');
const exercisedAll = cycles.every(
  (c) =>
    c.exercised.transparent &&
    c.exercised.analysis &&
    c.exercised.lod &&
    c.exercised.clipping &&
    c.exercised.stencil &&
    c.exercised.decimate,
);
check(
  '每轮都覆盖：半透明双 pass / 曲率伪彩 / LOD / 剖切截面 / stencil 封口 / 原地替换几何',
  exercisedAll,
  JSON.stringify(cycles[0]?.exercised ?? {}),
);
check(
  '每轮都生成了 3 个 LOD 档位（含原始档）',
  cycles.every((c) => c.lodLevels === 3),
  `${cycles.map((c) => c.lodLevels).join(',')}`,
);
check(
  '每轮都写入了标量场',
  cycles.every((c) => c.scalarFields >= 1),
  `${cycles.map((c) => c.scalarFields).join(',')}`,
);

console.log('\n2) 峰值高于基线（证明探针确实看到了分配）');
check(
  '每轮峰值几何体数高于基线',
  cycles.every((c) => c.peak.geometries > baseline.geometries),
  `基线 ${baseline.geometries} · 峰值 ${cycles.map((c) => c.peak.geometries).join(',')}`,
);
check(
  '每轮峰值 GL buffer 数高于基线',
  cycles.every((c) => (c.peak.glLive?.buffer ?? 0) > (baseline.glLive?.buffer ?? 0)),
  `基线 ${baseline.glLive?.buffer} · 峰值 ${cycles.map((c) => c.peak.glLive?.buffer).join(',')}`,
);
check(
  '每轮峰值 GL program 数高于基线',
  cycles.every((c) => (c.peak.glLive?.program ?? 0) > (baseline.glLive?.program ?? 0)),
  `基线 ${baseline.glLive?.program} · 峰值 ${cycles.map((c) => c.peak.glLive?.program).join(',')}`,
);

console.log('\n3) 卸载后回到基线（这才是"没有泄漏"）');
const flat = (pick) => cycles.map(pick);
const allEqual = (values, expected) => values.every((v) => v === expected);

check(
  'geometries 逐轮等于基线',
  allEqual(flat((c) => c.after.geometries), baseline.geometries),
  `基线 ${baseline.geometries} · 实测 ${flat((c) => c.after.geometries).join(',')}`,
);
check(
  'textures 逐轮等于基线',
  allEqual(flat((c) => c.after.textures), baseline.textures),
  `基线 ${baseline.textures} · 实测 ${flat((c) => c.after.textures).join(',')}`,
);
check(
  'programs 逐轮等于基线',
  allEqual(flat((c) => c.after.programs), baseline.programs),
  `基线 ${baseline.programs} · 实测 ${flat((c) => c.after.programs).join(',')}`,
);

const glKinds = Object.keys(baseline.glLive ?? {});
for (const kind of glKinds) {
  const values = flat((c) => c.after.glLive?.[kind] ?? -1);
  check(
    `GL ${kind} 存活数逐轮等于基线`,
    allEqual(values, baseline.glLive[kind]),
    `基线 ${baseline.glLive[kind]} · 实测 ${values.join(',')}`,
  );
}

check(
  '场景对象数逐轮等于基线',
  allEqual(flat((c) => c.after.sceneObjects), baseline.sceneObjects),
  `基线 ${baseline.sceneObjects} · 实测 ${flat((c) => c.after.sceneObjects).join(',')}`,
);
check(
  'DOM 节点数（扣除帧间隔柱状图）逐轮等于基线',
  allEqual(
    flat((c) => c.after.domNodes - c.sparkBars),
    baseline.domNodes - baselineSparkBars,
  ),
  `基线 ${baseline.domNodes - baselineSparkBars} · 实测 ${flat((c) => c.after.domNodes - c.sparkBars).join(',')}`,
);
check(
  '帧间隔柱状图条数有上限（36 格滚动窗口，不是累积）',
  cycles.every((c) => c.sparkBars <= 36),
  flat((c) => c.sparkBars).join(','),
);
check(
  '标签层节点数逐轮等于基线',
  allEqual(flat((c) => c.after.labelNodes), baseline.labelNodes),
  `基线 ${baseline.labelNodes} · 实测 ${flat((c) => c.after.labelNodes).join(',')}`,
);
check(
  '卸载后模型树为空',
  cycles.every((c) => c.after.models === 0),
  flat((c) => c.after.models).join(','),
);

console.log('\n4) 创建 / 删除是否配平');
const lastTotals = cycles[cycles.length - 1]?.after.glTotals ?? {};
const firstTotals = cycles[0]?.after.glTotals ?? {};
const paired = glKinds.every(
  (kind) => (lastTotals[kind]?.created ?? 0) - (lastTotals[kind]?.deleted ?? 0) === baseline.glLive[kind],
);
check(
  '每类 GL 对象：累计创建 − 累计删除 = 基线存活数',
  paired,
  glKinds
    .map((k) => `${k} ${lastTotals[k]?.created ?? 0}/${lastTotals[k]?.deleted ?? 0}`)
    .join(' · '),
);
const createdPerCycle = (kind) =>
  ((lastTotals[kind]?.created ?? 0) - (firstTotals[kind]?.created ?? 0)) / Math.max(1, CYCLES - 1);
check(
  '每轮都在真实创建 GL buffer（不是零分配的空跑）',
  createdPerCycle('buffer') > 0,
  `约 ${createdPerCycle('buffer').toFixed(1)} 个/轮`,
);

console.log('\n5) JS 堆（强制 GC 后）');
const heaps = flat((c) => c.heapMB);
const heapGrowth = Number((heaps[heaps.length - 1] - heaps[0]).toFixed(2));
check(
  `首末轮堆增长 < ${HEAP_GROWTH_LIMIT_MB} MB`,
  heapGrowth < HEAP_GROWTH_LIMIT_MB,
  `${heaps[0]} → ${heaps[heaps.length - 1]} MB（Δ ${heapGrowth} MB）`,
);
check(
  '堆没有单调上升（后 5 轮均值不高于前 5 轮均值 + 2 MB）',
  (heaps.slice(-5).reduce((a, b) => a + b, 0) / 5) - (heaps.slice(0, 5).reduce((a, b) => a + b, 0) / 5) < 2,
  `前 5 轮 ${(heaps.slice(0, 5).reduce((a, b) => a + b, 0) / 5).toFixed(2)} MB · 后 5 轮 ${(heaps.slice(-5).reduce((a, b) => a + b, 0) / 5).toFixed(2)} MB`,
);

console.log('\n6) 运行时错误');
check('控制台无错误', errors.length === 0, errors.slice(0, 3).join(' | '));

/* ---------- 输出 ---------- */

const data = {
  generatedAt: new Date().toISOString(),
  environment,
  config: { cycles: CYCLES, triangles: TRIANGLES },
  coldBaseline,
  warmup: { ms: warmup.ms, exercised: warmup.exercised },
  baseline,
  baselineSparkBars,
  baselineHeapMB: baselineHeap,
  cycles,
  heapGrowthMB: heapGrowth,
  failures,
  errors,
};

writeFileSync(OUT_JSON, `${JSON.stringify(data, null, 2)}\n`);

console.log('');
console.log('| 轮 | 耗时 | 峰值 geo | 卸载后 geo | 峰值 GL buffer | 卸载后 GL buffer | 卸载后 programs | 堆 (MB) |');
console.log('| --- | --- | --- | --- | --- | --- | --- | --- |');
for (const c of cycles) {
  console.log(
    `| ${c.index} | ${c.ms} ms | ${c.peak.geometries} | ${c.after.geometries} | ${c.peak.glLive?.buffer} | ${c.after.glLive?.buffer} | ${c.after.programs} | ${c.heapMB} |`,
  );
}
console.log('');
console.log(`原始数据：${OUT_JSON}`);
console.log(failures.length ? `\n${failures.length} 项断言失败` : '\n全部断言通过');

await browser.close();
process.exit(failures.length ? 1 : 0);
