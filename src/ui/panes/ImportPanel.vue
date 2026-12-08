<template>
  <div class="import">
    <div
      class="dropzone"
      :class="{ 'dropzone--over': dragging }"
      @click="fileInput?.click()"
      @dragover.prevent="dragging = true"
      @dragleave.prevent="dragging = false"
      @drop.prevent="onDrop"
    >
      <input
        ref="fileInput"
        type="file"
        accept=".stl,.obj,.ply"
        multiple
        hidden
        @change="onChange"
      />
      <span class="dropzone__title">＋ 导入 STL / OBJ / PLY</span>
      <span class="dropzone__hint">点击或拖拽文件 · 本地解析</span>
    </div>

    <div class="row">
      <label class="kind">
        <span>类型</span>
        <select v-model="kind">
          <option value="bone">骨骼</option>
          <option value="implant">植入物</option>
          <option value="phantom">测试体模</option>
          <option value="other">其他</option>
        </select>
      </label>
      <button class="btn btn--sm" @click="showSamples = !showSamples">
        {{ showSamples ? '收起样本' : `内置样本 (${samples.length})` }}
      </button>
    </div>

    <div v-show="showSamples" class="import__samples">
      <button
        v-for="sample in samples"
        :key="sample.id"
        class="sample"
        :title="sample.note"
        @click="onSample(sample.id)"
      >
        <span class="sample__name">{{ sample.name }}</span>
      </button>
    </div>

    <ul v-if="scene.importLog.length" class="log mono">
      <li v-for="(line, i) in scene.importLog" :key="i">{{ line }}</li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { getEngine, SAMPLES } from '@/app/engineBridge';
import { useSceneStore } from '@/stores/useSceneStore';
import type { ModelKind } from '@/engine/types';

const scene = useSceneStore();
const samples = SAMPLES;
const kind = ref<ModelKind>('bone');
const fileInput = ref<HTMLInputElement | null>(null);
const dragging = ref(false);
const showSamples = ref(false);

function onSample(id: string): void {
  getEngine().loadSample(id);
}

function onChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  if (files.length) void getEngine().loadFiles(files, kind.value);
  input.value = '';
}

function onDrop(event: DragEvent): void {
  dragging.value = false;
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length) void getEngine().loadFiles(files, kind.value);
}
</script>

<style scoped>
.import {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.import__samples {
  display: grid;
  grid-template-columns: 1fr;
  gap: 4px;
}
.sample {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  padding: 6px 9px;
  text-align: left;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
  transition: all 0.15s ease;
}
.sample:hover {
  border-color: var(--accent-line);
  background: var(--bg-3);
  transform: translateX(2px);
}
.sample__name {
  font-size: 12px;
  color: var(--text-0);
}
.sample__note {
  font-size: 10px;
  color: var(--text-2);
  line-height: 1.4;
}
.dropzone {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 14px 10px;
  text-align: center;
  border: 1px dashed var(--line-strong);
  border-radius: var(--radius);
  cursor: pointer;
  transition: all 0.15s ease;
}
.dropzone:hover,
.dropzone--over {
  border-color: var(--accent);
  background: var(--accent-dim);
}
.dropzone__icon {
  font-size: 16px;
  color: var(--accent);
  line-height: 1;
}
.dropzone__title {
  font-size: 12px;
  color: var(--text-0);
}
.dropzone__hint {
  font-size: 10px;
  color: var(--text-2);
}
.kind {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--text-1);
}
.kind select {
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.log {
  margin: 0;
  padding: 7px 9px;
  list-style: none;
  font-size: 10.5px;
  line-height: 1.7;
  color: var(--text-2);
  background: var(--bg-2);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  max-height: 120px;
  overflow: auto;
}
</style>
