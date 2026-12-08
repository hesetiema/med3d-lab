<template>
  <header class="bar">
    <div class="brand" title="返回首页" @click="goHome">
      <div class="brand__mark">
        <span class="brand__glyph">M3</span>
      </div>
      <div class="brand__text">
        <h1>Med3D Workbench</h1>
        <p>Web 端医疗三维交互与手术规划平台</p>
      </div>
    </div>

    <div class="actions">
      <button
        v-if="showHomeBtn"
        class="btn btn--home"
        title="清空当前场景并返回初始首页"
        @click="goHome"
      >
        ← 返回首页
      </button>
      <div class="modes">
        <button
          class="mode"
          :class="{ 'mode--active': imaging.mode === 'model' }"
          @click="imaging.setMode('model')"
        >
          三维工作台
        </button>
        <button
          class="mode"
          :class="{ 'mode--active': imaging.mode === 'imaging' }"
          @click="imaging.setMode('imaging')"
        >
          影像 MPR
        </button>
      </div>
      <div class="group">
        <button class="btn" title="适配视图 (F)" @click="fit">适配视图</button>
        <button class="btn" title="复位视角 (R)" @click="reset">复位视角</button>
      </div>
      <div class="group">
        <button
          class="btn"
          :class="{ 'btn--active': scene.helpersVisible }"
          title="显示/隐藏地面网格"
          @click="scene.toggleHelpers()"
        >
          网格
        </button>
      </div>
      <div class="badge">技术演示 · 非临床用途</div>
    </div>
  </header>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { getEngine } from '@/app/engineBridge';
import { closeVolume } from '@/app/imagingService';
import { useSceneStore } from '@/stores/useSceneStore';
import { useImagingStore } from '@/stores/useImagingStore';

const scene = useSceneStore();
const imaging = useImagingStore();

const showHomeBtn = computed(
  () => scene.hasModels || imaging.mode === 'imaging' || scene.homeDismissed,
);

function goHome(): void {
  closeVolume();
  getEngine().clearScene();
}

function fit(): void {
  getEngine().fitView();
}
function reset(): void {
  getEngine().resetView();
}
</script>

<style scoped>
.bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  height: 52px;
  padding: 0 16px;
  border-bottom: 1px solid var(--line);
  background: linear-gradient(180deg, #0e1823, #0b131c);
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  cursor: pointer;
}
.btn--home {
  border-color: var(--accent-line);
  color: var(--accent);
}
.brand__mark {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: 7px;
  background: linear-gradient(145deg, rgba(55, 224, 200, 0.22), rgba(55, 224, 200, 0.05));
  border: 1px solid var(--accent-line);
}
.brand__glyph {
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 700;
  color: var(--accent);
  letter-spacing: -0.04em;
}
.brand__text h1 {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
}
.brand__text p {
  margin: 0;
  font-size: 10.5px;
  color: var(--text-2);
}
.modes {
  display: flex;
  padding: 2px;
  border: 1px solid var(--line-strong);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.mode {
  padding: 3px 10px;
  font-size: 11px;
  color: var(--text-2);
  border-radius: 3px;
  transition: all 0.15s ease;
}
.mode:hover {
  color: var(--text-0);
}
.mode--active {
  color: #05100f;
  background: var(--accent);
  font-weight: 600;
}
.actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.group {
  display: flex;
  gap: 4px;
}
.badge {
  padding: 3px 9px;
  font-size: 10px;
  letter-spacing: 0.06em;
  color: var(--warn);
  border: 1px solid rgba(255, 200, 87, 0.3);
  border-radius: 999px;
  background: rgba(255, 200, 87, 0.07);
}
</style>
