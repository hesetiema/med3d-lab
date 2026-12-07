<template>
  <div class="measure">
    <div class="tools">
      <button
        v-for="option in toolOptions"
        :key="option.id"
        class="tool"
        :class="{ 'tool--active': tool.activeTool === option.id }"
        @click="tool.setTool(option.id)"
      >
        <span class="tool__icon">{{ option.icon }}</span>
        <span>{{ option.label }}</span>
      </button>
    </div>

    <p class="hint">{{ tool.hint }}</p>

    <div v-if="tool.annotations.length" class="list">
      <div v-for="item in sorted" :key="item.id" class="item">
        <span class="item__kind" :class="`item__kind--${item.kind}`">
          {{ kindLabel[item.kind] }}
        </span>
        <input
          class="item__name"
          :value="item.label"
          @change="(e) => rename(item.id, (e.target as HTMLInputElement).value)"
        />
        <b v-if="item.value !== null" class="item__value mono">
          {{ item.kind === 'angle' ? item.value.toFixed(1) + '°' : item.value.toFixed(2) + ' mm' }}
        </b>
        <button class="item__del" @click="tool.removeAnnotation(item.id)">×</button>
      </div>
    </div>

    <p v-else class="empty">尚无测量与标记。选择工具后在模型表面单击即可。</p>

    <div v-if="tool.annotations.length" class="footer">
      <button class="btn btn--ghost btn--danger" @click="tool.clearAnnotations()">清空全部</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useToolStore } from '@/stores/useToolStore';
import type { ToolId } from '@/engine/types';

const tool = useToolStore();

const toolOptions: Array<{ id: ToolId; label: string; icon: string }> = [
  { id: 'orbit', label: '浏览', icon: '◎' },
  { id: 'measure-distance', label: '测距', icon: '↔' },
  { id: 'measure-angle', label: '测角', icon: '∠' },
  { id: 'marker', label: '标记', icon: '⚑' },
];

const kindLabel = { distance: '距离', angle: '角度', marker: '标记' } as const;

const sorted = computed(() => [...tool.annotations].reverse());

function rename(id: string, name: string): void {
  const trimmed = name.trim();
  if (trimmed) tool.renameAnnotation(id, trimmed);
}
</script>

<style scoped>
.measure {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tools {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 4px;
}
.tool {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 5px 2px;
  font-size: 10.5px;
  color: var(--text-1);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
  transition: all 0.14s ease;
}
.tool:hover {
  border-color: var(--accent-line);
  color: var(--text-0);
}
.tool--active {
  color: var(--accent);
  border-color: var(--accent);
  background: var(--accent-dim);
}
.tool__icon {
  font-size: 13px;
  line-height: 1;
}
.hint {
  margin: 0;
  font-size: 10.5px;
  color: var(--text-2);
}
.list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.item {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 3px 5px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.item__kind {
  flex: none;
  font-size: 9.5px;
  padding: 0 4px;
  border-radius: 2px;
  color: var(--text-2);
  background: var(--bg-3);
}
.item__kind--distance,
.item__kind--angle {
  color: var(--accent);
}
.item__kind--marker {
  color: var(--warn);
}
.item__name {
  flex: 1;
  min-width: 0;
  padding: 1px 3px;
  font-size: 11px;
  color: var(--text-0);
  background: transparent;
  border: 1px solid transparent;
  border-radius: 2px;
}
.item__name:hover,
.item__name:focus {
  border-color: var(--line-strong);
  background: var(--bg-1);
  outline: none;
}
.item__value {
  flex: none;
  font-size: 11px;
  color: var(--accent);
}
.item__del {
  flex: none;
  width: 16px;
  height: 16px;
  line-height: 1;
  color: var(--text-2);
  border-radius: 2px;
}
.item__del:hover {
  color: var(--danger);
  background: rgba(255, 111, 111, 0.12);
}
.empty {
  margin: 0;
  font-size: 10.5px;
  color: var(--text-2);
  line-height: 1.7;
}
.footer {
  display: flex;
  justify-content: flex-end;
}
</style>
