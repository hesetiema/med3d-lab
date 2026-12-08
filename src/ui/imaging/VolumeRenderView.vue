<template>
  <div class="vr">
    <div class="vr__bar">
      <span class="vr__badge mono">3D VR</span>
      <div class="vr__presets">
        <button
          v-for="p in presets"
          :key="p.id"
          class="vr__pill"
          :class="{ 'vr__pill--active': preset === p.id }"
          @click="preset = p.id"
        >
          {{ p.label }}
        </button>
      </div>
    </div>

    <div ref="host" class="vr__canvas" />

    <div v-if="imaging.volume" class="vr__controls">
      <label class="vr__ctrl">
        <span>阈值</span>
        <input v-model.number="thresholdShift" type="range" min="-0.2" max="0.45" step="0.01" />
      </label>
      <label class="vr__ctrl">
        <span>透明</span>
        <input v-model.number="opacityScale" type="range" min="0.2" max="2.5" step="0.05" />
      </label>
      <label class="vr__ctrl">
        <span>裁剪</span>
        <input v-model.number="clipZ" type="range" min="0.05" max="1" step="0.01" />
      </label>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { VolumeRenderer } from '@/engine/volume/VolumeRenderer';
import { TRANSFER_PRESETS, type TransferPresetId } from '@/core/imaging/transferFunction';
import { useImagingStore } from '@/stores/useImagingStore';
import { getVolume } from '@/app/imagingService';

const imaging = useImagingStore();
const host = ref<HTMLElement | null>(null);
const presets = TRANSFER_PRESETS;

const preset = ref<TransferPresetId>('bone');
const thresholdShift = ref(0);
const opacityScale = ref(1.0);
const clipZ = ref(1.0);

let vr: VolumeRenderer | null = null;

function currentOptions() {
  return {
    preset: preset.value,
    thresholdShift: thresholdShift.value,
    opacityScale: opacityScale.value,
    clipZ: clipZ.value,
  };
}

function syncVolume(): void {
  if (!vr) return;
  const vol = getVolume();
  if (vol && vol.meta.modality === 'MR') {
    preset.value = 'soft';
  } else if (vol) {
    preset.value = 'bone';
  }
  thresholdShift.value = 0;
  opacityScale.value = 1.0;
  clipZ.value = 1.0;
  vr.setVolume(vol, currentOptions());
}

onMounted(() => {
  if (!host.value) return;
  vr = new VolumeRenderer(host.value);
  syncVolume();
});

onBeforeUnmount(() => {
  vr?.dispose();
  vr = null;
});

watch(
  () => imaging.volume?.name,
  () => syncVolume(),
);

watch([preset, thresholdShift, opacityScale, clipZ], () => {
  vr?.updateOptions(currentOptions());
});
</script>

<style scoped>
.vr {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  background: #060b11;
  overflow: hidden;
}
.vr__bar {
  position: absolute;
  top: 8px;
  left: 8px;
  right: 8px;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  pointer-events: none;
}
.vr__badge {
  padding: 2px 6px;
  font-size: 10px;
  font-weight: 600;
  color: var(--accent);
  background: rgba(8, 14, 21, 0.78);
  border: 1px solid var(--accent-line);
  border-radius: 4px;
}
.vr__presets {
  display: flex;
  gap: 4px;
  pointer-events: auto;
}
.vr__pill {
  height: 22px;
  padding: 0 7px;
  font-size: 10.5px;
  color: var(--text-1);
  background: rgba(10, 18, 28, 0.82);
  border: 1px solid var(--line);
  border-radius: 4px;
  cursor: pointer;
}
.vr__pill:hover {
  border-color: var(--accent-line);
  color: var(--text-0);
}
.vr__pill--active {
  color: var(--accent);
  border-color: var(--accent-line);
  background: rgba(55, 224, 200, 0.14);
}
.vr__canvas {
  flex: 1;
  min-height: 0;
  width: 100%;
  height: 100%;
}
.vr__controls {
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 8px;
  z-index: 2;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: rgba(8, 14, 21, 0.78);
  backdrop-filter: blur(6px);
}
.vr__ctrl {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 10px;
  color: var(--text-1);
}
.vr__ctrl input {
  flex: 1;
  min-width: 0;
  accent-color: var(--accent);
}
</style>
