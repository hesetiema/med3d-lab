<template>
  <div class="perf-panel">
    <div class="fps">
      <div class="fps__value mono" :class="fpsClass">{{ scene.stats.fps }}</div>
      <div class="fps__meta">
        <span>FPS</span>
        <span class="fps__low mono">1% low {{ scene.stats.fpsLow }}</span>
      </div>
      <div class="fps__state" :class="scene.stats.idle ? 'state--idle' : 'state--live'">
        {{ scene.stats.idle ? '空闲 · 未提交绘制' : '渲染中' }}
      </div>
      <div class="spark">
        <span
          v-for="(value, i) in history"
          :key="i"
          class="spark__bar"
          :style="{ height: barHeight(value) }"
        />
      </div>
    </div>

    <div class="rows">
      <div class="row"><span>帧间隔</span><b class="mono">{{ scene.stats.frameMs }} ms</b></div>
      <div class="row"><span>Draw calls</span><b class="mono">{{ scene.stats.drawCalls }}</b></div>
      <div class="row"><span>渲染三角面</span><b class="mono">{{ fmt(scene.stats.triangles) }}</b></div>
      <div class="row"><span>几何体</span><b class="mono">{{ scene.stats.geometries }}</b></div>
      <div class="row"><span>纹理</span><b class="mono">{{ scene.stats.textures }}</b></div>
      <div class="row">
        <span>JS 堆</span>
        <b class="mono">{{ scene.stats.heapMB === null ? '不可用' : scene.stats.heapMB + ' MB' }}</b>
      </div>
      <div class="row">
        <span>已渲染 / 已跳过帧</span>
        <b class="mono">{{ fmt(scene.stats.renderedFrames) }} / {{ fmt(scene.stats.skippedFrames) }}</b>
      </div>
    </div>

    <!-- 按需渲染 -->
    <div class="block">
      <div class="block__head">
        <span>按需渲染</span>
        <input type="checkbox" :checked="perf.renderOnDemand" @change="onDemandChange" />
      </div>
      <p class="hint">
        无交互且无动画时不提交 draw call。医疗软件大量时间是"静态看片"，
        这一项把空闲时的 GPU 负载降到 0；关掉它可以对照优化前的行为。
      </p>
    </div>

    <!-- LOD -->
    <div class="block">
      <div class="block__head">
        <span>LOD（QEM 档位）</span>
        <input
          type="checkbox"
          :checked="perf.lodEnabled"
          :disabled="!hasLevels"
          @change="onLodToggle"
        />
      </div>

      <p v-if="!model" class="hint">未选择模型。</p>
      <template v-else>
        <div class="actions">
          <button class="btn btn--sm" :disabled="perf.lodBuilding" @click="build">
            {{ hasLevels ? '重新生成档位' : '生成档位（50% / 25%）' }}
          </button>
          <button v-if="hasLevels" class="btn btn--sm btn--ghost" :disabled="perf.lodBuilding" @click="clear">
            清除
          </button>
        </div>

        <div v-if="perf.lodBuilding" class="progress">
          <div class="progress__bar" :style="{ width: Math.round(perf.lodProgress * 100) + '%' }" />
        </div>
        <p v-if="perf.lodError" class="hint warn">生成失败：{{ perf.lodError }}</p>

        <div v-if="hasLevels" class="levels">
          <div
            v-for="(level, index) in model.lod.levels"
            :key="index"
            class="level"
            :class="{ 'level--active': index === model.lod.active }"
          >
            <span>{{ index === 0 ? '原始' : Math.round(level.ratio * 100) + '%' }}</span>
            <span class="mono">{{ fmt(level.triangles) }} 面</span>
          </div>
        </div>

        <p v-if="model.lod.suspended" class="hint warn">{{ model.lod.suspended }}</p>
        <p v-for="line in perf.lodLog" :key="line" class="hint mono">{{ line }}</p>
      </template>

      <p class="hint">
        档位只用于显示：拾取、截面、布尔、曲率/厚度始终走全分辨率，
        所以"屏幕上看到的"与"量出来的"不会因为减面而分叉。
      </p>
    </div>

    <div class="block">
      <div class="block__head">
        <span>WGSL Compute 加速对照（Taubin 10 轮）</span>
        <button class="btn btn--sm" :disabled="gpuBusy" @click="runGpuBench">
          {{ gpuBusy ? '运行中…' : '运行对照' }}
        </button>
      </div>
      <div v-if="gpuReport" class="gpu-report mono">
        <div class="row">
          <span>输入规模</span>
          <b>{{ fmt(gpuReport.triangles) }} 面 / {{ fmt(gpuReport.vertices) }} 点</b>
        </div>
        <div class="row">
          <span>主线程 TS</span>
          <b>{{ gpuReport.cpuMs.toFixed(1) }} ms</b>
        </div>
        <div class="row">
          <span>Worker（{{ gpuReport.workerMode === 'worker' ? '离主线程' : '降级' }}）</span>
          <b>{{ gpuReport.workerMs.toFixed(1) }} ms</b>
        </div>
        <template v-if="gpuReport.webgpuAvailable && gpuReport.gpuMs !== null">
          <div class="row">
            <span>WebGPU WGSL（纯 GPU）</span>
            <b>{{ gpuReport.gpuMs.toFixed(1) }} ms（{{ (gpuReport.cpuMs / Math.max(gpuReport.gpuMs, 0.1)).toFixed(1) }}×）</b>
          </div>
          <div class="row">
            <span>WebGPU 端到端（含 CSR）</span>
            <b>{{ gpuReport.gpuTotalMs?.toFixed(1) }} ms</b>
          </div>
          <div class="row">
            <span>GPU vs CPU 最大偏差</span>
            <b>{{ gpuReport.maxDiffMm?.toExponential(2) }} mm</b>
          </div>
          <p class="note">{{ gpuReport.adapterLabel }}</p>
        </template>
        <p v-else class="note">{{ gpuReport.adapterLabel }}（已自动保留 TS/Worker 兜底）</p>
      </div>
    </div>

    <p class="note">
      数据取自 <code>renderer.info</code>，每 500 ms 聚合。几何体/纹理计数在删除模型后应回落，
      用于 PERF-005 的泄漏回归。
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { getEngine } from '@/app/engineBridge';
import { useSceneStore } from '@/stores/useSceneStore';
import { usePerfStore } from '@/stores/usePerfStore';

const scene = useSceneStore();
const perf = usePerfStore();
const history = ref<number[]>([]);
const gpuBusy = ref(false);
const gpuReport = ref<Awaited<ReturnType<ReturnType<typeof getEngine>['benchmarkWebGpuSmooth']>> | null>(
  null,
);

const model = computed(() => scene.selected);
const hasLevels = computed(() => (model.value?.lod.levels.length ?? 1) > 1);

watch(
  () => scene.stats.fps,
  (fps) => {
    history.value = [...history.value, fps].slice(-36);
  },
);

const maxFps = computed(() => Math.max(60, ...history.value));

const fpsClass = computed(() => {
  const fps = scene.stats.fps;
  if (fps >= 55) return 'fps--good';
  if (fps >= 30) return 'fps--warn';
  return 'fps--bad';
});

function barHeight(value: number): string {
  const ratio = Math.min(1, value / maxFps.value);
  return `${Math.max(4, ratio * 100)}%`;
}

function fmt(value: number): string {
  return value.toLocaleString();
}

function onDemandChange(event: Event): void {
  getEngine().setRenderOnDemand((event.target as HTMLInputElement).checked);
}

function onLodToggle(event: Event): void {
  perf.lodEnabled = (event.target as HTMLInputElement).checked;
  const target = model.value;
  if (target) getEngine().setLodEnabled(target.id, perf.lodEnabled);
}

async function build(): Promise<void> {
  const target = model.value;
  if (!target) return;
  try {
    await getEngine().buildLod(target.id);
  } catch {
    // 错误信息已经写进 perf.lodError，面板会显示
  }
}

function clear(): void {
  const target = model.value;
  if (!target) return;
  perf.lodEnabled = false;
  perf.setLodLog([]);
  getEngine().clearLod(target.id);
}

async function runGpuBench(): Promise<void> {
  if (gpuBusy.value) return;
  gpuBusy.value = true;
  try {
    gpuReport.value = await getEngine().benchmarkWebGpuSmooth(10);
  } finally {
    gpuBusy.value = false;
  }
}
</script>

<style scoped>
.perf-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fps {
  display: grid;
  grid-template-columns: auto 1fr;
  align-items: center;
  gap: 2px 9px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.fps__value {
  font-size: 26px;
  line-height: 1;
  font-weight: 600;
}
.fps--good {
  color: var(--accent);
}
.fps--warn {
  color: var(--warn);
}
.fps--bad {
  color: var(--danger);
}
.fps__meta {
  display: flex;
  flex-direction: column;
  font-size: 9.5px;
  color: var(--text-2);
  letter-spacing: 0.1em;
}
.fps__low {
  color: var(--text-1);
  letter-spacing: 0;
}
.fps__state {
  grid-column: 1 / -1;
  margin-top: 4px;
  font-size: 10px;
  letter-spacing: 0.04em;
}
.state--live {
  color: var(--text-2);
}
.state--idle {
  color: var(--accent);
}
.spark {
  grid-column: 1 / -1;
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: 26px;
  margin-top: 6px;
}
.spark__bar {
  flex: 1;
  min-width: 2px;
  border-radius: 1px 1px 0 0;
  background: linear-gradient(to top, rgba(55, 224, 200, 0.25), var(--accent));
  transition: height 0.18s ease;
}
.rows {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.row {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-2);
}
.row b {
  color: var(--text-0);
  font-weight: 500;
}
.block {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.block__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-0);
}
.actions {
  display: flex;
  gap: 6px;
}
.actions .btn {
  flex: 1;
  justify-content: center;
}
.progress {
  height: 4px;
  border-radius: 2px;
  background: var(--bg-3);
  overflow: hidden;
}
.progress__bar {
  height: 100%;
  background: var(--accent);
  transition: width 0.15s linear;
}
.levels {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.level {
  display: flex;
  justify-content: space-between;
  padding: 2px 5px;
  border-radius: 2px;
  font-size: 10.5px;
  color: var(--text-2);
}
.level--active {
  color: var(--text-0);
  background: var(--bg-3);
}
.hint {
  margin: 0;
  font-size: 10px;
  line-height: 1.6;
  color: var(--text-2);
}
.warn {
  color: var(--warn);
}
.note {
  margin: 0;
  font-size: 10px;
  line-height: 1.65;
  color: var(--text-2);
}
code {
  padding: 0 3px;
  font-family: var(--font-mono);
  font-size: 9.5px;
  color: var(--text-1);
  background: var(--bg-3);
  border-radius: 2px;
}
</style>
