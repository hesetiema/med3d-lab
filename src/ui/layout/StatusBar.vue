<template>
  <footer class="status">
    <div class="left">
      <span class="item"><i class="dot dot--ok" />单位 mm</span>
      <span class="item mono">模型 {{ scene.models.length }}</span>
      <span class="item mono">总面数 {{ scene.totalTriangles.toLocaleString() }}</span>
      <span v-if="scene.selected" class="item mono">
        选中 {{ scene.selected.name }}
      </span>
    </div>

    <div class="right">
      <span class="item mono">{{ scene.stats.drawCalls }} draws</span>
      <span class="item mono">{{ scene.stats.fps }} fps</span>
      <span class="item disclaimer">仅用于技术演示，不用于临床诊断或治疗决策</span>
    </div>
  </footer>
</template>

<script setup lang="ts">
import { useSceneStore } from '@/stores/useSceneStore';

const scene = useSceneStore();
</script>

<style scoped>
.status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 26px;
  padding: 0 14px;
  font-size: 10.5px;
  color: var(--text-2);
  border-top: 1px solid var(--line);
  background: #0a121a;
}
.left,
.right {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
}
.item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
}
.dot--ok {
  background: var(--ok);
  box-shadow: 0 0 5px rgba(109, 220, 138, 0.8);
}
.disclaimer {
  color: var(--text-2);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
