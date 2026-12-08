<template>
  <div class="viewport">
    <div ref="host" class="viewport__canvas" />

    <div class="viewport__vignette" />
    <div class="viewport__scale mono">1 格 = 25 mm</div>

    <transition name="fade">
      <div
        v-if="scene.message"
        class="toast"
        :class="`toast--${scene.message.type}`"
        @click="scene.setMessage(null)"
      >
        <span>{{ scene.message.text }}</span>
        <ul v-if="scene.message.detail?.length" class="toast__detail">
          <li v-for="(line, i) in scene.message.detail" :key="i">{{ line }}</li>
        </ul>
      </div>
    </transition>

    <div v-if="scene.busy" class="viewport__busy">
      <span class="spinner" />
      正在解析文件
    </div>

    <div v-if="scene.models.length === 0 && !scene.homeDismissed && !scene.busy" class="hero">
      <div class="hero__card">
        <div class="hero__eyebrow mono">MED3D WORKBENCH · LOCAL 3D SURGICAL KERNEL</div>
        <h2 class="hero__title">从医学影像到术前三维规划</h2>
        <p class="hero__sub">
          实心剖切量化 · 植入物实时干涉与布尔切割 · DICOM/MPR 重建 · 全链路 Worker 异步
        </p>

        <div class="hero__actions">
          <button class="btn btn--primary hero__btn" @click="startSurgicalDemo">
            ▶ 体验术前规划（骨骼剖切 + 植入物干涉）
          </button>
          <button class="btn hero__btn" @click="startImagingDemo('cta-brain')">
            ▶ 打开真实 CTA 影像（MPR + 重建）
          </button>
        </div>

        <div class="hero__datasets">
          <span class="hero__datasets-label">更多真实影像样例：</span>
          <button
            v-for="item in quickVolumes"
            :key="item.id"
            class="dataset-pill"
            :title="item.note"
            @click="startImagingDemo(item.id)"
          >
            <span class="mono">{{ item.modality }}</span>
            {{ item.anatomy }}
          </button>
        </div>

        <div class="hero__foot">
          <span>也可直接拖入 STL / OBJ / PLY / DICOM 文件（数据仅本地处理）</span>
          <button class="hero__skip" @click="scene.setHomeDismissed(true)">空白画布</button>
        </div>
      </div>
    </div>

    <div class="viewport__hint mono">
      {{ tool.hint }}
      <span class="viewport__hint-keys">R 复位 · F 适配 · Esc 取消</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { getEngine, mountEngine, type EngineBridge } from '@/app/engineBridge';
import { SAMPLE_VOLUMES, openSampleVolume } from '@/app/imagingService';
import { useSceneStore } from '@/stores/useSceneStore';
import { useToolStore } from '@/stores/useToolStore';

const host = ref<HTMLElement | null>(null);
const scene = useSceneStore();
const tool = useToolStore();
const quickVolumes = SAMPLE_VOLUMES.slice(1);
let engine: EngineBridge | null = null;

function startSurgicalDemo(): void {
  getEngine().loadSurgicalPlanningShowcase();
}

function startImagingDemo(id = 'cta-brain'): void {
  scene.setHomeDismissed(true);
  void openSampleVolume(id);
}

onMounted(() => {
  if (host.value) engine = mountEngine(host.value);
});

onBeforeUnmount(() => {
  engine?.dispose();
  engine = null;
});
</script>

<style scoped>
.viewport {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: radial-gradient(circle at 55% 40%, #12202e 0%, #070c13 70%);
}
.viewport__canvas {
  position: absolute;
  inset: 0;
}
.viewport__vignette {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: radial-gradient(circle at 50% 45%, transparent 45%, rgba(3, 7, 12, 0.55) 100%);
}
.viewport__scale {
  position: absolute;
  right: 14px;
  bottom: 16px;
  padding: 2px 6px;
  font-size: 10px;
  color: var(--text-2);
  border-radius: 3px;
  background: rgba(8, 14, 21, 0.6);
  pointer-events: none;
}
.viewport__hint {
  position: absolute;
  left: 14px;
  bottom: 14px;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 5px 10px;
  font-size: 11px;
  color: var(--text-1);
  background: rgba(8, 14, 21, 0.72);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  backdrop-filter: blur(6px);
  pointer-events: none;
}
.viewport__hint-keys {
  color: var(--text-2);
  font-size: 10px;
}
.viewport__busy {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 16px;
  background: rgba(10, 17, 25, 0.92);
  border: 1px solid var(--accent-line);
  border-radius: var(--radius);
  font-size: 12px;
  color: var(--text-0);
}
.spinner {
  width: 13px;
  height: 13px;
  border: 2px solid var(--accent-dim);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.toast {
  position: absolute;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  max-width: 520px;
  padding: 7px 13px;
  font-size: 12px;
  border-radius: var(--radius);
  border: 1px solid var(--line-strong);
  background: rgba(10, 17, 25, 0.94);
  cursor: pointer;
  box-shadow: var(--shadow-panel);
}
.toast--success {
  border-color: rgba(55, 224, 200, 0.4);
  color: var(--accent);
}
.toast--error {
  border-color: rgba(255, 111, 111, 0.45);
  color: #ffb3b3;
}
.toast--info {
  color: var(--text-1);
}
.toast__detail {
  margin: 6px 0 0;
  padding-left: 16px;
  color: var(--text-1);
  font-size: 11px;
  font-family: var(--font-mono);
}
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
.hero {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 24px;
  pointer-events: none;
}
.hero__card {
  width: min(460px, 100%);
  padding: 24px 26px;
  border-radius: 12px;
  border: 1px solid var(--accent-line);
  background: rgba(9, 16, 24, 0.86);
  backdrop-filter: blur(12px);
  box-shadow: 0 20px 52px rgba(0, 0, 0, 0.52);
  pointer-events: auto;
  text-align: center;
}
.hero__eyebrow {
  font-size: 10px;
  letter-spacing: 0.14em;
  color: var(--accent);
}
.hero__title {
  margin: 8px 0 8px;
  font-size: 20px;
  font-weight: 600;
  color: var(--text-0);
  letter-spacing: 0.01em;
}
.hero__sub {
  margin: 0 0 20px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-1);
}
.hero__actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.hero__btn {
  width: 100%;
  height: 36px;
  justify-content: center;
  font-size: 12.5px;
}
.hero__datasets {
  margin-top: 12px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 5px;
}
.hero__datasets-label {
  font-size: 10.5px;
  color: var(--text-2);
}
.dataset-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  font-size: 10.5px;
  color: var(--text-1);
  border: 1px solid var(--line);
  border-radius: 999px;
  background: rgba(16, 26, 38, 0.72);
  cursor: pointer;
  transition: all 0.14s ease;
}
.dataset-pill:hover {
  border-color: var(--accent-line);
  color: var(--accent);
}
.dataset-pill span {
  font-size: 9.5px;
  color: var(--accent);
}
.hero__foot {
  margin-top: 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 10.5px;
  color: var(--text-2);
}
.hero__skip {
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-2);
  font-size: 10.5px;
  cursor: pointer;
  text-decoration: underline;
}
.hero__skip:hover {
  color: var(--text-0);
}
</style>
