<template>
  <div ref="wrap" class="mpr">
    <canvas
      ref="canvas"
      class="mpr__canvas"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointerleave="onPointerUp"
      @wheel.prevent="onWheel"
    />
    <div class="mpr__head">
      <span class="mpr__title">{{ title }}</span>
      <span class="mpr__meta mono">{{ slice?.label ?? '—' }}</span>
    </div>
    <template v-if="labels">
      <span class="mpr__edge mpr__edge--top mono">{{ labels.top }}</span>
      <span class="mpr__edge mpr__edge--bottom mono">{{ labels.bottom }}</span>
      <span class="mpr__edge mpr__edge--left mono">{{ labels.left }}</span>
      <span class="mpr__edge mpr__edge--right mono">{{ labels.right }}</span>
    </template>
    <div class="mpr__foot">
      <span class="mono">{{ valueLabel }}</span>
      <span class="mpr__hint">滚轮翻层 · 点击定位</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { MprAxis } from '@/core/imaging/mpr';
import { projectToSlice, pixelToWorld, sliceEdgeLabels } from '@/core/imaging/mpr';
import type { SliceView } from '@/core/imaging/types';
import { sliceToRGBA } from '@/core/imaging/window';
import {
  crosshairWorld,
  currentSlice,
  moveCrosshairTo,
  shiftSlice,
  valueAtCrosshair,
} from '@/app/imagingService';
import { useImagingStore } from '@/stores/useImagingStore';

const props = defineProps<{ axis: MprAxis; title: string }>();

const imaging = useImagingStore();
const wrap = ref<HTMLElement | null>(null);
const canvas = ref<HTMLCanvasElement | null>(null);

let ctx: CanvasRenderingContext2D | null = null;
let offscreen: HTMLCanvasElement | null = null;
let imageData: ImageData | null = null;
let observer: ResizeObserver | null = null;
/** 上一次绘制用的布局，供指针事件反算像素坐标 */
let layout = { dx: 0, dy: 0, scaleX: 1, scaleY: 1, cols: 1, rows: 1 };

const slice = ref<SliceView | null>(null);
const labels = computed(() => (slice.value ? sliceEdgeLabels(slice.value) : null));
const valueLabel = computed(() => {
  const v = valueAtCrosshair();
  if (v === null) return '—';
  const unit = imaging.volume?.valueUnit === 'HU' ? ' HU' : '';
  return `${v.toFixed(0)}${unit}`;
});

function draw(): void {
  const el = canvas.value;
  const host = wrap.value;
  if (!el || !host) return;
  if (!ctx) ctx = el.getContext('2d');

  const rect = host.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return;

  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pixelW = Math.round(rect.width * dpr);
  const pixelH = Math.round(rect.height * dpr);
  // 只在尺寸真的变了才重设尺寸：给 canvas.width 赋同值也会重新分配位图并清空，
  // 而十字线拖拽时每帧都会重绘三张图，白付这笔开销会让拖拽明显发涩
  if (el.width !== pixelW || el.height !== pixelH) {
    el.width = pixelW;
    el.height = pixelH;
    el.style.width = `${rect.width}px`;
    el.style.height = `${rect.height}px`;
  }

  const c = ctx;
  if (!c) return;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.fillStyle = '#05090e';
  c.fillRect(0, 0, rect.width, rect.height);

  const current = currentSlice(props.axis);
  slice.value = current;
  if (!current) {
    c.fillStyle = '#6d8299';
    // canvas 的 font 解析不了 CSS 变量，必须写具体字体栈，否则设置无效
    c.font = '12px system-ui, -apple-system, "Segoe UI", sans-serif';
    c.fillText('尚未载入体数据', 16, 28);
    return;
  }

  // 切片必须按物理尺寸等比显示，否则各向异性数据会被压扁
  const physW = current.cols * Math.hypot(...current.colStep);
  const physH = current.rows * Math.hypot(...current.rowStep);
  const pad = 18;
  const scale = Math.min((rect.width - pad * 2) / physW, (rect.height - pad * 2) / physH);
  const drawW = physW * scale;
  const drawH = physH * scale;
  const dx = (rect.width - drawW) / 2;
  const dy = (rect.height - drawH) / 2;

  if (!imageData || imageData.width !== current.cols || imageData.height !== current.rows) {
    imageData = new ImageData(current.cols, current.rows);
    offscreen = document.createElement('canvas');
    offscreen.width = current.cols;
    offscreen.height = current.rows;
  }
  sliceToRGBA(current.values, imageData.data, imaging.window);
  const offCtx = offscreen!.getContext('2d')!;
  offCtx.putImageData(imageData, 0, 0);

  c.imageSmoothingEnabled = true;
  c.imageSmoothingQuality = 'high';
  c.drawImage(offscreen!, dx, dy, drawW, drawH);

  const scaleX = drawW / current.cols;
  const scaleY = drawH / current.rows;
  layout = { dx, dy, scaleX, scaleY, cols: current.cols, rows: current.rows };

  const world = crosshairWorld();
  if (world) {
    const { col, row } = projectToSlice(current, world);
    const sx = dx + (col + 0.5) * scaleX;
    const sy = dy + (row + 0.5) * scaleY;
    c.save();
    c.strokeStyle = 'rgba(55, 224, 200, 0.85)';
    c.lineWidth = 1;
    c.setLineDash([4, 3]);
    c.beginPath();
    c.moveTo(sx, dy);
    c.lineTo(sx, dy + drawH);
    c.moveTo(dx, sy);
    c.lineTo(dx + drawW, sy);
    c.stroke();
    c.setLineDash([]);
    c.strokeStyle = 'rgba(255, 200, 87, 0.9)';
    c.beginPath();
    c.arc(sx, sy, 3, 0, Math.PI * 2);
    c.stroke();
    c.restore();
  }

  c.strokeStyle = 'rgba(42, 59, 78, 0.9)';
  c.lineWidth = 1;
  c.strokeRect(dx + 0.5, dy + 0.5, drawW - 1, drawH - 1);
}

function pointerToWorld(event: PointerEvent): void {
  if (!slice.value) return;
  const rect = canvas.value!.getBoundingClientRect();
  const px = event.clientX - rect.left - layout.dx;
  const py = event.clientY - rect.top - layout.dy;
  if (px < 0 || py < 0 || px > layout.scaleX * layout.cols || py > layout.scaleY * layout.rows) return;
  const col = px / layout.scaleX - 0.5;
  const row = py / layout.scaleY - 0.5;
  moveCrosshairTo(
    pixelToWorld(slice.value, Math.min(layout.cols - 1, Math.max(0, col)), Math.min(layout.rows - 1, Math.max(0, row))),
  );
}

let dragging = false;

function onPointerDown(event: PointerEvent): void {
  dragging = true;
  (event.target as HTMLElement).setPointerCapture(event.pointerId);
  pointerToWorld(event);
}

function onPointerMove(event: PointerEvent): void {
  if (!dragging) return;
  pointerToWorld(event);
}

function onPointerUp(event: PointerEvent): void {
  if (!dragging) return;
  dragging = false;
  (event.target as HTMLElement).releasePointerCapture?.(event.pointerId);
}

function onWheel(event: WheelEvent): void {
  shiftSlice(props.axis, event.deltaY > 0 ? 1 : -1);
}

watch(
  () => [imaging.crosshair, imaging.window, imaging.volume] as const,
  () => draw(),
  { deep: true },
);

onMounted(() => {
  draw();
  observer = new ResizeObserver(() => draw());
  if (wrap.value) observer.observe(wrap.value);
});

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
  imageData = null;
  offscreen = null;
  ctx = null;
});

defineExpose({ draw });
</script>

<style scoped>
.mpr {
  position: relative;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: #05090e;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}
.mpr__canvas {
  display: block;
  width: 100%;
  height: 100%;
  cursor: crosshair;
  /* 触控板/触屏上拖拽定位时不要触发页面滚动与文本选择 */
  touch-action: none;
  user-select: none;
}
.mpr__head {
  position: absolute;
  top: 8px;
  left: 10px;
  right: 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  pointer-events: none;
}
.mpr__title {
  font-size: 11.5px;
  color: var(--accent);
  letter-spacing: 0.04em;
}
.mpr__meta {
  font-size: 10.5px;
  color: var(--text-2);
}
.mpr__edge {
  position: absolute;
  font-size: 10px;
  color: rgba(55, 224, 200, 0.55);
  pointer-events: none;
}
.mpr__edge--top {
  top: 28px;
  left: 50%;
  transform: translateX(-50%);
}
.mpr__edge--bottom {
  bottom: 26px;
  left: 50%;
  transform: translateX(-50%);
}
.mpr__edge--left {
  left: 6px;
  top: 50%;
  transform: translateY(-50%);
}
.mpr__edge--right {
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
}
.mpr__foot {
  position: absolute;
  bottom: 6px;
  left: 10px;
  right: 10px;
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 10.5px;
  color: var(--text-1);
  pointer-events: none;
}
.mpr__hint {
  color: var(--text-2);
  font-size: 10px;
}
</style>
