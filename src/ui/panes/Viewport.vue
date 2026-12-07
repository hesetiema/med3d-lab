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

    <div class="viewport__hint mono">
      {{ tool.hint }}
      <span class="viewport__hint-keys">R 复位 · F 适配 · Esc 取消</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { mountEngine, type EngineBridge } from '@/app/engineBridge';
import { useSceneStore } from '@/stores/useSceneStore';
import { useToolStore } from '@/stores/useToolStore';

const host = ref<HTMLElement | null>(null);
const scene = useSceneStore();
const tool = useToolStore();
let engine: EngineBridge | null = null;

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
</style>
