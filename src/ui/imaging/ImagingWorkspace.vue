<template>
  <section class="imaging">
    <header class="imaging__bar">
      <div class="imaging__title">
        <span class="imaging__badge mono">MPR</span>
        <strong>{{ imaging.volume?.name ?? '影像工作区' }}</strong>
        <span class="mono imaging__dim">{{ dimsText }}</span>
      </div>
      <div class="imaging__actions">
        <button
          v-if="imaging.hasVolume"
          class="btn"
          :class="{ 'btn--active': quad4 === 'vr' }"
          @click="quad4 = quad4 === 'vr' ? 'info' : 'vr'"
        >
          {{ quad4 === 'vr' ? '查看体数据信息' : '3D 体渲染' }}
        </button>
        <button class="btn" :disabled="!imaging.hasVolume" @click="fitAll">重置定位</button>
        <button class="btn" @click="imaging.setMode('model')">返回三维</button>
      </div>
    </header>

    <div class="imaging__grid">
      <MprCanvas :axis="2" title="轴位 Axial" />
      <MprCanvas :axis="1" title="冠状位 Coronal" />
      <MprCanvas :axis="0" title="矢状位 Sagittal" />
      <div class="quad4">
        <VolumeRenderView v-if="imaging.hasVolume" v-show="quad4 === 'vr'" />
        <aside v-show="!imaging.hasVolume || quad4 === 'info'" class="info">
        <template v-if="imaging.volume">
          <h3 class="info__title">体数据</h3>
          <dl class="info__list mono">
            <div><dt>来源</dt><dd :title="imaging.volume.name">{{ imaging.volume.name }}</dd></div>
            <div><dt>格式</dt><dd>{{ imaging.volume.format }} · {{ imaging.volume.modality }}</dd></div>
            <div><dt>维度</dt><dd>{{ dimsText }}</dd></div>
            <div><dt>间距</dt><dd>{{ spacingText }}</dd></div>
            <div><dt>尺寸</dt><dd>{{ sizeText }}</dd></div>
            <div>
              <dt>值域</dt>
              <dd>{{ Math.round(imaging.volume.min) }} ~ {{ Math.round(imaging.volume.max) }} {{ unit }}</dd>
            </div>
            <div><dt>解析</dt><dd>{{ imaging.volume.parseMs.toFixed(0) }} ms</dd></div>
          </dl>

          <h3 class="info__title">说明</h3>
          <ul class="info__notes">
            <li v-for="(note, i) in imaging.volume.notes" :key="i">{{ note }}</li>
          </ul>

          <template v-if="imaging.volume.warnings.length">
            <h3 class="info__title info__title--warn">需要注意</h3>
            <ul class="info__notes info__notes--warn">
              <li v-for="(w, i) in imaging.volume.warnings" :key="i">{{ w }}</li>
            </ul>
          </template>

          <template v-if="imaging.reconstruction">
            <h3 class="info__title">上次重建</h3>
            <dl class="info__list mono">
              <div><dt>三角面</dt><dd>{{ imaging.reconstruction.triangles.toLocaleString() }}</dd></div>
              <div><dt>阈值</dt><dd>{{ Math.round(imaging.reconstruction.isoValue) }}{{ unit }}</dd></div>
              <div><dt>步长</dt><dd>{{ imaging.reconstruction.step }}</dd></div>
              <div><dt>耗时</dt><dd>{{ imaging.reconstruction.ms.toFixed(0) }} ms</dd></div>
            </dl>
          </template>
        </template>
        <p v-else class="info__empty">
          在左侧「医学影像」面板载入示例 CTA 或自己的 DICOM 序列，三个视图会同步显示。
        </p>
        </aside>
      </div>
    </div>

    <div v-if="imaging.loading" class="imaging__mask">
      <span class="spinner" />
      <span>{{ imaging.loadStage }}</span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import MprCanvas from './MprCanvas.vue';
import VolumeRenderView from './VolumeRenderView.vue';
import { useImagingStore } from '@/stores/useImagingStore';
import { getVolume, moveCrosshairTo } from '@/app/imagingService';
import { volumeCenterLps } from '@/core/imaging/volume';

const imaging = useImagingStore();
const quad4 = ref<'vr' | 'info'>('vr');

const unit = computed(() => (imaging.volume?.valueUnit === 'HU' ? 'HU' : ''));
const dimsText = computed(() => (imaging.volume ? imaging.volume.dims.join(' × ') : '—'));
const spacingText = computed(() =>
  imaging.volume
    ? imaging.volume.spacing.map((v) => v.toFixed(2)).join(' × ') + ' mm'
    : '—',
);
const sizeText = computed(() =>
  imaging.volume ? imaging.volume.sizeMm.map((v) => v.toFixed(0)).join(' × ') + ' mm' : '—',
);

function fitAll(): void {
  const vol = getVolume();
  // 定位乱了以后最常用的操作：回到体积中心
  if (vol) moveCrosshairTo(volumeCenterLps(vol));
}
</script>

<style scoped>
.imaging {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-0);
  z-index: 6;
}
.imaging__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 40px;
  padding: 0 14px;
  border-bottom: 1px solid var(--line);
  background: var(--bg-1);
}
.imaging__title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-1);
  min-width: 0;
}
.imaging__title strong {
  color: var(--text-0);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.imaging__badge {
  padding: 1px 6px;
  font-size: 10px;
  color: var(--accent);
  border: 1px solid var(--accent-line);
  border-radius: 3px;
}
.imaging__dim {
  font-size: 10.5px;
  color: var(--text-2);
}
.imaging__actions {
  display: flex;
  gap: 6px;
}
.imaging__grid {
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr) minmax(0, 1fr);
  gap: 8px;
  padding: 8px;
  min-height: 0;
}
.quad4 {
  position: relative;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}
.quad4 > .info {
  flex: 1;
  min-height: 0;
  border: none;
}
.info {
  overflow-y: auto;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-1);
  font-size: 11.5px;
}
.info__title {
  margin: 0 0 5px;
  font-size: 10px;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--text-2);
  font-weight: 600;
}
.info__title:not(:first-child) {
  margin-top: 12px;
}
.info__title--warn {
  color: var(--warn);
}
.info__list {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
}
.info__list > div {
  display: flex;
  gap: 8px;
}
.info__list dt {
  flex: 0 0 42px;
  color: var(--text-2);
}
.info__list dd {
  margin: 0;
  color: var(--text-0);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.info__notes {
  margin: 0;
  padding-left: 14px;
  color: var(--text-1);
  font-size: 11px;
  line-height: 1.7;
}
.info__notes--warn {
  color: var(--warn);
}
.info__empty {
  margin: 0;
  color: var(--text-2);
  line-height: 1.8;
}
.imaging__mask {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  font-size: 12px;
  color: var(--text-0);
  background: rgba(5, 9, 14, 0.72);
  backdrop-filter: blur(2px);
}
.spinner {
  width: 13px;
  height: 13px;
  border: 2px solid var(--accent-dim);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
