<template>
  <div class="shell">
    <TopBar class="shell__top" />
    <LeftPanel class="shell__left" />
    <main class="shell__center">
      <Viewport />
      <ImagingWorkspace v-if="imaging.mode === 'imaging'" />
    </main>
    <RightPanel class="shell__right" />
    <StatusBar class="shell__status" />
  </div>
</template>

<script setup lang="ts">
import TopBar from '@/ui/layout/TopBar.vue';
import LeftPanel from '@/ui/layout/LeftPanel.vue';
import RightPanel from '@/ui/layout/RightPanel.vue';
import StatusBar from '@/ui/layout/StatusBar.vue';
import Viewport from '@/ui/panes/Viewport.vue';
import ImagingWorkspace from '@/ui/imaging/ImagingWorkspace.vue';
import { useImagingStore } from '@/stores/useImagingStore';

const imaging = useImagingStore();
</script>

<style scoped>
.shell {
  display: grid;
  grid-template-columns: 272px minmax(0, 1fr) 316px;
  grid-template-rows: 52px minmax(0, 1fr) 26px;
  grid-template-areas:
    'top top top'
    'left center right'
    'status status status';
  height: 100%;
  background: var(--bg-0);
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
    grid-template-columns: 232px minmax(0, 1fr) 280px;
  }
}
</style>
