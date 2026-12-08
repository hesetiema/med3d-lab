<template>
  <div class="bool">
    <p v-if="!scene.models.length" class="empty">先加载至少两个模型。</p>

    <template v-else>
      <div class="pair">
        <div class="pair__row">
          <span class="pair__label">A</span>
          <span class="pair__value">{{ modelA?.name ?? '未选择（单击模型）' }}</span>
        </div>
        <div class="pair__row">
          <span class="pair__label">B</span>
          <select v-model="targetId" class="select">
            <option :value="null">— 选择对比模型 —</option>
            <option v-for="m in candidates" :key="m.id" :value="m.id">{{ m.name }}</option>
          </select>
        </div>
      </div>

      <!-- 干涉检测 -->
      <div class="block">
        <div class="block__head">
          <span>干涉检测</span>
          <span v-if="status" class="chip mono" :class="status.interferes ? 'chip--warn' : 'chip--ok'">
            {{ status.interferes ? '有干涉' : '无干涉' }}
          </span>
        </div>

        <p v-if="!ready" class="hint">选择 A 与 B 后自动实时判定表面是否相交。</p>

        <template v-else>
          <div class="stats">
            <div class="stats__row">
              <span>表面相交</span><b class="mono">{{ fast?.surfacesIntersect ? '是' : '否' }}</b>
            </div>
            <div class="stats__row">
              <span>实时判定耗时</span><b class="mono">{{ fast ? fast.ms.toFixed(1) : '—' }} ms</b>
            </div>
            <template v-if="full">
              <div class="stats__row">
                <span>相交三角形对</span><b class="mono">{{ full.intersectingPairs.toLocaleString() }}</b>
              </div>
              <div class="stats__row">
                <span>包含关系</span>
                <b class="mono">{{ containmentLabel }}</b>
              </div>
              <div class="stats__row">
                <span>干涉体积</span>
                <b class="mono">{{ full.volume === null ? '—' : `${fmt(full.volume)} mm³` }}</b>
              </div>
              <div class="stats__row">
                <span>完整分析耗时</span><b class="mono">{{ full.ms.toFixed(1) }} ms</b>
              </div>
            </template>
          </div>

          <p v-if="full && full.volume === null && full.volumeUnavailableReasons.length" class="warn">
            体积不可用：{{ full.volumeUnavailableReasons.join('；') }}
          </p>
          <p v-if="full && full.contained" class="warn">
            表面没有任何三角形相交，但存在完全包含关系——只判表面相交会漏掉这种情况。
          </p>

          <div class="ops">
            <button class="btn btn--sm" :disabled="busy" @click="runFull">
              {{ busy ? '计算中…' : '完整分析（含体积）' }}
            </button>
            <button class="btn btn--sm" :disabled="busy" @click="runPenetration">
              穿透深度热力图
            </button>
          </div>
          <div v-if="penetration" class="stats">
            <div class="stats__row">
              <span>最大穿透深度（B→A）</span><b class="mono">{{ penetration.maxDepth.toFixed(2) }} mm</b>
            </div>
            <div class="stats__row">
              <span>平均穿透深度</span><b class="mono">{{ penetration.meanDepth.toFixed(2) }} mm</b>
            </div>
            <div class="stats__row">
              <span>穿透顶点数</span><b class="mono">{{ penetration.penetratingVertices }}</b>
            </div>
          </div>
        </template>
      </div>

      <!-- 布尔运算 -->
      <div class="block">
        <div class="block__head"><span>实体切割（布尔运算）</span></div>
        <div class="ops">
          <button class="btn btn--sm" :disabled="!ready || busy" @click="run('subtract')">A − B</button>
          <button class="btn btn--sm" :disabled="!ready || busy" @click="run('union')">A ∪ B</button>
          <button class="btn btn--sm" :disabled="!ready || busy" @click="run('intersect')">A ∩ B</button>
        </div>
        <p class="hint">
          结果作为新模型加入，A 与 B 自动隐藏（可在模型树重新打开对照）。输入不会被修改。
        </p>
      </div>

      <p v-if="error" class="error">{{ error }}</p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { getEngine } from '@/app/engineBridge';
import { useSceneStore } from '@/stores/useSceneStore';
import type { BooleanOperation } from '@/boolean/csg';
import type { InterferenceResult, PenetrationDepthResult } from '@/boolean/interference';
import { useShaderStore } from '@/stores/useShaderStore';

const scene = useSceneStore();

const targetId = ref<string | null>(null);
const fast = ref<InterferenceResult | null>(null);
const full = ref<InterferenceResult | null>(null);
const penetration = ref<PenetrationDepthResult | null>(null);
const shader = useShaderStore();
const busy = ref(false);
const error = ref<string | null>(null);

const modelA = computed(() => scene.selected);
const candidates = computed(() => scene.models.filter((m) => m.id !== scene.selectedId));
const ready = computed(() => Boolean(modelA.value && targetId.value));

/**
 * 状态标签以完整分析为准。
 *
 * 快速模式只判表面相交，遇到"植入物完全埋在骨内"会报"无干涉"——
 * 标签若一直显示快速模式的结果，用户做完完整分析后看到的仍是错的结论。
 */
const status = computed(() => full.value ?? fast.value);

const containmentLabel = computed(() => {
  if (!full.value) return '—';
  if (full.value.container === 'a-contains-b') return 'B 完全在 A 内';
  if (full.value.container === 'b-contains-a') return 'A 完全在 B 内';
  return '无';
});

/** 任一模型的变换或几何变化都要重算；用签名避免深度监听整个 store */
const signature = computed(() => {
  const a = modelA.value;
  const b = scene.models.find((m) => m.id === targetId.value);
  if (!a || !b) return '';
  return [
    a.id, a.dataVersion, a.position.join(','), a.rotationYDeg,
    b.id, b.dataVersion, b.position.join(','), b.rotationYDeg,
  ].join('|');
});

let timer: number | undefined;

function scheduleFast(): void {
  if (timer) window.clearTimeout(timer);
  timer = window.setTimeout(() => {
    timer = undefined;
    runFast();
  }, 120);
}

function runFast(): void {
  const a = modelA.value;
  const b = targetId.value;
  if (!a || !b) {
    fast.value = null;
    full.value = null;
    return;
  }
  try {
    fast.value = getEngine().checkInterference(a.id, b, true);
    error.value = null;
  } catch (e) {
    fast.value = null;
    error.value = (e as Error).message;
  }
}

watch(signature, () => {
  // 几何或变换变了，之前算出的体积与包含关系就失效了
  full.value = null;
  penetration.value = null;
  scheduleFast();
}, { immediate: true });

watch([() => scene.selectedId, targetId], () => {
  full.value = null;
  penetration.value = null;
  error.value = null;
});

async function runPenetration(): Promise<void> {
  const a = modelA.value;
  const b = targetId.value;
  if (!a || !b || busy.value) return;
  busy.value = true;
  error.value = null;
  try {
    const res = await getEngine().analyzePenetrationAsync(b, a.id);
    penetration.value = res;
    shader.pseudoColor = true;
    shader.rangeMode = 'auto';
    shader.ramp = 'viridis';
    scene.setMessage({
      type: 'success',
      text: `穿透深度分析完成：最大 ${res.maxDepth.toFixed(2)} mm（${res.ms.toFixed(0)} ms）`,
    });
  } catch (e) {
    error.value = `穿透深度分析失败：${(e as Error).message}`;
  } finally {
    busy.value = false;
  }
}

async function runFull(): Promise<void> {
  const a = modelA.value;
  const b = targetId.value;
  if (!a || !b || busy.value) return;
  busy.value = true;
  error.value = null;
  try {
    full.value = await getEngine().checkInterferenceAsync(a.id, b);
  } catch (e) {
    error.value = `干涉分析失败：${(e as Error).message}`;
  } finally {
    busy.value = false;
  }
}

async function run(operation: BooleanOperation): Promise<void> {
  const a = modelA.value;
  const bId = targetId.value;
  const b = scene.models.find((m) => m.id === bId);
  if (!a || !b || busy.value) return;

  busy.value = true;
  error.value = null;
  try {
    const outcome = await getEngine().booleanModelsAsync(a.id, b.id, operation);
    if (!outcome.ok || !outcome.summary) {
      error.value = outcome.reasons.join('；');
    } else {
      const s = outcome.summary;
      scene.setMessage({
        type: outcome.openEdges > 0 ? 'info' : 'success',
        text: `布尔运算完成：${s.name}`,
      });
      scene.setImportLog([
        `布尔运算：${a.name} 与 ${b.name}`,
        `结果 ${outcome.triangles.toLocaleString()} 面 · 体积 ${s.stats.volume === null ? '—' : `${fmt(s.stats.volume)} mm³`} · 开放边 ${outcome.openEdges}`,
        `耗时 ${outcome.ms.toFixed(1)} ms · 输入模型已隐藏，可在模型树重新打开`,
      ]);
      // 结果顶点数变化会让干涉判定失效
      fast.value = null;
      full.value = null;
    }
  } catch (e) {
    error.value = `布尔运算失败：${(e as Error).message}`;
  } finally {
    busy.value = false;
  }
}

function fmt(value: number): string {
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 1 });
}
</script>

<style scoped>
.bool {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.empty,
.hint {
  margin: 0;
  font-size: 10.5px;
  line-height: 1.7;
  color: var(--text-2);
}
.pair {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 7px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.pair__row {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 11.5px;
}
.pair__label {
  flex: none;
  width: 14px;
  height: 14px;
  display: grid;
  place-items: center;
  border-radius: 3px;
  background: var(--accent-dim);
  color: var(--accent);
  font-size: 9.5px;
}
.pair__value {
  color: var(--text-0);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.select {
  flex: 1;
  min-width: 0;
  padding: 3px 5px;
  font-size: 11.5px;
  color: var(--text-0);
  background: var(--bg-1);
  border: 1px solid var(--line);
  border-radius: 3px;
}
.block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.block__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10.5px;
  color: var(--text-1);
}
.stats {
  display: flex;
  flex-direction: column;
}
.stats__row {
  display: flex;
  justify-content: space-between;
  padding: 1.5px 0;
  font-size: 11px;
  color: var(--text-2);
}
.stats__row b {
  color: var(--text-0);
  font-weight: 500;
}
.ops {
  display: flex;
  gap: 5px;
}
.ops .btn {
  flex: 1;
  justify-content: center;
}
.warn {
  margin: 0;
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--warn);
}
.error {
  margin: 0;
  padding: 6px 7px;
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--danger);
  border: 1px solid rgba(255, 111, 111, 0.28);
  border-radius: var(--radius-sm);
  background: rgba(255, 111, 111, 0.08);
}
</style>
