<template>
  <aside class="panel panel--left">
    <PanelSection title="模型树">
      <template #actions>
        <span class="chip mono">{{ scene.models.length }}</span>
      </template>
      <ModelTree />
    </PanelSection>
    <PanelSection title="导入模型">
      <ImportPanel />
    </PanelSection>
    <PanelSection title="医学影像（DICOM / MPR）" :default-collapsed="imaging.mode !== 'imaging'">
      <template #actions>
        <span v-if="imaging.volume" class="chip mono">{{ imaging.volume.format }}</span>
      </template>
      <ImagingPanel />
    </PanelSection>
  </aside>
</template>

<script setup lang="ts">
import PanelSection from '@/ui/widgets/PanelSection.vue';
import ImportPanel from '@/ui/panes/ImportPanel.vue';
import ImagingPanel from '@/ui/panes/ImagingPanel.vue';
import ModelTree from '@/ui/panes/ModelTree.vue';
import { useSceneStore } from '@/stores/useSceneStore';
import { useImagingStore } from '@/stores/useImagingStore';

const scene = useSceneStore();
const imaging = useImagingStore();
</script>

<style scoped>
.panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  background: var(--bg-1);
}
.panel--left {
  border-right: 1px solid var(--line);
}
</style>
