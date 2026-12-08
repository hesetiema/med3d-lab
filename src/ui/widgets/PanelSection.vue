<template>
  <section class="section" :class="{ 'section--collapsed': collapsed }">
    <header class="section__head" @click="collapsed = !collapsed">
      <span class="section__dot" />
      <h2>{{ title }}</h2>
      <div class="section__actions" @click.stop>
        <slot name="actions" />
      </div>
      <span class="section__caret" :class="{ 'section__caret--open': !collapsed }">›</span>
    </header>
    <div v-show="!collapsed" class="section__body">
      <slot />
    </div>
  </section>
</template>

<script setup lang="ts">
import { ref } from 'vue';

const props = defineProps<{ title: string; defaultCollapsed?: boolean }>();
const collapsed = ref(props.defaultCollapsed ?? false);
</script>

<style scoped>
.section {
  border-bottom: 1px solid var(--line);
}
.section__head {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 12px;
  cursor: pointer;
  user-select: none;
}
.section__head:hover {
  background: rgba(255, 255, 255, 0.02);
}
.section__dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 6px var(--accent);
  flex: none;
}
h2 {
  flex: 1;
  margin: 0;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--text-1);
}
.section__actions {
  display: flex;
  gap: 4px;
}
.section__caret {
  color: var(--text-2);
  transition: transform 0.18s ease;
  font-size: 14px;
  line-height: 1;
  transform: rotate(90deg);
}
.section__caret--open {
  transform: rotate(270deg);
}
.section__body {
  padding: 2px 12px 12px;
}
</style>
