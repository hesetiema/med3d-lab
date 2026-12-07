<template>
  <label class="slider">
    <span class="slider__label">
      {{ label }}
      <span class="slider__value mono">{{ display }}</span>
    </span>
    <input
      type="range"
      :min="min"
      :max="max"
      :step="step"
      :value="modelValue"
      @input="onInput"
    />
  </label>
</template>

<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    label: string;
    modelValue: number;
    min: number;
    max: number;
    step?: number;
    unit?: string;
    digits?: number;
  }>(),
  { step: 1, unit: '', digits: 0 },
);

const emit = defineEmits<{ 'update:modelValue': [value: number] }>();

const display = computed(() => `${props.modelValue.toFixed(props.digits)}${props.unit}`);

function onInput(event: Event): void {
  emit('update:modelValue', Number((event.target as HTMLInputElement).value));
}
</script>

<style scoped>
.slider {
  display: block;
  padding: 5px 0;
}
.slider__label {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  font-size: 11.5px;
  color: var(--text-1);
  margin-bottom: 3px;
}
.slider__value {
  color: var(--text-0);
  font-size: 11px;
}
input[type='range'] {
  width: 100%;
  height: 3px;
  appearance: none;
  background: var(--line-strong);
  border-radius: 2px;
  outline: none;
}
input[type='range']::-webkit-slider-thumb {
  appearance: none;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-dim);
  cursor: pointer;
  transition: box-shadow 0.15s ease;
}
input[type='range']::-webkit-slider-thumb:hover {
  box-shadow: 0 0 0 5px var(--accent-dim);
}
</style>
