<template>
  <div class="imaging-panel">
    <div class="row-actions">
      <button class="btn" :disabled="imaging.loading" @click="loadSample('cta-brain')">
        {{ imaging.volume ? '载入默认 CTA' : '载入示例 CTA' }}
      </button>
      <button class="btn" :disabled="imaging.loading" @click="fileInput?.click()">导入本地影像</button>
      <input
        ref="fileInput"
        type="file"
        accept=".dcm,.DICOM,.dicom,.ima,.nii,.gz,.mha,.mhd"
        multiple
        hidden
        @change="onChange"
      />
    </div>

    <div class="sample-list">
      <button
        v-for="item in sampleVolumes"
        :key="item.id"
        class="sample-item"
        :class="{ 'sample-item--active': imaging.volume?.name === item.fileName }"
        :disabled="imaging.loading"
        :title="item.note"
        @click="loadSample(item.id)"
      >
        <span class="sample-item__mod mono">{{ item.modality }}</span>
        <span class="sample-item__name">{{ item.label }}</span>
        <span class="sample-item__fmt mono">{{ item.format }}</span>
      </button>
    </div>
    <button
      v-if="imaging.volume"
      class="btn btn--ghost btn--sm"
      :disabled="imaging.loading || imaging.progress !== null"
      title="释放体数据占用的内存，场景中已重建的模型保留"
      @click="closeVolume"
    >
      关闭影像（保留已重建模型）
    </button>
    <p class="hint">
      DICOM 序列可整目录多选；也支持 NIfTI（.nii/.nii.gz）与 MetaImage（.mha）。文件只在本地解析。
    </p>

    <p v-if="imaging.error" class="error">
      {{ imaging.error }}
      <span v-if="imaging.errorHint" class="error__hint">{{ imaging.errorHint }}</span>
    </p>

    <template v-if="imaging.volume">
      <div class="meta mono">
        <span>{{ imaging.volume.dims.join('×') }}</span>
        <span>{{ imaging.volume.format }}</span>
        <span>{{ imaging.volume.modality }}</span>
      </div>

      <div class="group">
        <div class="group__head">
          <span>窗宽窗位</span>
          <span class="mono group__value">{{ imaging.windowLabel }}</span>
        </div>
        <div v-if="imaging.isCT" class="presets">
          <button
            v-for="preset in CT_WINDOW_PRESETS"
            :key="preset.id"
            class="preset"
            :title="preset.note"
            :class="{
              'preset--active':
                Math.abs(imaging.window.center - preset.center) < 1 &&
                Math.abs(imaging.window.width - preset.width) < 1,
            }"
            @click="imaging.setWindow(preset.center, preset.width)"
          >
            {{ preset.label }}
          </button>
        </div>
        <div v-else class="presets">
          <button class="preset" @click="applyAutoWindow">自动窗</button>
        </div>
        <SliderRow
          label="窗位"
          :model-value="Math.round(imaging.window.center)"
          :min="windowMin"
          :max="windowMax"
          :step="1"
          unit=""
          @update:model-value="(v: number) => imaging.setWindow(v, imaging.window.width)"
        />
        <SliderRow
          label="窗宽"
          :model-value="Math.round(imaging.window.width)"
          :min="1"
          :max="windowMax * 2"
          :step="1"
          @update:model-value="(v: number) => imaging.setWindow(imaging.window.center, v)"
        />
      </div>

      <div class="group">
        <div class="group__head">
          <span>三维重建</span>
          <span class="mono group__value">
            {{ Math.round(imaging.threshold) }}{{ imaging.volume.valueUnit === 'HU' ? ' HU' : '' }}
          </span>
        </div>
        <div class="presets">
          <button
            class="preset"
            title="Otsu 自动阈值：把背景与组织分开"
            @click="imaging.setThreshold(imaging.autoThreshold)"
          >
            组织表面
          </button>
          <button
            class="preset"
            title="值域 99.4% 分位，对应骨与增强血管"
            @click="imaging.setThreshold(imaging.highDensityThreshold)"
          >
            骨 / 血管
          </button>
          <button
            v-if="imaging.isCT"
            class="preset"
            title="CT 骨窗常用阈值"
            @click="imaging.setThreshold(250)"
          >
            250 HU
          </button>
        </div>
        <SliderRow
          label="阈值"
          :model-value="Math.round(imaging.threshold)"
          :min="Math.round(imaging.volume.min)"
          :max="Math.round(imaging.volume.max)"
          :step="1"
          @update:model-value="(v: number) => imaging.setThreshold(v)"
        />
        <label class="field">
          <span>采样步长</span>
          <select
            :value="imaging.step"
            @change="onStepChange"
          >
            <option :value="1">1 · 精细（慢）</option>
            <option :value="2">2 · 标准</option>
            <option :value="3">3 · 快速</option>
          </select>
        </label>
        <p class="hint hint--tight">
          步长 &gt; 1 会按粗网格插值，表面最多偏移一个采样单元，换来数倍速度。
        </p>
        <label class="field">
          <span>表面平滑</span>
          <select
            :value="imaging.smoothIterations"
            @change="onSmoothChange"
          >
            <option :value="0">0 · 不平滑（保留台阶）</option>
            <option :value="1">1 · 轻度</option>
            <option :value="2">2 · 中度</option>
            <option :value="3">3 · 明显（体积略收缩）</option>
          </select>
        </label>
        <p class="hint hint--tight">
          Laplacian 平滑能压掉 MC 的马赛克台阶，但会轻微收缩体积——需要精确尺寸时选 0。
        </p>

        <button
          class="btn btn--primary"
          :disabled="imaging.progress !== null || imaging.loading"
          @click="rebuild"
        >
          {{ imaging.progress !== null ? '重建中…' : '生成三维模型' }}
        </button>
        <div v-if="imaging.progress !== null" class="progress">
          <div class="progress__bar" :style="{ width: `${Math.round(imaging.progress * 100)}%` }" />
        </div>
      </div>

      <div v-if="imaging.reconstruction" class="result mono">
        <span>{{ imaging.reconstruction.triangles.toLocaleString() }} 面</span>
        <span>{{ imaging.reconstruction.ms.toFixed(0) }} ms</span>
        <span>步长 {{ imaging.reconstruction.step }}</span>
        <span>平滑 {{ imaging.reconstruction.smoothIterations }}</span>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import SliderRow from '@/ui/widgets/SliderRow.vue';
import { useImagingStore } from '@/stores/useImagingStore';
import { CT_WINDOW_PRESETS } from '@/core/imaging/window';
import { estimateWindow } from '@/core/imaging/window';
import {
  SAMPLE_VOLUMES,
  openSampleVolume,
  openVolumeFiles,
  rebuildSurface,
  getVolume,
  closeVolume,
} from '@/app/imagingService';

const imaging = useImagingStore();
const fileInput = ref<HTMLInputElement | null>(null);
const sampleVolumes = SAMPLE_VOLUMES;

const windowMin = computed(() => Math.round((imaging.volume?.min ?? 0) - 200));
const windowMax = computed(() => Math.round((imaging.volume?.max ?? 1000) + 200));

function loadSample(id = 'cta-brain'): void {
  void openSampleVolume(id);
}

function onChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (files.length) void openVolumeFiles(files);
}

function onStepChange(event: Event): void {
  const value = Number((event.target as HTMLSelectElement).value);
  imaging.setStep(value === 1 ? 1 : value === 3 ? 3 : 2);
}

function onSmoothChange(event: Event): void {
  const value = Number((event.target as HTMLSelectElement).value);
  const clamped = Math.max(0, Math.min(3, Math.round(value)));
  imaging.setSmoothIterations(clamped as 0 | 1 | 2 | 3);
}

function applyAutoWindow(): void {
  const vol = getVolume();
  if (!vol) return;
  const { center, width } = estimateWindow(vol.data, vol.min, vol.max);
  imaging.setWindow(center, width);
}

function rebuild(): void {
  void rebuildSurface();
}
</script>

<style scoped>
.imaging-panel {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.sample-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sample-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 7px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
  color: var(--text-1);
  text-align: left;
  cursor: pointer;
  transition: all 0.14s ease;
}
.sample-item:hover:not(:disabled) {
  border-color: var(--accent-line);
  color: var(--text-0);
}
.sample-item--active {
  border-color: var(--accent-line);
  background: rgba(55, 224, 200, 0.1);
  color: var(--text-0);
}
.sample-item__mod {
  flex: none;
  padding: 1px 4px;
  font-size: 9.5px;
  border-radius: 3px;
  background: rgba(55, 224, 200, 0.14);
  color: var(--accent);
}
.sample-item__name {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sample-item__fmt {
  flex: none;
  font-size: 9.5px;
  color: var(--text-2);
}
.row-actions {
  display: flex;
  gap: 6px;
}
.row-actions .btn {
  flex: 1;
  justify-content: center;
}
.hint {
  margin: 0;
  font-size: 10px;
  line-height: 1.6;
  color: var(--text-2);
}
.hint--tight {
  margin-top: -2px;
}
.error {
  margin: 0;
  padding: 6px 8px;
  font-size: 11px;
  color: #ffb3b3;
  border: 1px solid rgba(255, 111, 111, 0.35);
  border-radius: var(--radius-sm);
  background: rgba(255, 111, 111, 0.08);
}
.error__hint {
  display: block;
  margin-top: 2px;
  color: var(--text-2);
  font-size: 10px;
}
.meta {
  display: flex;
  gap: 6px;
  font-size: 10px;
  color: var(--text-2);
}
.meta span {
  padding: 1px 5px;
  border: 1px solid var(--line);
  border-radius: 3px;
}
.group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
}
.group__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-1);
}
.group__value {
  font-size: 10.5px;
  color: var(--accent);
}
.presets {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.preset {
  padding: 2px 7px;
  font-size: 10.5px;
  color: var(--text-1);
  border: 1px solid var(--line);
  border-radius: 3px;
  background: var(--bg-2);
}
.preset:hover {
  color: var(--text-0);
  border-color: var(--accent-line);
}
.preset--active {
  color: var(--accent);
  border-color: var(--accent-line);
  background: var(--accent-dim);
}
.field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-1);
}
.field select {
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.btn--primary {
  justify-content: center;
  color: #05100f;
  background: var(--accent);
  border-color: var(--accent);
  font-weight: 600;
}
.btn--primary:hover {
  background: #4ff0d8;
  color: #05100f;
}
.progress {
  height: 3px;
  border-radius: 2px;
  background: var(--bg-3);
  overflow: hidden;
}
.progress__bar {
  height: 100%;
  background: var(--accent);
  transition: width 0.12s linear;
}
.result {
  display: flex;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 8px;
  font-size: 10.5px;
  color: var(--text-1);
  background: var(--bg-2);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}
</style>
