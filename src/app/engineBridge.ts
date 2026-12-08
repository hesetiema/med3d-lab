import { watch } from 'vue';
import type { Object3D } from 'three';
import { Viewer } from '@/engine/Viewer';
import { ModelManager } from '@/engine/ModelManager';
import { Picker } from '@/engine/picking/Picker';
import { benchmarkPicking } from '@/engine/picking/PickBenchmark';
import { benchmarkBlocking } from '@/engine/perf/BlockingBenchmark';
import { ClippingController } from '@/engine/clipping/ClippingController';
import { SectionOutline } from '@/engine/clipping/SectionOutline';
import { StencilCap } from '@/engine/clipping/StencilCap';
import { EdgePass } from '@/engine/post/EdgePass';
import { OitPass } from '@/engine/post/OitPass';
import {
  analyzeModel,
  curvatureToOutcome,
  type AnalysisKind,
  type AnalysisOutcome,
} from '@/engine/analysis/AnalysisService';
import { Annotations } from '@/engine/annotations/Annotations';
import { StatsCollector, readGpuInfo } from '@/engine/StatsCollector';
import { disposeRampTextures } from '@/engine/materials/medicalShader';
import type { ModelKind, ModelSummary } from '@/engine/types';
import type { MeshData } from '@/core/types';
import type { DecimateResult } from '@/core/mesh/decimate';
import { laplacianSmooth, taubinSmooth } from '@/core/mesh/laplacian';
import { maxPositionDiff } from '@/core/mesh/adjacency';
import { repairMesh, type RepairResult } from '@/core/mesh/repair';
import { probeWebGpu, smoothMeshWebGpu } from '@/gpu/webgpuSmooth';
import {
  analyzeInterferenceAsync,
  booleanOperateAsync,
  computePenetrationDepthAsync,
  curvatureAsync,
  decimateMesh,
  parseMeshFileAsync,
  repairMeshAsync,
  smoothMeshAsync,
  type TaskMode,
} from '@/app/meshTasks';
import { booleanOperate, type BooleanOperation } from '@/boolean/csg';
import {
  analyzeInterference,
  computePenetrationDepth,
  detectSurfaceIntersection,
  type InterferenceResult,
  type PenetrationDepthResult,
} from '@/boolean/interference';
import { findSample, SAMPLES, createHighPolySphere } from '@/io/samples/procedural';
import { MeshLoadError } from '@/io/loaders/createLoader';
import {
  buildExportFileName,
  MeshExportError,
  serializeMesh,
  type ExportFormat,
} from '@/io/exporters/serialize';
import { useSceneStore } from '@/stores/useSceneStore';
import { useToolStore } from '@/stores/useToolStore';
import { useClippingStore } from '@/stores/useClippingStore';
import { useImagingStore } from '@/stores/useImagingStore';
import { useShaderStore } from '@/stores/useShaderStore';
import { usePerfStore } from '@/stores/usePerfStore';
import { createLeakHarness, type LeakCycleOptions } from './leakHarness';

const SAMPLE_KIND: Record<string, ModelKind> = {
  'box-100': 'phantom',
  'sphere-50': 'phantom',
  'cylinder-30x120': 'phantom',
  implant: 'implant',
  'k-wire': 'implant',
  'bone-plate': 'implant',
  'flawed-box': 'phantom',
};

/**
 * 组合根：把引擎与 Pinia 状态接在一起。
 *
 * 这里是唯一同时依赖"引擎层"和"UI 层"的地方，属于应用层的适配器，
 * 因此引擎包里不出现任何 store 引用，store 里也不出现任何 THREE 对象。
 */
export interface EngineBridge {
  readonly viewer: Viewer;
  readonly models: ModelManager;
  readonly picker: Picker;
  readonly clipping: ClippingController;
  readonly outline: SectionOutline;
  readonly annotations: Annotations;
  loadSample(id: string): void;
  loadFiles(files: File[], kind: ModelKind): Promise<void>;
  /** 影像重建结果直接进工作台，复用全部 P0 能力 */
  addMesh(data: MeshData, options: AddMeshOptions): ModelSummary;
  addMeshAsync(data: MeshData, options: AddMeshOptions): Promise<ModelSummary>;
  /** 一键载入术前规划演示场景（骨骼剖切 + 植入螺钉 + 3D Gizmo） */
  loadSurgicalPlanningShowcase(): void;
  /** 清空当前场景与状态，返回初始首页 */
  clearScene(): void;
  /** QEM 减面：算完直接在原地替换几何并重建 BVH */
  decimateModel(
    id: string,
    ratio: number,
    onProgress?: (ratio: number) => void,
  ): Promise<DecimateResult & { summary: ModelSummary; mode: TaskMode; applyMs: number }>;
  /** 一键拓扑自动修复（焊接/去退化/去孤立/统一绕向/轻量补洞） */
  repairModel(id: string): RepairResult & { summary: ModelSummary; ms: number };
  repairModelAsync(id: string): Promise<RepairResult & { summary: ModelSummary; ms: number; mode: TaskMode }>;
  /** 网格平滑（均匀 Laplacian 或 Taubin 保体积平滑） */
  smoothModel(
    id: string,
    mode: 'laplacian' | 'taubin',
    iterations?: number,
  ): { summary: ModelSummary; ms: number; maxDisplacement: number };
  smoothModelAsync(
    id: string,
    mode: 'laplacian' | 'taubin',
    iterations?: number,
  ): Promise<{ summary: ModelSummary; ms: number; maxDisplacement: number; execMode: TaskMode }>;
  removeModel(id: string): void;
  /** 实体切割：对两个模型做布尔运算，结果作为新模型加入，原模型隐藏 */
  booleanModels(aId: string, bId: string, operation: BooleanOperation): BooleanOutcome;
  booleanModelsAsync(aId: string, bId: string, operation: BooleanOperation): Promise<BooleanOutcome>;
  /** 干涉检测：surfaceOnly 为 true 时只判表面相交（可实时调用），否则补齐包含关系与体积 */
  checkInterference(aId: string, bId: string, surfaceOnly: boolean): InterferenceResult;
  checkInterferenceAsync(aId: string, bId: string): Promise<InterferenceResult>;
  /** 逐顶点穿透深度（target 相对于 reference），并挂为伪彩标量场 */
  analyzePenetration(targetId: string, refId: string): PenetrationDepthResult;
  analyzePenetrationAsync(targetId: string, refId: string): Promise<PenetrationDepthResult>;
  /** 设置 3D 变换 Gizmo 模式（挂载到当前选中模型） */
  setGizmoMode(mode: 'off' | 'translate' | 'rotate'): void;
  /** 主线程 TS / Worker / WebGPU (WGSL) Taubin 平滑三方耗时与数值一致性对照 */
  benchmarkWebGpuSmooth(iterations?: number): Promise<{
    triangles: number;
    vertices: number;
    iterations: number;
    cpuMs: number;
    workerMs: number;
    workerMode: TaskMode;
    webgpuAvailable: boolean;
    adapterLabel: string;
    gpuMs: number | null;
    gpuTotalMs: number | null;
    maxDiffMm: number | null;
  }>;
  /** 切换用于伪彩的顶点标量场；null 关闭伪彩 */
  setActiveScalar(id: string, name: string | null): boolean;
  /** 计算曲率或厚度场，并自动挂到模型上（第一个字段同时激活为伪彩标量） */
  analyzeModel(id: string, kind: AnalysisKind): AnalysisOutcome;
  analyzeModelAsync(id: string, kind: AnalysisKind): Promise<AnalysisOutcome & { mode: TaskMode }>;
  /** 在 Worker 里生成 LOD 档位（50% / 25%），生成后按相机距离自动切换 */
  buildLod(id: string): Promise<LodBuildResult>;
  setLodEnabled(id: string, enabled: boolean): void;
  clearLod(id: string): void;
  /** 按需渲染开关；关闭后每帧都重画，用于做优化前后对照 */
  setRenderOnDemand(enabled: boolean): void;
  /** 把模型导出成 STL / OBJ / PLY；默认烘焙当前位姿（世界坐标） */
  exportModel(id: string, format: ExportFormat, options?: ExportRequest): ExportOutcome;
  selectModel(id: string | null): void;
  setVisible(id: string, visible: boolean): void;
  setOpacity(id: string, opacity: number): void;
  setTransform(id: string, position: [number, number, number], rotationYDeg: number): void;
  fitView(): void;
  resetView(): void;
  refreshSection(): void;
  dispose(): void;
}

export interface AddMeshOptions {
  name: string;
  kind: ModelKind;
  format: string;
  source: ModelSummary['source'];
  parseMs: number;
}

export interface BooleanOutcome {
  ok: boolean;
  reasons: string[];
  summary: ModelSummary | null;
  triangles: number;
  openEdges: number;
  ms: number;
}

export interface LodBuildResult {
  levels: { ratio: number; triangles: number; ms: number }[];
  totalMs: number;
  mode: TaskMode;
}

export interface ExportRequest {
  /** true（默认）导出世界坐标，与屏幕上看到的一致；false 导出模型局部坐标 */
  worldSpace?: boolean;
  /** PLY 是否带上当前伪彩标量场；默认 true */
  includeScalar?: boolean;
}

export interface ExportOutcome {
  ok: boolean;
  error: string | null;
  fileName: string;
  blob: Blob | null;
  byteLength: number;
  triangles: number;
  vertices: number;
  /** 实际写入的标量场名；未写入为 null */
  scalarName: string | null;
  ms: number;
}

let bridge: EngineBridge | null = null;

export function mountEngine(container: HTMLElement): EngineBridge {
  if (bridge) return bridge;

  const scene = useSceneStore();
  const tool = useToolStore();
  const clipStore = useClippingStore();
  const imagingStore = useImagingStore();
  const shaderStore = useShaderStore();
  const perfStore = usePerfStore();

  const viewer = new Viewer({ container, renderOnDemand: perfStore.renderOnDemand });
  const models = new ModelManager();
  const picker = new Picker(viewer.camera, models, viewer.renderer.domElement);
  const clipping = new ClippingController(models);
  const outline = new SectionOutline(models, clipping);
  const stencilCap = new StencilCap(models);
  const edgePass = new EdgePass(viewer.renderer);
  const oitPass = new OitPass(viewer.renderer);
  const annotations = new Annotations();
  const stats = new StatsCollector(viewer.renderer);

  viewer.scene.add(models.root, outline.group, stencilCap.group, annotations.group);
  models.select(null);

  /** 截面重算的定时器句柄；拖动滑杆时做 90ms 尾触发节流 */
  let sectionTimer: number | undefined;

  function scheduleSection(): void {
    // 剖切平面本身立即生效（材质 clippingPlanes），截面轮廓才是重计算，走节流
    viewer.requestRender();
    if (sectionTimer) window.clearTimeout(sectionTimer);
    sectionTimer = window.setTimeout(() => {
      sectionTimer = undefined;
      const summary = outline.update();
      clipStore.setSection(summary);
      refreshStencilCap();
      viewer.requestRender();
    }, 90);
  }

  /** stencil 封口与几何封口互斥：谁启用谁负责补面 */
  function refreshStencilCap(): void {
    const useStencil = shaderStore.capMode === 'stencil' && clipping.current.enabled;
    stencilCap.setEnabled(useStencil);
    outline.setCapVisible(!useStencil);
    const stats = stencilCap.update(clipping.plane);
    shaderStore.setCapStats(stats.models, stats.skipped);
    edgePass.setClippingPlanes(clipping.current.enabled ? [clipping.plane] : []);
    oitPass.setClippingPlanes(clipping.current.enabled ? [clipping.plane] : []);
    viewer.requestRender();
  }

  /** 屏幕空间描边与 OIT 组合管线 */
  function applyRenderPipeline(): void {
    const useEdge = shaderStore.screenEdge;
    const useOit = shaderStore.oitEnabled;
    if (!useEdge && !useOit) {
      viewer.setSceneRenderer(null);
      viewer.requestRender();
      return;
    }
    const hide = [viewer.helpers, outline.group, stencilCap.group, annotations.group];
    viewer.setSceneRenderer((renderer, sceneGraph, camera) => {
      if (useOit) {
        const transparentMeshes = models
          .getMeshes()
          .filter((m) => m.visible && (m.material as { opacity?: number }).opacity! < 0.99);
        oitPass.render(sceneGraph, camera, transparentMeshes);
      } else {
        renderer.render(sceneGraph, camera);
      }
      if (useEdge) {
        const helper = models.selectionHelper;
        const gizmo = viewer.transformHelper;
        const hidden: Object3D[] = [...hide];
        if (helper) hidden.push(helper);
        if (gizmo) hidden.push(gizmo);
        edgePass.render(sceneGraph, camera, hidden);
      }
    });
    viewer.requestRender();
  }

  const stopResize = viewer.onResize((width, height) => {
    const ratio = rendererPixelRatio(viewer);
    edgePass.setSize(width * ratio, height * ratio);
    oitPass.setSize(width * ratio, height * ratio);
  });

  /**
   * 模型几何被替换 / 删除 / LOD 档位重建时，**同步**刷新 stencil 计数网格。
   *
   * 这一步不能放到 90 ms 的截面节流里：计数网格握着模型几何的引用，
   * 几何一旦 dispose 而引用还在，下一帧 three 会把它重新登记（`WebGLGeometries.get`
   * 只按 geometry.id 记账），显存里就多出一份没人释放的缓冲。
   * 泄漏回归（`scripts/leak.mjs`）抓到的正是这个：每轮多 1 个几何体、6 个 GL buffer。
   */
  const stopModelChange = models.onChange(() => refreshStencilCap());

  // ---- 引擎 → UI：只回写纯数据 ----
  viewer.onFrame((delta, rendered, rawFrameMs) => {
    // LOD 选档放在帧回调里：相机一旦变化就在同一帧内换好几何，不多等一帧
    if (models.updateLod(viewer.camera) > 0) {
      // stencil 封口按可见表面计数，换档后必须跟着重建，否则封口边缘会露出来
      refreshStencilCap();
      // 档位状态要同步到模型树/性能面板，否则面板上的"当前档位"会停在上一次
      syncModels();
    }

    const snapshot = stats.tick(
      delta,
      rendered,
      {
        rendered: viewer.scheduler.renderedFrames,
        skipped: viewer.scheduler.skippedFrames,
      },
      rawFrameMs,
    );
    if (snapshot) scene.setStats(snapshot);
  });

  const stopWatchModels = watch(
    () => tool.annotations,
    (list) => {
      annotations.sync(list, tool.pending);
      viewer.requestRender();
    },
    { deep: true, immediate: true },
  );
  const stopWatchPending = watch(
    () => tool.pending,
    (pending) => {
      annotations.sync(tool.annotations, pending);
      viewer.requestRender();
    },
    { deep: true },
  );

  const stopWatchClip = watch(
    () => [clipStore.enabled, clipStore.pitch, clipStore.yaw, clipStore.offset],
    () => {
      clipping.apply({
        enabled: clipStore.enabled,
        pitch: clipStore.pitch,
        yaw: clipStore.yaw,
        offset: clipStore.offset,
      });
      viewer.setHelpersDim(clipStore.enabled);
      scheduleSection();
    },
    { immediate: true },
  );

  const stopWatchOutline = watch(
    () => clipStore.showOutline,
    (visible) => {
      outline.setVisible(visible);
      viewer.requestRender();
    },
    { immediate: true },
  );

  // 影像模式下三维视口被 MPR 全屏覆盖，停掉渲染循环省 GPU
  const stopWatchMode = watch(
    () => imagingStore.mode,
    (mode) => {
      if (mode === 'imaging') viewer.stop();
      else viewer.start();
    },
    { immediate: true },
  );

  const stopWatchHelpers = watch(
    () => scene.helpersVisible,
    (visible) => {
      viewer.setHelpersVisible(visible);
      viewer.requestRender();
    },
    { immediate: true },
  );

  const stopWatchShader = watch(
    () => shaderStore.settings,
    (settings) => {
      models.applyShaderSettings(settings);
      edgePass.setOptions({
        threshold: settings.edgeThreshold,
        strength: settings.edgeStrength,
        color: settings.edgeColor,
      });
      applyRenderPipeline();
      scheduleSection();
    },
    { immediate: true },
  );

  const stopWatchCapMode = watch(
    () => shaderStore.capMode,
    () => {
      refreshStencilCap();
      scheduleSection();
    },
  );

  const stopWatchOit = watch(
    () => shaderStore.oitEnabled,
    () => {
      applyRenderPipeline();
    },
  );

  function syncModels(): void {
    scene.setModels(models.list());
    viewer.requestRender();
  }

  // ---- 指针交互：区分"旋转视角"与"点击拾取" ----
  const canvas = viewer.renderer.domElement;
  let downX = 0;
  let downY = 0;
  let downTime = 0;

  function onPointerDown(event: PointerEvent): void {
    downX = event.clientX;
    downY = event.clientY;
    downTime = performance.now();
  }

  function onPointerUp(event: PointerEvent): void {
    if (event.button !== 0) return;
    const moved = Math.hypot(event.clientX - downX, event.clientY - downY);
    const elapsed = performance.now() - downTime;
    if (moved > 5 || elapsed > 500) return; // 判定为拖拽，不是点击

    const hit = picker.pickFromClient(event.clientX, event.clientY);
    if (!hit) {
      if (tool.activeTool === 'orbit') {
        models.select(null);
        scene.select(null);
        viewer.requestRender();
      }
      return;
    }

    if (tool.activeTool === 'orbit') {
      models.select(hit.modelId);
      scene.select(hit.modelId);
      viewer.requestRender();
      return;
    }
    tool.addPoint(hit.point);
  }

  function onKeyDown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
    // 影像模式下三维视口被 MPR 全屏覆盖，R/F 只会动到看不见的相机，容易让人误以为界面没反应
    if (imagingStore.mode === 'imaging') {
      if (event.key === 'Escape') tool.cancelPending();
      return;
    }
    if (event.key === 'r' || event.key === 'R') resetView();
    if (event.key === 'f' || event.key === 'F') fitView();
    if (event.key === 'Escape') tool.cancelPending();
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointerup', onPointerUp);
  window.addEventListener('keydown', onKeyDown);

  function fitView(): void {
    const box = models.getVisibleBounds();
    if (box.isEmpty()) return;
    viewer.fitToBox(box);
  }

  function resetView(): void {
    viewer.rig.reset();
  }

  function loadSample(id: string): void {
    const sample = findSample(id);
    if (!sample) {
      scene.setMessage({ type: 'error', text: `未找到内置样本：${id}` });
      return;
    }
    const started = performance.now();
    const data = sample.create();
    const summary = models.add(data, {
      name: sample.name,
      kind: SAMPLE_KIND[id] ?? 'phantom',
      format: 'procedural',
      source: 'sample',
      parseMs: Number((performance.now() - started).toFixed(1)),
    });
    afterModelChange();
    scene.setImportLog([
      `内置样本：${sample.name}`,
      `三角面 ${summary.stats.triangleCount.toLocaleString()} · 顶点 ${summary.stats.vertexCount.toLocaleString()}`,
      `BVH 构建 ${summary.bvhMs.toFixed(1)} ms`,
    ]);
    scene.setMessage({ type: 'success', text: `已加载 ${sample.name}` });
    scene.select(summary.id);
  }

  async function loadFiles(files: File[], kind: ModelKind): Promise<void> {
    if (files.length === 0) return;
    scene.setBusy(true);
    const log: string[] = [];

    for (const file of files) {
      try {
        const parsed = await parseMeshFileAsync(file);
        const summary = await models.addAsync(parsed.data, {
          name: file.name,
          kind,
          format: parsed.format.toUpperCase(),
          source: 'file',
          parseMs: parsed.parseMs,
        });
        log.push(
          `${file.name}：${parsed.format.toUpperCase()} · 解析 ${parsed.parseMs} ms · 三角面 ${summary.stats.triangleCount.toLocaleString()}`,
          ...parsed.notes,
        );
        scene.select(summary.id);
        scene.setMessage({ type: 'success', text: `已导入 ${file.name}` });
      } catch (error) {
        const text =
          error instanceof MeshLoadError ? error.message : `导入失败：${(error as Error).message}`;
        scene.setMessage({ type: 'error', text, detail: log });
      }
    }

    afterModelChange();
    if (log.length) scene.setImportLog(log);
    scene.setBusy(false);
  }

  function addMesh(data: MeshData, options: AddMeshOptions): ModelSummary {
    const summary = models.add(data, options);
    afterModelChange();
    scene.select(summary.id);
    return summary;
  }

  async function addMeshAsync(data: MeshData, options: AddMeshOptions): Promise<ModelSummary> {
    const summary = await models.addAsync(data, options);
    afterModelChange();
    scene.select(summary.id);
    return summary;
  }

  function loadSurgicalPlanningShowcase(): void {
    const boneSample = findSample('sphere-50');
    const implantSample = findSample('implant');
    if (!boneSample || !implantSample) return;

    const bone = models.add(boneSample.create(), {
      name: '骨骼参考（球体 R50mm）',
      kind: 'bone',
      format: 'Procedural',
      source: 'sample',
      parseMs: 0,
    });
    models.setOpacity(bone.id, 0.72);

    const screw = models.add(implantSample.create(), {
      name: '植入物（螺钉 R4×60mm）',
      kind: 'implant',
      format: 'Procedural',
      source: 'sample',
      parseMs: 0,
    });
    models.setPosition(screw.id, 18, 0, 12);
    models.setRotationY(screw.id, 25);

    clipStore.enabled = true;
    clipStore.offset = 0;

    models.select(screw.id);
    scene.select(screw.id);
    setGizmoMode('translate');
    afterModelChange();
    scene.setMessage({
      type: 'success',
      text: '已载入术前规划示例：拖动 3D 坐标轴调整植入物，右侧实时查看截面与干涉',
    });
  }

  function clearScene(): void {
    setGizmoMode('off');
    models.clear();
    tool.clearAnnotations();
    tool.setTool('orbit');
    clipStore.enabled = false;
    clipStore.offset = 0;
    shaderStore.reset();
    scene.select(null);
    scene.setImportLog([]);
    scene.setMessage(null);
    scene.setHomeDismissed(false);
    syncModels();
    refreshStencilCap();
    scheduleSection();
    resetView();
  }

  async function decimateModel(
    id: string,
    ratio: number,
    onProgress?: (ratio: number) => void,
  ): Promise<DecimateResult & { summary: ModelSummary; mode: TaskMode; applyMs: number }> {
    const data = models.getMeshData(id);
    if (!data) throw new Error('模型不存在或已被删除');

    // 重计算期间暂停渲染：软件渲染下 50 万面的绘制会和 Worker 抢 CPU，
    // 帧率本来就低，继续画只是让进度条也一起卡
    viewer.stop();
    let result: DecimateResult & { mode: TaskMode };
    try {
      result = await decimateMesh(data, { ratio }, onProgress);
    } finally {
      viewer.start();
    }

    const applyStart = performance.now();
    const summary = await models.replaceGeometryAsync(id, result.data);
    const applyMs = performance.now() - applyStart;
    if (!summary) throw new Error('模型在简化过程中被删除');

    syncModels();
    clipping.refitAnchor();
    const box = models.getVisibleBounds();
    if (!box.isEmpty()) viewer.fitToBox(box);
    scheduleSection();
    return { ...result, summary, applyMs };
  }

  function repairModel(id: string): RepairResult & { summary: ModelSummary; ms: number } {
    const data = models.getMeshData(id);
    if (!data) throw new Error('模型不存在或已被删除');

    const t0 = performance.now();
    const res = repairMesh(data);
    const summary = models.replaceGeometry(id, res.mesh);
    if (!summary) throw new Error('模型在修复过程中被删除');
    const ms = performance.now() - t0;

    afterModelChange();
    return { ...res, summary, ms };
  }

  function smoothModel(
    id: string,
    mode: 'laplacian' | 'taubin',
    iterations = 5,
  ): { summary: ModelSummary; ms: number; maxDisplacement: number } {
    const data = models.getMeshData(id);
    if (!data) throw new Error('模型不存在或已被删除');

    const t0 = performance.now();
    const res =
      mode === 'taubin'
        ? taubinSmooth(data, { iterations, lambda: 0.5 })
        : laplacianSmooth(data, { iterations, lambda: 0.3 });
    const summary = models.replaceGeometry(id, res.mesh);
    if (!summary) throw new Error('模型在平滑过程中被删除');
    const ms = performance.now() - t0;

    afterModelChange();
    return { summary, ms, maxDisplacement: res.maxDisplacement };
  }

  async function repairModelAsync(
    id: string,
  ): Promise<RepairResult & { summary: ModelSummary; ms: number; mode: TaskMode }> {
    const data = models.getMeshData(id);
    if (!data) throw new Error('模型不存在或已被删除');

    const t0 = performance.now();
    const res = await repairMeshAsync(data);
    const summary = await models.replaceGeometryAsync(id, res.mesh);
    if (!summary) throw new Error('模型在修复过程中被删除');
    const ms = performance.now() - t0;

    afterModelChange();
    return { ...res, summary, ms };
  }

  async function smoothModelAsync(
    id: string,
    mode: 'laplacian' | 'taubin',
    iterations = 5,
  ): Promise<{ summary: ModelSummary; ms: number; maxDisplacement: number; execMode: TaskMode }> {
    const data = models.getMeshData(id);
    if (!data) throw new Error('模型不存在或已被删除');

    const t0 = performance.now();
    const res = await smoothMeshAsync(data, mode, iterations);
    const summary = await models.replaceGeometryAsync(id, res.mesh);
    if (!summary) throw new Error('模型在平滑过程中被删除');
    const ms = performance.now() - t0;

    afterModelChange();
    return { summary, ms, maxDisplacement: res.maxDisplacement, execMode: res.execMode };
  }

  function afterModelChange(): void {
    syncModels();
    clipping.refitAnchor();
    const box = models.getVisibleBounds();
    if (!box.isEmpty()) viewer.fitToBox(box);
    scheduleSection();
  }

  function removeModel(id: string): void {
    models.remove(id);
    if (scene.selectedId === id) scene.select(models.getSelectedId());
    afterModelChange();
  }

  function selectModel(id: string | null): void {
    models.select(id);
    scene.select(id);
    refreshGizmo();
    scheduleSection();
    viewer.requestRender();
  }

  let gizmoMode: 'off' | 'translate' | 'rotate' = 'off';

  function refreshGizmo(): void {
    if (gizmoMode === 'off') {
      viewer.setTransformGizmo(null, null);
      return;
    }
    const selectedId = models.getSelectedId();
    const record = selectedId ? models.get(selectedId) : undefined;
    if (!record || !record.visible) {
      viewer.setTransformGizmo(null, null);
      return;
    }
    viewer.setTransformGizmo(record.mesh, gizmoMode, (pos, rotYDeg) => {
      models.setPosition(record.id, pos[0], pos[1], pos[2]);
      models.setRotationY(record.id, rotYDeg);
      syncModels();
      scheduleSection();
    });
  }

  function setGizmoMode(mode: 'off' | 'translate' | 'rotate'): void {
    gizmoMode = mode;
    refreshGizmo();
  }

  async function benchmarkWebGpuSmooth(iterations = 10) {
    const selectedId = models.getSelectedId();
    const selectedData = selectedId ? models.getMeshData(selectedId) : undefined;
    const data =
      selectedData && (selectedData.index ? selectedData.index.length / 3 : selectedData.position.length / 9) >= 5000
        ? selectedData
        : createHighPolySphere(100_000);

    const vertices = Math.floor(data.position.length / 3);
    const triangles = data.index ? Math.floor(data.index.length / 3) : Math.floor(vertices / 3);

    const tCpu = performance.now();
    const cpuRes = taubinSmooth(data, { iterations, lambda: 0.5 });
    const cpuMs = performance.now() - tCpu;

    const tWorker = performance.now();
    const workerRes = await smoothMeshAsync(data, 'taubin', iterations);
    const workerMs = performance.now() - tWorker;

    const probe = await probeWebGpu();
    if (!probe.available) {
      return {
        triangles,
        vertices,
        iterations,
        cpuMs,
        workerMs,
        workerMode: workerRes.execMode,
        webgpuAvailable: false,
        adapterLabel: probe.adapterLabel,
        gpuMs: null,
        gpuTotalMs: null,
        maxDiffMm: null,
      };
    }

    const gpuRes = await smoothMeshWebGpu(data, 'taubin', iterations, { lambda: 0.5 });
    const maxDiffMm = maxPositionDiff(cpuRes.mesh.position, gpuRes.mesh.position);
    return {
      triangles,
      vertices,
      iterations,
      cpuMs,
      workerMs,
      workerMode: workerRes.execMode,
      webgpuAvailable: true,
      adapterLabel: gpuRes.adapterLabel,
      gpuMs: gpuRes.gpuMs,
      gpuTotalMs: gpuRes.totalMs,
      maxDiffMm,
    };
  }

  function setVisible(id: string, visible: boolean): void {
    models.setVisible(id, visible);
    syncModels();
    scheduleSection();
  }

  function setOpacity(id: string, opacity: number): void {
    models.setOpacity(id, opacity);
    syncModels();
  }

  function setTransform(id: string, position: [number, number, number], rotationYDeg: number): void {
    models.setPosition(id, position[0], position[1], position[2]);
    models.setRotationY(id, rotationYDeg);
    syncModels();
    scheduleSection();
  }

  function refreshSection(): void {
    scheduleSection();
  }

  function setActiveScalar(id: string, name: string | null): boolean {
    const ok = models.setActiveScalar(id, name);
    if (ok) syncModels();
    return ok;
  }

  function runAnalysis(id: string, kind: AnalysisKind): AnalysisOutcome {
    const record = models.get(id);
    if (!record) throw new Error('模型不存在或已被删除');
    const outcome = analyzeModel(record.geometry, record.data, kind);
    for (const field of outcome.fields) models.setScalarField(id, field);
    // 算完直接挂上伪彩，省掉"算完了却看不到图"的一步
    models.setActiveScalar(id, outcome.fields[0].name);
    syncModels();
    return outcome;
  }

  async function runAnalysisAsync(
    id: string,
    kind: AnalysisKind,
  ): Promise<AnalysisOutcome & { mode: TaskMode }> {
    if (kind === 'thickness') {
      return { ...runAnalysis(id, 'thickness'), mode: 'sync' };
    }
    const record = models.get(id);
    if (!record) throw new Error('模型不存在或已被删除');
    const t0 = performance.now();
    const curvature = await curvatureAsync(record.data);
    const outcome = curvatureToOutcome(curvature, performance.now() - t0);
    for (const field of outcome.fields) models.setScalarField(id, field);
    models.setActiveScalar(id, outcome.fields[0].name);
    syncModels();
    return { ...outcome, mode: curvature.mode };
  }

  /** LOD 档位比例：每档都从**原始网格**减面，而不是逐级减，形状保持得更好 */
  const LOD_RATIOS = [0.5, 0.25];

  async function buildLod(id: string): Promise<LodBuildResult> {
    const data = models.getMeshData(id);
    if (!data) throw new Error('模型不存在或已被删除');

    perfStore.setLodBuilding(true, 0);
    const levels: { ratio: number; data: MeshData }[] = [];
    const report: LodBuildResult['levels'] = [];
    let totalMs = 0;
    let mode: TaskMode = 'worker';

    try {
      for (let i = 0; i < LOD_RATIOS.length; i++) {
        const ratio = LOD_RATIOS[i];
        const result = await decimateMesh(data, { ratio }, (progress) => {
          perfStore.setLodProgress((i + progress) / LOD_RATIOS.length);
        });
        levels.push({ ratio, data: result.data });
        report.push({ ratio, triangles: result.after.triangles, ms: result.ms });
        totalMs += result.ms;
        mode = result.mode;
      }
      models.setLodLevels(id, levels);
      // 生成完直接启用：用户点"生成档位"的意图就是要用，否则还要再点一次开关
      perfStore.lodEnabled = true;
      models.setLodEnabled(id, true);
      perfStore.setLodLog([
        `档位生成：${report.map((r) => `${Math.round(r.ratio * 100)}% → ${r.triangles.toLocaleString()} 面 / ${r.ms.toFixed(0)} ms`).join('，')}`,
        `合计 ${totalMs.toFixed(0)} ms · ${mode === 'worker' ? 'Worker 线程' : '主线程（Worker 不可用）'}`,
      ]);
    } catch (error) {
      perfStore.setLodError((error as Error).message);
      throw error;
    } finally {
      perfStore.setLodBuilding(false, 0);
      syncModels();
    }

    return { levels: report, totalMs, mode };
  }

  function setLodEnabled(id: string, enabled: boolean): void {
    models.setLodEnabled(id, enabled);
    syncModels();
  }

  function clearLod(id: string): void {
    models.clearLod(id);
    syncModels();
  }

  function setRenderOnDemand(enabled: boolean): void {
    perfStore.renderOnDemand = enabled;
    viewer.setRenderOnDemand(enabled);
  }

  const OPERATION_LABEL: Record<BooleanOperation, string> = {    union: '并集',
    subtract: '差集',
    intersect: '交集',
  };
  const OPERATION_SYMBOL: Record<BooleanOperation, string> = {
    union: '∪',
    subtract: '−',
    intersect: '∩',
  };

  function booleanModels(aId: string, bId: string, operation: BooleanOperation): BooleanOutcome {
    const empty = (reasons: string[], ms = 0): BooleanOutcome => ({
      ok: false,
      reasons,
      summary: null,
      triangles: 0,
      openEdges: 0,
      ms,
    });

    const a = models.summary(aId);
    const b = models.summary(bId);
    if (!a || !b) return empty(['模型不存在或已被删除']);
    if (aId === bId) return empty(['需要选择两个不同的模型']);

    const dataA = models.getWorldMeshData(aId);
    const dataB = models.getWorldMeshData(bId);
    if (!dataA || !dataB) return empty(['模型几何数据不可用']);

    const result = booleanOperate(dataA, dataB, operation, { labels: [a.name, b.name] });
    if (!result.ok || !result.data) return empty(result.reasons, result.ms);
    if (result.triangles === 0) {
      return empty([`${OPERATION_LABEL[operation]}结果为空：两个模型在该运算下没有公共体积`], result.ms);
    }

    const summary = models.add(result.data, {
      name: `${a.name} ${OPERATION_SYMBOL[operation]} ${b.name}`,
      kind: a.kind,
      format: 'CSG',
      source: 'boolean',
      parseMs: result.ms,
    });

    // 隐藏两个输入：结果与它们在空间上完全重叠，同时显示只会糊成一片。
    // 输入没有被修改，随时可以在模型树里重新打开做对照。
    models.setVisible(aId, false);
    models.setVisible(bId, false);

    afterModelChange();
    scene.select(summary.id);
    return {
      ok: true,
      reasons: [],
      summary,
      triangles: result.triangles,
      openEdges: result.openEdges,
      ms: result.ms,
    };
  }

  async function booleanModelsAsync(
    aId: string,
    bId: string,
    operation: BooleanOperation,
  ): Promise<BooleanOutcome> {
    const empty = (reasons: string[], ms = 0): BooleanOutcome => ({
      ok: false,
      reasons,
      summary: null,
      triangles: 0,
      openEdges: 0,
      ms,
    });

    const a = models.summary(aId);
    const b = models.summary(bId);
    if (!a || !b) return empty(['模型不存在或已被删除']);
    if (aId === bId) return empty(['需要选择两个不同的模型']);

    const dataA = models.getWorldMeshData(aId);
    const dataB = models.getWorldMeshData(bId);
    if (!dataA || !dataB) return empty(['模型几何数据不可用']);

    const result = await booleanOperateAsync(dataA, dataB, operation, [a.name, b.name]);
    if (!result.ok || !result.data) return empty(result.reasons, result.ms);
    if (result.triangles === 0) {
      return empty([`${OPERATION_LABEL[operation]}结果为空：两个模型在该运算下没有公共体积`], result.ms);
    }

    const summary = await models.addAsync(result.data, {
      name: `${a.name} ${OPERATION_SYMBOL[operation]} ${b.name}`,
      kind: a.kind,
      format: 'CSG',
      source: 'boolean',
      parseMs: result.ms,
    });

    models.setVisible(aId, false);
    models.setVisible(bId, false);

    afterModelChange();
    scene.select(summary.id);
    return {
      ok: true,
      reasons: [],
      summary,
      triangles: result.triangles,
      openEdges: result.openEdges,
      ms: result.ms,
    };
  }

  function checkInterference(aId: string, bId: string, surfaceOnly: boolean): InterferenceResult {
    const a = models.summary(aId);
    const b = models.summary(bId);
    if (!a || !b) throw new Error('模型不存在或已被删除');
    if (aId === bId) throw new Error('需要选择两个不同的模型');

    const dataA = models.getWorldMeshData(aId);
    const dataB = models.getWorldMeshData(bId);
    if (!dataA || !dataB) throw new Error('模型几何数据不可用');

    if (surfaceOnly) {
      const surface = detectSurfaceIntersection(dataA, dataB, true);
      return {
        surfacesIntersect: surface.intersects,
        intersectingPairs: surface.pairs,
        contained: false,
        container: null,
        interferes: surface.intersects,
        volume: null,
        volumeUnavailableReasons: ['快速模式只判定表面相交，未计算体积'],
        ms: surface.ms,
      };
    }
    return analyzeInterference(dataA, dataB, { labels: [a.name, b.name] });
  }

  async function checkInterferenceAsync(aId: string, bId: string): Promise<InterferenceResult> {
    const a = models.summary(aId);
    const b = models.summary(bId);
    if (!a || !b) throw new Error('模型不存在或已被删除');
    if (aId === bId) throw new Error('需要选择两个不同的模型');

    const dataA = models.getWorldMeshData(aId);
    const dataB = models.getWorldMeshData(bId);
    if (!dataA || !dataB) throw new Error('模型几何数据不可用');

    return analyzeInterferenceAsync(dataA, dataB, [a.name, b.name]);
  }

  function analyzePenetration(targetId: string, refId: string): PenetrationDepthResult {
    const target = models.summary(targetId);
    const ref = models.summary(refId);
    if (!target || !ref) throw new Error('模型不存在或已被删除');
    if (targetId === refId) throw new Error('需要选择两个不同的模型');

    const dataTarget = models.getWorldMeshData(targetId);
    const dataRef = models.getWorldMeshData(refId);
    if (!dataTarget || !dataRef) throw new Error('模型几何数据不可用');

    const res = computePenetrationDepth(dataTarget, dataRef);
    models.setScalarField(targetId, {
      name: 'penetration-depth',
      label: '穿透深度',
      unit: 'mm',
      values: res.depths,
      min: 0,
      max: Math.max(res.maxDepth, 1e-3),
    });
    models.setActiveScalar(targetId, 'penetration-depth');
    syncModels();
    return res;
  }

  async function analyzePenetrationAsync(
    targetId: string,
    refId: string,
  ): Promise<PenetrationDepthResult> {
    const target = models.summary(targetId);
    const ref = models.summary(refId);
    if (!target || !ref) throw new Error('模型不存在或已被删除');
    if (targetId === refId) throw new Error('需要选择两个不同的模型');

    const dataTarget = models.getWorldMeshData(targetId);
    const dataRef = models.getWorldMeshData(refId);
    if (!dataTarget || !dataRef) throw new Error('模型几何数据不可用');

    const res = await computePenetrationDepthAsync(dataTarget, dataRef);
    models.setScalarField(targetId, {
      name: 'penetration-depth',
      label: '穿透深度',
      unit: 'mm',
      values: res.depths,
      min: 0,
      max: Math.max(res.maxDepth, 1e-3),
    });
    models.setActiveScalar(targetId, 'penetration-depth');
    syncModels();
    return res;
  }

  function exportModel(
    id: string,
    format: ExportFormat,
    options: ExportRequest = {},
  ): ExportOutcome {
    const started = performance.now();
    const fail = (error: string): ExportOutcome => {
      scene.setMessage({ type: 'error', text: error });
      return {
        ok: false,
        error,
        fileName: '',
        blob: null,
        byteLength: 0,
        triangles: 0,
        vertices: 0,
        scalarName: null,
        ms: Number((performance.now() - started).toFixed(1)),
      };
    };

    const summary = models.summary(id);
    const worldSpace = options.worldSpace !== false;
    // 导出永远走全分辨率原始数据：LOD 档位只用于显示，导出减面网格等于偷偷降精度
    const data = worldSpace ? models.getWorldMeshData(id) : models.getMeshData(id);
    if (!summary || !data) return fail('模型不存在或已被删除');

    // 标量场与顶点一一对应，而刚体变换只改坐标不改顶点顺序，所以烘焙后仍然对齐
    const field = options.includeScalar === false ? undefined : models.getActiveScalarField(id);
    const scalar = field ? { name: field.name, values: field.values } : null;

    try {
      const result = serializeMesh(data, format, { name: summary.name, scalar });
      const blob = new Blob([result.content as BlobPart], { type: result.mimeType });
      const fileName = buildExportFileName(summary.name, result.extension);
      const ms = Number((performance.now() - started).toFixed(1));

      scene.setMessage({
        type: 'success',
        text: `已导出 ${fileName}`,
        detail: [
          `三角面 ${result.triangles.toLocaleString()} · 顶点 ${result.vertices.toLocaleString()}`,
          `${(result.byteLength / 1024).toFixed(1)} KB · 序列化 ${ms} ms`,
          worldSpace ? '坐标系：世界坐标（已烘焙当前位姿）' : '坐标系：模型局部坐标',
          scalar
            ? `已写入标量场 ${result.scalarName}（仅 PLY 支持）`
            : format.startsWith('ply')
              ? '未写入标量场（当前没有激活的伪彩标量）'
              : 'STL / OBJ 不携带顶点标量，曲率与厚度不会随文件导出',
        ],
      });

      return {
        ok: true,
        error: null,
        fileName,
        blob,
        byteLength: result.byteLength,
        triangles: result.triangles,
        vertices: result.vertices,
        scalarName: result.scalarName,
        ms,
      };
    } catch (error) {
      const text =
        error instanceof MeshExportError ? error.message : `导出失败：${(error as Error).message}`;
      return fail(text);
    }
  }

  viewer.start();

  bridge = {
    viewer,
    models,
    picker,
    clipping,
    outline,
    annotations,
    loadSample,
    loadFiles,
    addMesh,
    addMeshAsync,
    loadSurgicalPlanningShowcase,
    clearScene,
    decimateModel,
    repairModel,
    repairModelAsync,
    smoothModel,
    smoothModelAsync,
    removeModel,
    booleanModels,
    booleanModelsAsync,
    checkInterference,
    checkInterferenceAsync,
    analyzePenetration,
    analyzePenetrationAsync,
    setGizmoMode,
    benchmarkWebGpuSmooth,
    setActiveScalar,
    analyzeModel: runAnalysis,
    analyzeModelAsync: runAnalysisAsync,
    buildLod,
    setLodEnabled,
    clearLod,
    setRenderOnDemand,
    exportModel,
    selectModel,
    setVisible,
    setOpacity,
    setTransform,
    fitView,
    resetView,
    refreshSection,
    dispose() {
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);
      stopWatchModels();
      stopWatchPending();
      stopWatchClip();
      stopWatchOutline();
      stopWatchHelpers();
      stopWatchMode();
      stopWatchShader();
      stopWatchCapMode();
      stopWatchOit();
      stopResize();
      // 必须先退订：models.dispose() 会逐个触发 removed 事件，此时 stencil 封口已经销毁
      stopModelChange();
      if (sectionTimer) window.clearTimeout(sectionTimer);
      outline.dispose();
      stencilCap.dispose();
      edgePass.dispose();
      oitPass.dispose();
      disposeRampTextures();
      annotations.dispose();
      clipping.dispose();
      viewer.scene.remove(models.root, outline.group, stencilCap.group, annotations.group);
      models.dispose();
      viewer.dispose();
      bridge = null;
    },
  };

  return bridge;
}

/** 开发期调试钩子：验收脚本靠它读取引擎内部状态，生产构建里不存在 */
if (import.meta.env.DEV) {
  const leakHarness = createLeakHarness(() => bridge);

  (window as unknown as { __med3d?: unknown }).__med3d = {
    get bridge() {
      return bridge;
    },
    /**
     * 生成指定面数的高面数球并加入工作台。
     *
     * 基准脚本需要一个**面数可控、不依赖外部数据**的模型：CTA 样本要 2.1 MB 资源，
     * 而且面数由阈值决定，无法做"同一模型不同档位"的对照。
     */
    loadHighPoly(targetTriangles: number) {
      if (!bridge) throw new Error('引擎尚未初始化');
      const started = performance.now();
      const data = createHighPolySphere(targetTriangles);
      const generateMs = performance.now() - started;
      const summary = bridge.addMesh(data, {
        name: `高面数球 ${Math.round(targetTriangles).toLocaleString()} 面`,
        kind: 'phantom',
        format: 'procedural',
        source: 'sample',
        parseMs: Number(generateMs.toFixed(1)),
      });
      return {
        id: summary.id,
        generateMs: Number(generateMs.toFixed(1)),
        triangles: summary.stats.triangleCount,
        bvhMs: Number(summary.bvhMs.toFixed(1)),
      };
    },
    gpuInfo() {
      if (!bridge) throw new Error('引擎尚未初始化');
      return readGpuInfo(bridge.viewer.renderer);
    },
    /**
     * 拾取耗时对照：BVH vs 暴力线性扫描。
     *
     * 只在开发钩子里暴露——它是一次性基准，不该进生产包，
     * 也不值得在 UI 上占一个按钮。
     */
    benchmarkPicking(id: string, rays = 500) {
      if (!bridge) throw new Error('引擎尚未初始化');
      const record = bridge.models.get(id);
      if (!record) throw new Error('模型不存在');
      return benchmarkPicking(record.data, record.geometry, { rays });
    },
    /**
     * 主线程 vs Worker 的阻塞对照。
     *
     * 两条路径跑同一份算法，耗时几乎一样；要测的是**任务期间界面还能不能动**。
     * 因此结果里最关键的不是 taskMs，而是 `jank.worstStallMs` 与 `frozen`。
     */
    async benchmarkBlocking(id: string, ratio = 0.5, mode: 'worker' | 'sync' = 'worker') {
      if (!bridge) throw new Error('引擎尚未初始化');
      const record = bridge.models.get(id);
      if (!record) throw new Error('模型不存在');
      return benchmarkBlocking(record.data, { ratio, mode });
    },
    /**
     * 加载 / 卸载泄漏回归（PERF-005）。
     *
     * 计数分三层：three 的 `info.memory`、GL 探针（驱动视角存活对象）、
     * 场景对象数与 DOM 节点数。一轮覆盖几何 / BVH / 背面材质 / 标量属性 /
     * LOD 档位 / 截面几何 / stencil 计数网格，逐轮比对卸载后是否回到基线。
     */
    leakProbeInstall() {
      leakHarness.install();
    },
    leakProbeRestore() {
      leakHarness.restore();
    },
    leakSnapshot() {
      return leakHarness.snapshot();
    },
    leakCycle(options?: LeakCycleOptions) {
      return leakHarness.cycle(options);
    },
  };
}

export function getEngine(): EngineBridge {
  if (!bridge) throw new Error('引擎尚未初始化，请先挂载视口');
  return bridge;
}

/** 后处理 render target 必须按设备像素比分配，否则描边会比画面糊一档 */
function rendererPixelRatio(viewer: Viewer): number {
  return viewer.renderer.getPixelRatio();
}

export { SAMPLES };
