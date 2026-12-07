<template>
  <div class="tree">
    <p v-if="!scene.models.length" class="tree__empty">
      暂无模型<br /><span>从上方样本库加载，或导入本地网格文件</span>
    </p>

    <ul v-else class="tree__list">
      <li
        v-for="model in scene.models"
        :key="model.id"
        class="node"
        :class="{ 'node--active': model.id === scene.selectedId }"
        @click="select(model.id)"
      >
        <button
          class="node__eye"
          :class="{ 'node__eye--off': !model.visible }"
          :title="model.visible ? '隐藏' : '显示'"
          @click.stop="toggleVisible(model.id, model.visible)"
        >
          <span class="dot" />
        </button>

        <div class="node__body">
          <div class="node__title">
            <span class="node__name">{{ model.name }}</span>
            <span class="chip">{{ kindLabel[model.kind] }}</span>
          </div>
          <div class="node__meta mono">
            {{ model.stats.triangleCount.toLocaleString() }} 面 ·
            {{ model.stats.size.map((v) => v.toFixed(0)).join('×') }} mm
          </div>
        </div>

        <button class="node__remove" title="移除模型" @click.stop="remove(model.id)">×</button>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { getEngine } from '@/app/engineBridge';
import { useSceneStore } from '@/stores/useSceneStore';
import type { ModelKind } from '@/engine/types';

const scene = useSceneStore();

const kindLabel: Record<ModelKind, string> = {
  bone: '骨骼',
  implant: '植入物',
  phantom: '体模',
  other: '其他',
};

function select(id: string): void {
  getEngine().selectModel(id);
}

function toggleVisible(id: string, visible: boolean): void {
  getEngine().setVisible(id, !visible);
}

function remove(id: string): void {
  getEngine().removeModel(id);
}
</script>

<style scoped>
.tree__empty {
  margin: 0;
  padding: 14px 4px;
  text-align: center;
  font-size: 11.5px;
  color: var(--text-2);
  line-height: 1.9;
}
.tree__empty span {
  font-size: 10.5px;
  opacity: 0.8;
}
.tree__list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.node {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 6px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: all 0.13s ease;
}
.node:hover {
  background: var(--bg-2);
}
.node--active {
  background: var(--accent-dim);
  border-color: var(--accent-line);
}
.node__eye {
  flex: none;
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  border: 1px solid var(--line-strong);
  border-radius: 3px;
}
.node__eye .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  transition: all 0.15s ease;
}
.node__eye--off .dot {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--text-2);
}
.node__body {
  flex: 1;
  min-width: 0;
}
.node__title {
  display: flex;
  align-items: center;
  gap: 5px;
}
.node__name {
  font-size: 12px;
  color: var(--text-0);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.node__meta {
  font-size: 10px;
  color: var(--text-2);
}
.node__remove {
  flex: none;
  width: 18px;
  height: 18px;
  line-height: 1;
  font-size: 13px;
  color: var(--text-2);
  border-radius: 3px;
  opacity: 0;
  transition: all 0.13s ease;
}
.node:hover .node__remove {
  opacity: 1;
}
.node__remove:hover {
  color: var(--danger);
  background: rgba(255, 111, 111, 0.12);
}
</style>
