<template>
  <aside class="panel panel--right">
    <PanelSection title="模型信息">
      <InspectorPanel />
    </PanelSection>
    <PanelSection title="剖切与截面">
      <ClippingPanel />
    </PanelSection>
    <PanelSection title="布尔与干涉">
      <BooleanPanel />
    </PanelSection>
    <PanelSection title="几何分析（曲率 / 厚度）">
      <AnalysisPanel />
    </PanelSection>
    <PanelSection title="导出（STL / OBJ / PLY）">
      <ExportPanel />
    </PanelSection>
    <PanelSection title="着色器与渲染效果">
      <ShaderPanel />
    </PanelSection>
    <PanelSection title="测量与标记">
      <MeasurePanel />
    </PanelSection>
    <PanelSection title="性能">
      <PerfPanel />
    </PanelSection>
  </aside>
</template>

<script setup lang="ts">
import PanelSection from '@/ui/widgets/PanelSection.vue';
import InspectorPanel from '@/ui/panes/InspectorPanel.vue';
import ClippingPanel from '@/ui/panes/ClippingPanel.vue';
import BooleanPanel from '@/ui/panes/BooleanPanel.vue';
import AnalysisPanel from '@/ui/panes/AnalysisPanel.vue';
import ExportPanel from '@/ui/panes/ExportPanel.vue';
import ShaderPanel from '@/ui/panes/ShaderPanel.vue';
import MeasurePanel from '@/ui/panes/MeasurePanel.vue';
import PerfPanel from '@/ui/panes/PerfPanel.vue';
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
.panel--right {
  border-left: 1px solid var(--line);
}
</style>
