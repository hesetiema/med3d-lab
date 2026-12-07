<template>
  <div class="clip">
    <div class="clip__toggle">
      <button class="btn" :class="{ 'btn--active': clipping.enabled }" @click="clipping.toggle()">
        {{ clipping.enabled ? '剖切已开启' : '开启剖切' }}
      </button>
      <button class="btn btn--ghost" :disabled="!clipping.enabled" @click="reset">重置平面</button>
    </div>

    <template v-if="clipping.enabled">
      <SliderRow
        label="法线俯仰"
        :model-value="clipping.pitch"
        :min="-90"
        :max="90"
        unit="°"
        @update:model-value="(v) => clipping.setNormal(v, clipping.yaw)"
      />
      <SliderRow
        label="法线偏航"
        :model-value="clipping.yaw"
        :min="-180"
        :max="180"
        unit="°"
        @update:model-value="(v) => clipping.setNormal(clipping.pitch, v)"
      />
      <SliderRow
        label="平面偏移"
        :model-value="clipping.offset"
        :min="-100"
        :max="100"
        unit=" mm"
        @update:model-value="clipping.setOffset"
      />

      <div class="clip__outline">
        <span>显示截面轮廓线</span>
        <input type="checkbox" :checked="clipping.showOutline" @change="clipping.toggleOutline()" />
      </div>

      <div v-if="clipping.section" class="stats">
        <p class="stats__title">选中模型的截面</p>
        <div class="stats__row">
          <span>截面线段</span><b class="mono">{{ clipping.section.segments }}</b>
        </div>
        <div class="stats__row">
          <span>闭合轮廓</span><b class="mono">{{ clipping.section.loops }}</b>
        </div>
        <div class="stats__row">
          <span>截面周长</span><b class="mono">{{ clipping.section.perimeter.toFixed(2) }} mm</b>
        </div>
        <div class="stats__row">
          <span>截面面积</span><b class="mono">{{ clipping.section.netArea.toFixed(2) }} mm²</b>
        </div>
        <div class="stats__row">
          <span>计算耗时</span><b class="mono">{{ clipping.section.computeMs }} ms</b>
        </div>
        <p v-if="clipping.section.hasOpenEnds" class="stats__warn">
          检测到开放轮廓：模型非闭合或平面正好切在边界，截面面积仅供参考。
        </p>
      </div>

      <p class="tip">
        当前为<strong>视觉剖切</strong>：通过 clippingPlanes 丢弃片段并叠加截面轮廓，
        不修改原始网格。真正切开网格走布尔运算（M3）。
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import SliderRow from '@/ui/widgets/SliderRow.vue';
import { useClippingStore } from '@/stores/useClippingStore';

const clipping = useClippingStore();

function reset(): void {
  clipping.reset();
}
</script>

<style scoped>
.clip {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.clip__toggle {
  display: flex;
  gap: 6px;
}
.clip__toggle .btn {
  flex: 1;
  justify-content: center;
}
.clip__outline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 0;
  font-size: 11.5px;
  color: var(--text-1);
}
.stats {
  margin-top: 4px;
  padding: 7px 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--bg-2);
}
.stats__row {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-2);
  padding: 1.5px 0;
}
.stats__row b {
  color: var(--text-0);
  font-weight: 500;
}
.stats__title {
  margin: 0 0 3px;
  font-size: 10px;
  letter-spacing: 0.08em;
  color: var(--text-2);
  text-transform: uppercase;
}
.stats__warn {
  margin: 6px 0 0;
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--warn);
}
.tip {
  margin: 4px 0 0;
  font-size: 10.5px;
  line-height: 1.7;
  color: var(--text-2);
}
.tip strong {
  color: var(--text-1);
  font-weight: 500;
}
</style>
