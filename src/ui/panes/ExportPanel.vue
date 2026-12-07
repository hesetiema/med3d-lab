<template>
  <div class="export">
    <p v-if="!model" class="hint">未选择模型。</p>
    <template v-else>
      <label class="row">
        <span>格式</span>
        <select v-model="format">
          <option v-for="item in formats" :key="item.format" :value="item.format">
            {{ item.label }}
          </option>
        </select>
      </label>

      <p class="hint">{{ currentNote }}</p>

      <label class="check">
        <input v-model="worldSpace" type="checkbox" />
        <span>烘焙当前位姿（世界坐标）</span>
      </label>
      <p class="hint">
        {{ worldSpace ? '导出结果与屏幕上看到的位置一致，适合直接送去打印。' : '导出模型自身坐标，忽略平移与旋转。' }}
      </p>

      <label class="check" :class="{ 'check--disabled': !supportsScalar }">
        <input v-model="includeScalar" type="checkbox" :disabled="!supportsScalar" />
        <span>带上当前伪彩标量场</span>
      </label>
      <p v-if="!supportsScalar" class="hint warn">
        STL / OBJ 不携带逐顶点属性，曲率与厚度不会随文件导出；需要保留请选 PLY。
      </p>
      <p v-else-if="!model.activeScalar" class="hint">
        当前没有激活的伪彩标量；先在"几何分析"里算曲率或厚度。
      </p>
      <p v-else class="hint mono">
        将写入 {{ model.activeScalar }}（{{ scalarLabel }}）
      </p>

      <button class="btn btn--sm" :disabled="busy" @click="run">导出 {{ model.name }}</button>

      <div v-if="last" class="result">
        <div class="result__head">
          <span>{{ last.fileName }}</span>
          <span class="mono">{{ last.ms.toFixed(0) }} ms</span>
        </div>
        <div class="result__row mono">
          <span>三角面 {{ last.triangles.toLocaleString() }}</span>
          <span>{{ (last.byteLength / 1024).toFixed(1) }} KB</span>
        </div>
        <p v-if="last.error" class="hint warn">{{ last.error }}</p>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { getEngine } from '@/app/engineBridge';
import { useSceneStore } from '@/stores/useSceneStore';
import { EXPORT_FORMATS, type ExportFormat } from '@/io/exporters/serialize';
import type { ExportOutcome } from '@/app/engineBridge';

const scene = useSceneStore();
const formats = EXPORT_FORMATS;

const model = computed(() => scene.selected);
const format = ref<ExportFormat>('stl');
const worldSpace = ref(true);
const includeScalar = ref(true);
const busy = ref(false);
const last = ref<ExportOutcome | null>(null);

const currentNote = computed(
  () => formats.find((f) => f.format === format.value)?.note ?? '',
);
const supportsScalar = computed(() => format.value.startsWith('ply'));
const scalarLabel = computed(() => {
  const field = model.value?.scalarFields.find((f) => f.name === model.value?.activeScalar);
  return field ? `${field.label} · ${field.unit}` : '';
});

watch(
  () => model.value?.id,
  () => {
    last.value = null;
  },
);

/**
 * 触发浏览器下载。
 *
 * 用 objectURL + 临时 anchor，而不是 `window.open`：
 * 后者会被弹窗拦截，而且大文件会一直占着标签页内存。
 */
function download(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // 立刻 revoke 会让部分浏览器来不及读；延后一拍更稳
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function run(): void {
  const target = model.value;
  if (!target || busy.value) return;

  busy.value = true;
  try {
    const outcome = getEngine().exportModel(target.id, format.value, {
      worldSpace: worldSpace.value,
      includeScalar: includeScalar.value,
    });
    last.value = outcome;
    if (outcome.ok && outcome.blob) download(outcome.blob, outcome.fileName);
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
.export {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--text-1);
}
.row select {
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--text-1);
  cursor: pointer;
}
.check--disabled {
  color: var(--text-2);
  cursor: not-allowed;
}
.check input {
  margin: 0;
}
.btn {
  justify-content: center;
}
.result {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.result__head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--text-0);
  word-break: break-all;
}
.result__row {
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
