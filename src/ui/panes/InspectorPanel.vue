<template>
  <div v-if="model" class="inspector">
    <div class="head">
      <div class="head__name">{{ model.name }}</div>
      <div class="head__tags">
        <span class="chip">{{ model.format }}</span>
        <span class="chip" :class="model.stats.isClosed ? 'chip--ok' : 'chip--warn'">
          {{ model.stats.isClosed ? '闭合流形' : '非闭合' }}
        </span>
        <span class="chip">{{ model.source === 'sample' ? '内置' : '本地' }}</span>
      </div>
    </div>

    <dl class="grid">
      <div><dt>顶点</dt><dd class="mono">{{ model.stats.vertexCount.toLocaleString() }}</dd></div>
      <div><dt>三角面</dt><dd class="mono">{{ model.stats.triangleCount.toLocaleString() }}</dd></div>
      <div><dt>表面积</dt><dd class="mono">{{ fmt(model.stats.surfaceArea) }} mm²</dd></div>
      <div><dt>体积</dt><dd class="mono">{{ model.stats.volume === null ? '—' : `${fmt(model.stats.volume)} mm³` }}</dd></div>
    </dl>

    <div class="size mono">
      {{ model.stats.size.map((v) => v.toFixed(1)).join(' × ') }} mm
    </div>

    <div class="health">
      <span :class="{ bad: model.stats.openEdgeCount > 0 }">开放边 {{ model.stats.openEdgeCount }}</span>
      <span :class="{ bad: model.stats.nonManifoldEdgeCount > 0 }">非流形 {{ model.stats.nonManifoldEdgeCount }}</span>
      <span :class="{ bad: model.stats.degenerateTriangleCount > 0 }">退化 {{ model.stats.degenerateTriangleCount }}</span>
      <span :class="{ bad: model.stats.duplicateVertexCount > 0 }">重复点 {{ model.stats.duplicateVertexCount }}</span>
    </div>

    <div class="timing mono">
      解析 {{ model.parseMs.toFixed(1) }} ms · BVH {{ model.bvhMs.toFixed(1) }} ms
    </div>

    <div class="decimate">
      <div class="decimate__head">
        <span>拓扑修复与平滑</span>
        <span class="mono decimate__value">{{ opHint ?? '就绪' }}</span>
      </div>
      <div class="decimate__actions">
        <button class="btn btn--sm" :disabled="busy" @click="runRepair">一键修复</button>
        <button class="btn btn--sm" :disabled="busy" @click="runSmooth('taubin')">Taubin 平滑</button>
        <button class="btn btn--sm" :disabled="busy" @click="runSmooth('laplacian')">Laplacian</button>
      </div>
      <p v-if="opReport" class="decimate__result mono">{{ opReport }}</p>
    </div>

    <div v-if="model.stats.triangleCount >= 200" class="decimate">
      <div class="decimate__head">
        <span>网格简化（QEM）</span>
        <span class="mono decimate__value">
          {{ progress === null ? '边折叠' : `${Math.round(progress * 100)}%` }}
        </span>
      </div>
      <div class="decimate__actions">
        <button class="btn btn--sm" :disabled="busy" @click="run(0.75)">保留 75%</button>
        <button class="btn btn--sm" :disabled="busy" @click="run(0.5)">保留 50%</button>
        <button class="btn btn--sm" :disabled="busy" @click="run(0.25)">保留 25%</button>
      </div>
      <div v-if="busy" class="progress">
        <div class="progress__bar" :style="{ width: `${Math.round((progress ?? 0) * 100)}%` }" />
      </div>
      <p v-if="last" class="decimate__result mono">
        {{ last.before.toLocaleString() }} → {{ last.after.toLocaleString() }} 面 ·
        {{ last.ms.toFixed(0) }} ms
        <span v-if="last.volumeDelta !== null">
          · 体积 {{ last.volumeDelta > 0 ? '+' : '' }}{{ last.volumeDelta.toFixed(1) }}%
        </span>
      </p>
      <p class="decimate__hint">
        简化后自动重建 BVH，拾取、剖切与统计同步更新；体积变化用于判断是否已伤到形状。
      </p>
    </div>

    <div class="decimate">
      <div class="decimate__head">
        <span>3D 交互 Gizmo</span>
        <span class="mono decimate__value">{{ gizmo === 'off' ? '已关闭' : gizmo === 'translate' ? '平移' : '旋转' }}</span>
      </div>
      <div class="decimate__actions">
        <button class="btn btn--sm" :class="{ 'btn--primary': gizmo === 'off' }" @click="setGizmo('off')">关闭</button>
        <button class="btn btn--sm" :class="{ 'btn--primary': gizmo === 'translate' }" @click="setGizmo('translate')">平移</button>
        <button class="btn btn--sm" :class="{ 'btn--primary': gizmo === 'rotate' }" @click="setGizmo('rotate')">旋转</button>
      </div>
    </div>

    <SliderRow
      label="不透明度"
      :model-value="Math.round(model.opacity * 100)"
      :min="5"
      :max="100"
      unit="%"
      @update:model-value="(v) => setOpacity(v / 100)"
    />
    <SliderRow
      label="位移 X"
      :model-value="model.position[0]"
      :min="-120"
      :max="120"
      unit=" mm"
      @update:model-value="(v) => setTransform(v, model!.position[2], model!.rotationYDeg)"
    />
    <SliderRow
      label="位移 Z"
      :model-value="model.position[2]"
      :min="-120"
      :max="120"
      unit=" mm"
      @update:model-value="(v) => setTransform(model!.position[0], v, model!.rotationYDeg)"
    />
    <SliderRow
      label="绕 Y 旋转"
      :model-value="model.rotationYDeg"
      :min="-180"
      :max="180"
      unit="°"
      @update:model-value="(v) => setTransform(model!.position[0], model!.position[2], v)"
    />
  </div>

  <p v-else class="empty">未选择模型。在左侧模型树或视口中单击模型进行选择。</p>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import SliderRow from '@/ui/widgets/SliderRow.vue';
import { getEngine } from '@/app/engineBridge';
import { useSceneStore } from '@/stores/useSceneStore';

const scene = useSceneStore();
const model = computed(() => scene.selected);

/** 减面进度与上一次结果，只在当前模型内有效 */
const busy = ref(false);
const progress = ref<number | null>(null);
const last = ref<{ before: number; after: number; ms: number; volumeDelta: number | null } | null>(
  null,
);
const opHint = ref<string | null>(null);
const opReport = ref<string | null>(null);
const gizmo = ref<'off' | 'translate' | 'rotate'>('off');

function setGizmo(mode: 'off' | 'translate' | 'rotate'): void {
  gizmo.value = mode;
  getEngine().setGizmoMode(mode);
}

watch(
  () => model.value?.id,
  () => {
    last.value = null;
    progress.value = null;
    opHint.value = null;
    opReport.value = null;
  },
);

function fmt(value: number): string {
  // 医疗场景下读者关心量级，千分位比科学计数更易读
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
}

function setOpacity(value: number): void {
  if (model.value) getEngine().setOpacity(model.value.id, value);
}

function setTransform(x: number, z: number, rotationY: number): void {
  if (model.value) getEngine().setTransform(model.value.id, [x, 0, z], rotationY);
}

async function runRepair(): Promise<void> {
  const target = model.value;
  if (!target || busy.value) return;
  busy.value = true;
  try {
    const res = await getEngine().repairModelAsync(target.id);
    opHint.value = `${res.ms.toFixed(0)} ms (${res.mode === 'worker' ? 'Worker' : '同步'})`;
    opReport.value = `焊接 ${res.report.mergedVertices} · 退化 ${res.report.removedDegenerates} · 翻转 ${res.report.flippedTriangles} · 补洞 ${res.report.filledHoles} · 开放边 ${res.before.openEdges}→${res.after.openEdges}`;
    scene.setMessage({
      type: 'success',
      text: `拓扑修复完成：开放边 ${res.before.openEdges} → ${res.after.openEdges}（${res.ms.toFixed(0)} ms）`,
    });
  } catch (error) {
    scene.setMessage({ type: 'error', text: `修复失败：${(error as Error).message}` });
  } finally {
    busy.value = false;
  }
}

async function runSmooth(mode: 'laplacian' | 'taubin'): Promise<void> {
  const target = model.value;
  if (!target || busy.value) return;
  busy.value = true;
  const volBefore = target.stats.volume;
  try {
    const res = await getEngine().smoothModelAsync(target.id, mode, 5);
    const volAfter = res.summary.stats.volume;
    const volStr =
      volBefore !== null && volAfter !== null
        ? ` · 体积 ${(volAfter / volBefore - 1) * 100 >= 0 ? '+' : ''}${(((volAfter / volBefore) - 1) * 100).toFixed(2)}%`
        : '';
    opHint.value = `${mode === 'taubin' ? 'Taubin' : 'Laplacian'} · ${res.ms.toFixed(0)} ms (${res.execMode === 'worker' ? 'Worker' : '同步'})`;
    opReport.value = `最大位移 ${res.maxDisplacement.toFixed(3)} mm${volStr}`;
    scene.setMessage({
      type: 'success',
      text: `${mode === 'taubin' ? 'Taubin 保体积平滑' : 'Laplacian 平滑'}完成（${res.ms.toFixed(0)} ms）`,
    });
  } catch (error) {
    scene.setMessage({ type: 'error', text: `平滑失败：${(error as Error).message}` });
  } finally {
    busy.value = false;
  }
}

async function run(ratio: number): Promise<void> {
  const target = model.value;
  if (!target || busy.value) return;

  busy.value = true;
  progress.value = 0;
  const volumeBefore = target.stats.volume;
  try {
    const result = await getEngine().decimateModel(target.id, ratio, (value) => {
      progress.value = value;
    });
    const volumeAfter = result.summary.stats.volume;
    last.value = {
      before: result.before.triangles,
      after: result.after.triangles,
      ms: result.ms,
      volumeDelta:
        volumeBefore !== null && volumeAfter !== null ? (volumeAfter / volumeBefore - 1) * 100 : null,
    };

    scene.setMessage({
      type: 'success',
      text: `简化完成：${result.before.triangles.toLocaleString()} → ${result.after.triangles.toLocaleString()} 面 · ${result.ms.toFixed(0)} ms`,
    });
    scene.setImportLog([
      `网格简化：保留 ${Math.round(ratio * 100)}%（QEM 边折叠）`,
      `面数 ${result.before.triangles.toLocaleString()} → ${result.after.triangles.toLocaleString()} · 顶点 ${result.before.vertices.toLocaleString()} → ${result.after.vertices.toLocaleString()}`,
      `塌缩 ${result.collapses.toLocaleString()} 次 · 计算 ${result.ms.toFixed(0)} ms（${result.mode === 'worker' ? 'Worker 线程' : '主线程降级'}）`,
      `几何与 BVH 重建 ${result.applyMs.toFixed(0)} ms · BVH ${result.summary.bvhMs.toFixed(0)} ms · 开放边 ${result.summary.stats.openEdgeCount}`,
    ]);
  } catch (error) {
    scene.setMessage({ type: 'error', text: `简化失败：${(error as Error).message}` });
  } finally {
    busy.value = false;
    progress.value = null;
  }
}
</script>

<style scoped>
.inspector {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.head__name {
  font-size: 13px;
  color: var(--text-0);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.head__tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}
.grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 5px;
  margin: 0;
}
.grid > div {
  padding: 5px 7px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
dt {
  font-size: 10px;
  color: var(--text-2);
}
dd {
  margin: 0;
  font-size: 12px;
  color: var(--text-0);
}
.size {
  padding: 3px 0;
  font-size: 11px;
  color: var(--text-1);
  text-align: center;
  border-top: 1px dashed var(--line);
  border-bottom: 1px dashed var(--line);
}
.health {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 9px;
  font-size: 10.5px;
  color: var(--text-2);
}
.health .bad {
  color: var(--warn);
}
.timing {
  font-size: 10px;
  color: var(--text-2);
}
.decimate {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.decimate__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 10.5px;
  color: var(--text-1);
}
.decimate__value {
  color: var(--accent);
  font-size: 10px;
}
.decimate__actions {
  display: flex;
  gap: 5px;
}
.decimate__actions .btn {
  flex: 1;
  justify-content: center;
}
.decimate__result {
  margin: 0;
  font-size: 10.5px;
  color: var(--text-0);
}
.decimate__hint {
  margin: 0;
  font-size: 9.5px;
  line-height: 1.6;
  color: var(--text-2);
}
.progress {
  height: 3px;
  border-radius: 2px;
  background: var(--bg-1);
  overflow: hidden;
}
.progress__bar {
  height: 100%;
  background: var(--accent);
  transition: width 0.12s linear;
}
.empty {
  margin: 0;
  padding: 12px 2px;
  font-size: 11.5px;
  color: var(--text-2);
  line-height: 1.8;
}
</style>
