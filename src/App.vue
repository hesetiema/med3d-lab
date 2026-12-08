<template>
  <div class="shell" :class="{ 'shell--compact-right': !showRight }">
    <TopBar class="shell__top" />
    <LeftPanel class="shell__left" />
    <main class="shell__center">
      <Viewport />
      <ImagingWorkspace v-if="imaging.mode === 'imaging'" />
    </main>
    <RightPanel v-show="showRight" class="shell__right" />
    <StatusBar class="shell__status" />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import TopBar from '@/ui/layout/TopBar.vue';
import LeftPanel from '@/ui/layout/LeftPanel.vue';
import RightPanel from '@/ui/layout/RightPanel.vue';
import StatusBar from '@/ui/layout/StatusBar.vue';
import Viewport from '@/ui/panes/Viewport.vue';
import ImagingWorkspace from '@/ui/imaging/ImagingWorkspace.vue';
import { useImagingStore } from '@/stores/useImagingStore';
import { useSceneStore } from '@/stores/useSceneStore';

const imaging = useImagingStore();
const scene = useSceneStore();

// 空场景首页隐藏右侧空状态面板，把 80%+ 空间留给 3D 视口与核心引导；加载任意模型后自动展开
const showRight = computed(() => scene.models.length > 0 && imaging.mode === 'model');
</script>

<style scoped>
.shell {
  display: grid;
  grid-template-columns: 248px minmax(0, 1fr) 308px;
  grid-template-rows: 52px minmax(0, 1fr) 26px;
  grid-template-areas:
    'top top top'
    'left center right'
    'status status status';
  height: 100%;
  background: var(--bg-0);
}
.shell--compact-right {
  grid-template-columns: 248px minmax(0, 1fr) 0px;
}
.shell__top {
  grid-area: top;
}
.shell__left {
  grid-area: left;
  min-height: 0;
}
.shell__center {
  grid-area: center;
  position: relative;
  min-width: 0;
  min-height: 0;
}
.shell__right {
  grid-area: right;
  min-height: 0;
}
.shell__status {
  grid-area: status;
}

@media (max-width: 1180px) {
  .shell {
    grid-template-columns: 224px minmax(0, 1fr) 276px;
  }
  .shell--compact-right {
    grid-template-columns: 224px minmax(0, 1fr) 0px;
  }
}
</style>
