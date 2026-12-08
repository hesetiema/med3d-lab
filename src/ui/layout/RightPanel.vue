<template>
  <aside class="panel panel--right">
    <nav class="tabs" role="tablist" aria-label="右侧工具栏">
      <button
        v-for="item in PRIMARY_TABS"
        :key="item.id"
        class="tab"
        :class="{ 'tab--active': active === item.id }"
        role="tab"
        :aria-selected="active === item.id"
        @click="active = item.id"
      >
        {{ item.label }}
      </button>
      <button
        class="tab"
        :class="{ 'tab--active': isMoreActive }"
        role="tab"
        :aria-selected="isMoreActive"
        @click="active = lastMore"
      >
        更多
      </button>
    </nav>

    <!-- 更多扩展工具子切换条（仅在“更多”层级时显示） -->
    <div v-if="isMoreActive" class="subtabs">
      <button
        v-for="item in MORE_TABS"
        :key="item.id"
        class="subtab"
        :class="{ 'subtab--active': active === item.id }"
        @click="selectMore(item.id)"
      >
        {{ item.label }}
      </button>
    </div>

    <div class="panel__scroll">
      <div v-show="active === 'inspect'" class="pane">
        <InspectorPanel />
      </div>
      <div v-show="active === 'clip'" class="pane">
        <ClippingPanel />
      </div>
      <div v-show="active === 'boolean'" class="pane">
        <BooleanPanel />
      </div>
      <div v-show="active === 'measure'" class="pane">
        <MeasurePanel />
      </div>
      <div v-show="active === 'analysis'" class="pane">
        <AnalysisPanel />
      </div>
      <div v-show="active === 'shader'" class="pane">
        <ShaderPanel />
      </div>
      <div v-show="active === 'export'" class="pane">
        <ExportPanel />
      </div>
      <div v-show="active === 'perf'" class="pane">
        <PerfPanel />
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import InspectorPanel from '@/ui/panes/InspectorPanel.vue';
import ClippingPanel from '@/ui/panes/ClippingPanel.vue';
import BooleanPanel from '@/ui/panes/BooleanPanel.vue';
import AnalysisPanel from '@/ui/panes/AnalysisPanel.vue';
import ExportPanel from '@/ui/panes/ExportPanel.vue';
import ShaderPanel from '@/ui/panes/ShaderPanel.vue';
import MeasurePanel from '@/ui/panes/MeasurePanel.vue';
import PerfPanel from '@/ui/panes/PerfPanel.vue';

type PrimaryTab = 'inspect' | 'clip' | 'boolean' | 'measure';
type MoreTab = 'analysis' | 'shader' | 'export' | 'perf';
type TabId = PrimaryTab | MoreTab;

const PRIMARY_TABS: Array<{ id: PrimaryTab; label: string }> = [
  { id: 'inspect', label: '模型' },
  { id: 'clip', label: '剖切' },
  { id: 'boolean', label: '干涉' },
  { id: 'measure', label: '测量' },
];

const MORE_TABS: Array<{ id: MoreTab; label: string }> = [
  { id: 'analysis', label: '曲率 / 厚度' },
  { id: 'shader', label: '着色器 / OIT' },
  { id: 'export', label: '导出' },
  { id: 'perf', label: '性能基准' },
];

const active = ref<TabId>('inspect');
const lastMore = ref<MoreTab>('analysis');

const isMoreActive = computed(() =>
  MORE_TABS.some((t) => t.id === active.value),
);

function selectMore(id: MoreTab): void {
  lastMore.value = id;
  active.value = id;
}
</script>

<style scoped>
.panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  background: var(--bg-1);
}
.panel--right {
  border-left: 1px solid var(--line);
}
.tabs {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 3px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--line);
  background: var(--bg-0);
  flex: none;
}
.tab {
  height: 28px;
  padding: 0 4px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-2);
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  cursor: pointer;
  transition: all 0.15s ease;
}
.tab:hover {
  color: var(--text-0);
  background: rgba(255, 255, 255, 0.04);
}
.tab--active {
  color: var(--accent);
  background: rgba(55, 224, 200, 0.1);
  border-color: var(--accent-line);
}
.subtabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--line);
  background: rgba(8, 14, 21, 0.65);
  flex: none;
}
.subtab {
  height: 24px;
  font-size: 11px;
  color: var(--text-2);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
  cursor: pointer;
}
.subtab:hover {
  color: var(--text-0);
}
.subtab--active {
  color: var(--accent);
  border-color: var(--accent-line);
  background: rgba(55, 224, 200, 0.09);
}
.panel__scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
}
.pane {
  padding: 12px;
}
</style>
