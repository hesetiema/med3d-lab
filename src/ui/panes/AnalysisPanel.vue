<template>
  <div class="analysis">
    <p v-if="!model" class="hint">未选择模型。</p>
    <template v-else>
      <div class="actions">
        <button class="btn btn--sm" :disabled="busy" @click="run('curvature')">计算曲率</button>
        <button class="btn btn--sm" :disabled="busy" @click="run('thickness')">计算厚度</button>
      </div>

      <p v-if="error" class="hint warn">{{ error }}</p>

      <div v-if="last" class="result">
        <div class="result__head">
          <span>{{ last.kind === 'curvature' ? '曲率场' : '厚度场' }}</span>
          <span class="mono">{{ last.ms.toFixed(0) }} ms</span>
        </div>

        <div v-for="field in last.fields" :key="field.name" class="field">
          <div class="field__title">
            <span>{{ field.label }}</span>
            <span class="chip mono">{{ field.unit }}</span>
          </div>
          <div class="field__row mono">
            <span>最小 {{ fmt(field.min) }}</span>
            <span>最大 {{ fmt(field.max) }}</span>
          </div>
        </div>

        <p class="hint mono">
          有效顶点 {{ model.stats.vertexCount - last.filled }} / {{ model.stats.vertexCount }}
          <span v-if="last.filled > 0" class="warn">· {{ last.filled }} 个用均值填充</span>
        </p>
        <p v-if="last.kind === 'thickness'" class="hint mono">
          射线 {{ last.rays.toLocaleString() }} 条
          <span v-if="last.fallbacks > 0">· 锥形兜底 {{ last.fallbacks }} 个顶点</span>
        </p>
      </div>

      <p class="hint">
        算完自动挂到伪彩上；色带与上下限在"着色器与渲染效果"面板里调。
        曲率是有符号量（凸为正），建议用冷暖发散色带；厚度用单调亮度色带。
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { getEngine } from '@/app/engineBridge';
import { useSceneStore } from '@/stores/useSceneStore';
import { useShaderStore } from '@/stores/useShaderStore';
import type { AnalysisKind, AnalysisOutcome } from '@/engine/analysis/AnalysisService';

const scene = useSceneStore();
const shader = useShaderStore();

const model = computed(() => scene.selected);
const busy = ref(false);
const error = ref<string | null>(null);
const last = ref<AnalysisOutcome | null>(null);

watch(
  () => model.value?.id,
  () => {
    last.value = null;
    error.value = null;
  },
);

function fmt(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 100) return value.toFixed(1);
  if (abs >= 1) return value.toFixed(3);
  return value.toFixed(5);
}

async function run(kind: AnalysisKind): Promise<void> {
  const target = model.value;
  if (!target || busy.value) return;

  busy.value = true;
  error.value = null;
  try {
    const outcome = await getEngine().analyzeModelAsync(target.id, kind);
    last.value = outcome;
    // 曲率有符号、厚度无符号：默认色带跟着换，避免图一出来就是错的语义
    shader.pseudoColor = true;
    shader.rangeMode = 'auto';
    shader.ramp = kind === 'curvature' ? 'diverging' : 'viridis';
    scene.setMessage({
      type: 'success',
      text: `${kind === 'curvature' ? '曲率' : '厚度'}分析完成：${outcome.ms.toFixed(0)} ms`,
    });
  } catch (e) {
    error.value = `分析失败：${(e as Error).message}`;
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
.analysis {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.actions {
  display: flex;
  gap: 6px;
}
.actions .btn {
  flex: 1;
  justify-content: center;
}
.result {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.result__head {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-1);
}
.field {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px 0;
  border-top: 1px dashed var(--line);
}
.field__title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-0);
}
.field__row {
  display: flex;
  justify-content: space-between;
  font-size: 10.5px;
  color: var(--text-2);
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
</style>
