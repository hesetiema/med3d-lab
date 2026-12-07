/**
 * 加载 / 卸载泄漏回归的执行器（开发期，不进生产构建）。
 *
 * PERF-005 的验收口径是"连续加载并卸载模型 10 次后，renderer 几何体和纹理计数
 * 不持续累积"。单看这句话很容易做成一个**空断言**：如果每轮只加载一个立方体、
 * 什么都不干，计数当然不变，但它证明不了任何资源路径是干净的。
 *
 * 所以这里的一轮是"真实使用过的一轮"，覆盖所有**按模型分配**的资源：
 *
 * | 资源 | 触发动作 | 释放路径 |
 * | --- | --- | --- |
 * | 全分辨率几何 + BVH | 加载 | `ModelManager.remove` |
 * | 背面 pass 材质（twin） | 半透明 + 双 pass | `remove` 里 `twin.material.dispose()` |
 * | 顶点标量属性 + 色带 LUT | 曲率伪彩 | 属性随几何释放；LUT 为模块级缓存，只建一次 |
 * | LOD 档位几何（2 档） | 生成档位 | `disposeLodLevels` |
 * | 截面轮廓 / 封口几何 | 开启剖切并移动平面 | `SectionOutline.pruneMissingModels` |
 * | stencil 计数网格 | 切到 stencil 封口 | `StencilCap.pruneMissingModels` |
 * | 旧几何（原地替换） | 减面 | `replaceGeometry` 先 dispose 再重建 |
 *
 * 计数口径有三层，缺一不可：
 * 1. `renderer.info.memory`（three 的记账）；
 * 2. GL 探针（驱动视角的存活对象，见 `engine/perf/GlResourceProbe`）；
 * 3. 场景对象数与 DOM 节点数（JS 侧引用泄漏）。
 *
 * 每一轮都记录**峰值**与**卸载后**两个快照：只有峰值高于基线，
 * "卸载后回到基线"才是一条有意义的断言。
 */
import { createHighPolySphere } from '@/io/samples/procedural';
import {
  installGlResourceProbe,
  type GlResourceCounts,
  type GlResourceProbe,
  type GlResourceTotals,
} from '@/engine/perf/GlResourceProbe';
import { useClippingStore } from '@/stores/useClippingStore';
import { useShaderStore } from '@/stores/useShaderStore';
import type { EngineBridge } from './engineBridge';

export interface LeakSnapshot {
  /** three 记账的存活几何体数 */
  geometries: number;
  /** three 记账的存活纹理数 */
  textures: number;
  /** 着色器程序数（`renderer.info.programs`） */
  programs: number;
  /** 驱动视角的存活 GL 对象数；探针未安装时为 null */
  glLive: GlResourceCounts | null;
  /** 探针累计创建 / 删除次数；未安装时为 null */
  glTotals: Record<string, GlResourceTotals> | null;
  /** 场景图里的对象总数（含辅助线、截面、标注） */
  sceneObjects: number;
  /** 场景根下各组的子节点数 */
  groups: Record<string, number>;
  /** 文档节点总数：标注 / CSS2D 标签泄漏会在这里露出来 */
  domNodes: number;
  /** 三维视口标签层里的节点数 */
  labelNodes: number;
  /** 模型树里的模型数 */
  models: number;
}

export interface LeakCycleOptions {
  /** 每轮加载的三角面数，默认 60000 */
  triangles?: number;
  /** 是否生成 LOD 档位（Worker 内减面），默认 true */
  lod?: boolean;
  /** 是否计算曲率并挂伪彩，默认 true */
  analysis?: boolean;
  /** 是否开启剖切并移动剖切平面，默认 true */
  clipping?: boolean;
  /** 是否切到 stencil 封口，默认 true */
  stencil?: boolean;
  /** 是否走半透明双 pass，默认 true */
  transparent?: boolean;
  /** 是否原地替换几何（减面），默认 false：它与 LOD 重复度最高，默认省掉 */
  decimate?: boolean;
}

export interface LeakCycleResult {
  ms: number;
  triangles: number;
  /** 本轮真正执行到的动作（用于确认断言不是空跑） */
  exercised: {
    transparent: boolean;
    analysis: boolean;
    lod: boolean;
    clipping: boolean;
    stencil: boolean;
    decimate: boolean;
  };
  /** 卸载前的快照：必须高于基线，否则这一轮没测到东西 */
  peak: LeakSnapshot;
  /** 卸载并等异步任务落地后的快照 */
  after: LeakSnapshot;
  lodLevels: number;
  scalarFields: number;
}

export interface LeakHarness {
  install(): void;
  restore(): void;
  snapshot(): LeakSnapshot;
  cycle(options?: LeakCycleOptions): Promise<LeakCycleResult>;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function frames(count: number): Promise<void> {
  for (let i = 0; i < count; i++) await nextFrame();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * 等"异步尾巴"落地。
 *
 * 截面重算是 90 ms 尾触发节流（见 `engineBridge.scheduleSection`），
 * 卸载后必须等它跑完，截面对象才会被 prune；否则会把"还没释放"误判成"泄漏"。
 */
async function settle(bridge: EngineBridge): Promise<void> {
  bridge.viewer.requestRender();
  await frames(3);
  await sleep(220);
  await frames(2);
}

export function createLeakHarness(getBridge: () => EngineBridge | null): LeakHarness {
  let probe: GlResourceProbe | null = null;

  function requireBridge(): EngineBridge {
    const bridge = getBridge();
    if (!bridge) throw new Error('引擎尚未初始化');
    return bridge;
  }

  function snapshot(): LeakSnapshot {
    const bridge = requireBridge();
    const { renderer, scene, labelRenderer } = bridge.viewer;
    const info = renderer.info;

    let sceneObjects = 0;
    scene.traverse(() => {
      sceneObjects += 1;
    });
    const groups: Record<string, number> = {};
    for (const child of scene.children) {
      const key = child.name || child.type;
      groups[key] = (groups[key] ?? 0) + child.children.length;
    }

    const gl = probe?.snapshot() ?? null;
    return {
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      programs: info.programs?.length ?? 0,
      glLive: gl ? gl.live : null,
      glTotals: gl ? gl.totals : null,
      sceneObjects,
      groups,
      domNodes: document.getElementsByTagName('*').length,
      labelNodes: labelRenderer.domElement.childElementCount,
      models: bridge.models.list().length,
    };
  }

  async function cycle(options: LeakCycleOptions = {}): Promise<LeakCycleResult> {
    const bridge = requireBridge();
    const triangles = options.triangles ?? 60000;
    const useLod = options.lod ?? true;
    const useAnalysis = options.analysis ?? true;
    const useClipping = options.clipping ?? true;
    const useStencil = options.stencil ?? true;
    const useTransparent = options.transparent ?? true;
    const useDecimate = options.decimate ?? false;

    const clipStore = useClippingStore();
    const shaderStore = useShaderStore();
    const saved = {
      clipEnabled: clipStore.enabled,
      pitch: clipStore.pitch,
      yaw: clipStore.yaw,
      offset: clipStore.offset,
      capMode: shaderStore.capMode,
      pseudoColor: shaderStore.pseudoColor,
    };

    const exercised = {
      transparent: false,
      analysis: false,
      lod: false,
      clipping: false,
      stencil: false,
      decimate: false,
    };
    let lodLevels = 0;
    let scalarFields = 0;
    const started = performance.now();

    // 1) 加载：全分辨率几何 + BVH + 材质
    const generated = createHighPolySphere(triangles);
    const summary = bridge.addMesh(generated, {
      name: `泄漏回归 ${Math.round(triangles).toLocaleString()} 面`,
      kind: 'phantom',
      format: 'procedural',
      source: 'sample',
      parseMs: 0,
    });
    const id = summary.id;
    await frames(2);

    // 2) 半透明双 pass：多出一个背面网格与一份克隆材质
    if (useTransparent) {
      bridge.setOpacity(id, 0.5);
      exercised.transparent = true;
      await frames(2);
    }

    // 3) 曲率伪彩：顶点标量属性 + 色带 LUT 纹理
    if (useAnalysis) {
      shaderStore.pseudoColor = true;
      bridge.analyzeModel(id, 'curvature');
      exercised.analysis = true;
      // 标量场必须在减面之前读：原地替换几何会按设计整体作废标量场
      scalarFields = bridge.models.summary(id)?.scalarFields.length ?? 0;
      await frames(2);
    }

    // 4) LOD 档位：两份只用于显示的几何
    if (useLod) {
      await bridge.buildLod(id);
      lodLevels = bridge.models.lodSummaryOf(id)?.levels.length ?? 0;
      exercised.lod = lodLevels > 1;
      await frames(2);
    }

    // 5) 剖切 + 截面：轮廓线与封口面各一份几何
    if (useClipping) {
      clipStore.setEnabled(true);
      clipStore.setNormal(25, 40);
      clipStore.setOffset(5);
      await settle(bridge);
      exercised.clipping = true;
    }

    // 6) stencil 封口：每个模型三个计数网格
    if (useStencil) {
      shaderStore.setCapMode('stencil');
      await settle(bridge);
      exercised.stencil = true;
    }

    // 7) 原地替换几何：旧几何 + 旧 BVH 必须先释放
    if (useDecimate) {
      await bridge.decimateModel(id, 0.8);
      exercised.decimate = true;
      await settle(bridge);
    }

    const before = snapshot();

    // 8) 卸载
    bridge.removeModel(id);
    await settle(bridge);

    // 还原全局状态，再等一次：关掉剖切会触发截面对象整体清理
    clipStore.setEnabled(saved.clipEnabled);
    clipStore.setNormal(saved.pitch, saved.yaw);
    clipStore.setOffset(saved.offset);
    shaderStore.setCapMode(saved.capMode);
    shaderStore.pseudoColor = saved.pseudoColor;
    await settle(bridge);

    return {
      ms: Number((performance.now() - started).toFixed(1)),
      triangles: summary.stats.triangleCount,
      exercised,
      peak: before,
      after: snapshot(),
      lodLevels,
      scalarFields,
    };
  }

  return {
    install(): void {
      if (probe?.installed) return;
      const gl = requireBridge().viewer.renderer.getContext() as unknown as Record<string, unknown>;
      probe = installGlResourceProbe(gl);
    },
    restore(): void {
      probe?.restore();
      probe = null;
    },
    snapshot,
    cycle,
  };
}
