<template>
  <div class="shader">
    <!-- 伪彩高亮 -->
    <div class="block">
      <div class="block__head">
        <span>伪彩高亮（ColorRamp LUT）</span>
        <input type="checkbox" v-model="shader.pseudoColor" />
      </div>

      <template v-if="shader.pseudoColor">
        <p v-if="!model" class="hint">未选择模型。</p>
        <template v-else>
          <label class="row">
            <span>标量场</span>
            <select
              class="select"
              :value="model.activeScalar ?? ''"
              @change="onFieldChange"
            >
              <option value="">（未选择）</option>
              <option v-for="field in model.scalarFields" :key="field.name" :value="field.name">
                {{ field.label }}（{{ field.unit }}）
              </option>
            </select>
          </label>

          <p v-if="model.scalarFields.length === 0" class="hint warn">
            该模型还没有标量场。曲率与厚度分析在"几何分析"面板里计算。
          </p>

          <label class="row">
            <span>色带</span>
            <select class="select" v-model="shader.ramp">
              <option v-for="id in rampIds" :key="id" :value="id">{{ ramps[id].label }}</option>
            </select>
          </label>

          <div class="legend">
            <div class="legend__bar" :style="{ background: gradient }" />
            <div class="legend__ticks mono">
              <span>{{ fmt(range.min) }} {{ unit }}</span>
              <span>{{ fmt(range.max) }} {{ unit }}</span>
            </div>
            <p class="legend__note">{{ ramps[shader.ramp].note }}</p>
            <p v-if="flat" class="legend__note warn">
              该字段跨度只有 {{ flatSpan }}%，自动范围会把数值噪声放大成满幅色差——
              图上的"剧烈变化"是假的。请手动指定上下限，或换一个字段。
            </p>
          </div>

          <div class="row row--switch">
            <span>手动指定上下限</span>
            <input type="checkbox" v-model="manualRange" />
          </div>
          <template v-if="shader.rangeMode === 'manual'">
            <SliderRow
              label="下限"
              :model-value="shader.rangeMin"
              :min="-50"
              :max="50"
              :step="0.1"
              :digits="2"
              @update:model-value="(v) => (shader.rangeMin = v)"
            />
            <SliderRow
              label="上限"
              :model-value="shader.rangeMax"
              :min="-50"
              :max="50"
              :step="0.1"
              :digits="2"
              @update:model-value="(v) => (shader.rangeMax = v)"
            />
          </template>

          <SliderRow
            label="伪彩混合"
            :model-value="Math.round(shader.pseudoMix * 100)"
            :min="0"
            :max="100"
            unit="%"
            @update:model-value="(v) => (shader.pseudoMix = v / 100)"
          />
        </template>
      </template>
    </div>

    <!-- 边缘提取 -->
    <div class="block">
      <div class="block__head">
        <span>边缘提取 · Fresnel 轮廓</span>
        <input type="checkbox" v-model="shader.fresnel" />
      </div>
      <template v-if="shader.fresnel">
        <SliderRow
          label="强度"
          :model-value="Math.round(shader.fresnelStrength * 100)"
          :min="0"
          :max="200"
          unit="%"
          @update:model-value="(v) => (shader.fresnelStrength = v / 100)"
        />
        <SliderRow
          label="指数 k"
          :model-value="shader.fresnelPower"
          :min="0.5"
          :max="8"
          :step="0.1"
          :digits="1"
          @update:model-value="(v) => (shader.fresnelPower = v)"
        />
        <p class="hint">只抓外轮廓；折痕需要下面的屏幕空间描边。</p>
      </template>
    </div>

    <div class="block">
      <div class="block__head">
        <span>边缘提取 · 屏幕空间 Sobel</span>
        <input type="checkbox" v-model="shader.screenEdge" />
      </div>
      <template v-if="shader.screenEdge">
        <SliderRow
          label="阈值"
          :model-value="shader.edgeThreshold"
          :min="0.05"
          :max="2"
          :step="0.05"
          :digits="2"
          @update:model-value="(v) => (shader.edgeThreshold = v)"
        />
        <SliderRow
          label="不透明度"
          :model-value="Math.round(shader.edgeStrength * 100)"
          :min="0"
          :max="100"
          unit="%"
          @update:model-value="(v) => (shader.edgeStrength = v / 100)"
        />
        <p class="hint">多一遍 G-buffer 绘制，draw call 会翻倍——性能面板里能直接看到。</p>
      </template>
    </div>

    <!-- 透明度混合 -->
    <div class="block">
      <div class="block__head">
        <span>透明度混合 · 背面/正面双 pass</span>
        <input type="checkbox" v-model="shader.twoPassTransparency" :disabled="shader.oitEnabled" />
      </div>
      <div class="block__head" style="margin-top: 6px">
        <span>多透明体 OIT（Weighted Blended）</span>
        <input type="checkbox" v-model="shader.oitEnabled" />
      </div>
      <p class="hint">
        双 pass 解决单个闭合模型自身面片排序；开启 Weighted Blended OIT 后，
        多个半透明器官/植入物互相穿插时无需按距离排序即可正确混合。
      </p>
    </div>

    <!-- 截面填充 -->
    <div class="block">
      <div class="block__head">
        <span>截面填充方案</span>
      </div>
      <div class="seg">
        <button
          class="btn btn--sm"
          :class="{ 'btn--active': shader.capMode === 'geometry' }"
          @click="shader.setCapMode('geometry')"
        >
          几何封口
        </button>
        <button
          class="btn btn--sm"
          :class="{ 'btn--active': shader.capMode === 'stencil' }"
          @click="shader.setCapMode('stencil')"
        >
          Stencil 双 pass
        </button>
      </div>
      <p class="hint">
        几何封口能算面积、可导出，但非凸截面会自交；stencil 视觉永远正确，却拿不到几何。
      </p>
      <p v-if="shader.capMode === 'stencil'" class="hint mono">
        参与封口 {{ shader.capStats.models }} 个
        <span v-if="shader.capStats.skipped > 0" class="warn">
          · 跳过 {{ shader.capStats.skipped }} 个非闭合模型
        </span>
      </p>
    </div>

    <!-- 效果对照 -->
    <div class="block">
      <div class="block__head">
        <span>效果对照</span>
        <button class="btn btn--sm btn--ghost" @click="shader.reset()">全部复位</button>
      </div>
      <div class="perf mono">
        <span>帧时间 {{ scene.stats.frameMs.toFixed(1) }} ms</span>
        <span>1% low {{ scene.stats.fpsLow }} fps</span>
        <span>draw call {{ scene.stats.drawCalls }}</span>
      </div>
      <p class="hint">开启/关闭上面的开关，对照这三个数字的变化。</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import SliderRow from '@/ui/widgets/SliderRow.vue';
import { getEngine } from '@/app/engineBridge';
import { useSceneStore } from '@/stores/useSceneStore';
import { useShaderStore } from '@/stores/useShaderStore';
import { COLOR_RAMPS, COLOR_RAMP_IDS, rampCssGradient, resolveScalarRange } from '@/core/color/ramp';

const scene = useSceneStore();
const shader = useShaderStore();

const model = computed(() => scene.selected);
const ramps = COLOR_RAMPS;
const rampIds = COLOR_RAMP_IDS;

const field = computed(() => {
  const m = model.value;
  if (!m || !m.activeScalar) return null;
  return m.scalarFields.find((f) => f.name === m.activeScalar) ?? null;
});

const unit = computed(() => field.value?.unit ?? '');

const range = computed(() => {
  const ramp = COLOR_RAMPS[shader.ramp];
  if (shader.rangeMode === 'manual') {
    return resolveScalarRange(ramp, shader.rangeMin, shader.rangeMax);
  }
  return resolveScalarRange(ramp, field.value?.min ?? 0, field.value?.max ?? 1);
});

const gradient = computed(() => rampCssGradient(COLOR_RAMPS[shader.ramp]));

/**
 * 字段是否"几乎是常数"。
 *
 * 自动范围按 [min, max] 铺满色带，字段一旦近乎常数，0.1% 的离散噪声就会被映射成
 * 从蓝到红的满幅色差——图看着很有信息量，其实什么都没说。这种情况必须明说。
 */
const flat = computed(() => {
  if (shader.rangeMode !== 'auto' || !field.value) return false;
  const span = Math.abs(range.value.max - range.value.min);
  const magnitude = Math.max(Math.abs(range.value.min), Math.abs(range.value.max));
  if (magnitude < 1e-9) return false;
  return span / magnitude < 0.02;
});

const flatSpan = computed(() => {
  const span = Math.abs(range.value.max - range.value.min);
  const magnitude = Math.max(Math.abs(range.value.min), Math.abs(range.value.max), 1e-9);
  return ((span / magnitude) * 100).toFixed(2);
});

const manualRange = computed({
  get: () => shader.rangeMode === 'manual',
  set: (value: boolean) => {
    if (value) {
      // 切到手动时用当前自动范围做初值，避免一打开就把图刷成纯色
      shader.rangeMin = Number(range.value.min.toFixed(3));
      shader.rangeMax = Number(range.value.max.toFixed(3));
      shader.rangeMode = 'manual';
    } else {
      shader.rangeMode = 'auto';
    }
  },
});

function fmt(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 100) return value.toFixed(0);
  if (abs >= 1) return value.toFixed(2);
  return value.toFixed(4);
}

function onFieldChange(event: Event): void {
  const m = model.value;
  if (!m) return;
  const value = (event.target as HTMLSelectElement).value;
  getEngine().setActiveScalar(m.id, value === '' ? null : value);
}
</script>

<style scoped>
.shader {
  display: flex;
  flex-direction: column;
  gap: 8px;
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
  gap: 8px;
  font-size: 11.5px;
  color: var(--text-0);
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--text-1);
}
.select {
  flex: 1;
  min-width: 0;
  max-width: 170px;
  padding: 3px 5px;
  font-size: 11px;
  color: var(--text-0);
  background: var(--bg-1);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}
.legend {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.legend__bar {
  height: 10px;
  border: 1px solid var(--line);
  border-radius: 2px;
}
.legend__ticks {
  display: flex;
  justify-content: space-between;
  font-size: 10px;
  color: var(--text-1);
}
.legend__note {
  margin: 0;
  font-size: 10px;
  line-height: 1.6;
  color: var(--text-2);
}
.seg {
  display: flex;
  gap: 5px;
}
.seg .btn {
  flex: 1;
  justify-content: center;
}
.perf {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  font-size: 10.5px;
  color: var(--text-1);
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
