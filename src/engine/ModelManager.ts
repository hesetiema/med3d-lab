import {
  BackSide,
  Box3,
  Box3Helper,
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  FrontSide,
  Group,
  Mesh,
  MeshStandardMaterial,
  Vector3,
} from 'three';
import type { PerspectiveCamera, Plane } from 'three';
import { acceleratedRaycast, computeBoundsTree, disposeBoundsTree, SAH } from 'three-mesh-bvh';
import { GenerateMeshBVHWorker } from 'three-mesh-bvh/worker';
import { computeMeshStats } from '@/core/geometry/meshStats';
import { computeNormals } from '@/core/mesh/normals';
import { applyRigidTransform } from '@/core/mesh/transform';
import { COLOR_RAMPS } from '@/core/color/ramp';
import {
  lodDistanceRatio,
  selectLodLevelWithHysteresis,
  type LodLevelSpec,
} from '@/core/mesh/lod';
import type { MeshData, MeshStats } from '@/core/types';
import {
  applyFresnelEdge,
  applyPseudoColor,
  createMedicalUniforms,
  injectMedicalShader,
  type MedicalUniforms,
} from './materials/medicalShader';
import type { ModelKind, ModelSummary, ScalarField, ShaderSettings } from './types';

/** 让 Mesh 走 BVH 路径；未构建 BVH 时自动回退到 three 原生实现 */
Mesh.prototype.raycast = acceleratedRaycast;
BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;

const KIND_PALETTE: Record<ModelKind, { color: string; roughness: number; metalness: number }> = {
  bone: { color: '#e7ddcd', roughness: 0.62, metalness: 0.04 },
  implant: { color: '#3fd0c9', roughness: 0.28, metalness: 0.72 },
  phantom: { color: '#93a7c4', roughness: 0.45, metalness: 0.1 },
  other: { color: '#c3ceda', roughness: 0.5, metalness: 0.08 },
};

/** 顶点标量属性的名字；着色器里 `attribute float scalar` 与此对应 */
const SCALAR_ATTRIBUTE = 'scalar';

export interface AddModelOptions {
  name: string;
  kind: ModelKind;
  format: string;
  source: 'sample' | 'file' | 'imaging' | 'boolean';
  parseMs: number;
  /** 导入单位换算系数（值 = 1 单位对应多少 mm） */
  scaleToMm?: number;
}

/** LOD 档位：只用于显示，不参与拾取 / 截面 / 布尔 / 曲率等任何计算 */
export interface LodLevel {
  ratio: number;
  triangles: number;
  geometry: BufferGeometry;
}

/**
 * 模型资源变更事件。
 *
 * 存在的唯一理由是**同步性**：几何被 dispose 之后，任何还握着旧几何引用的外部对象
 * （stencil 计数网格是最典型的一个）如果等到下一帧才换引用，three 会把已释放的
 * 几何**重新登记**（`WebGLGeometries.get` 只看 geometry.id），于是显存里多出一份
 * 永远没人释放的缓冲——`renderer.info.memory.geometries` 会缓慢上涨。
 *
 * 靠"下一帧/节流任务里再刷新"是修不好的：渲染循环随时可能插进来。
 */
export type ModelChangeKind = 'removed' | 'geometry' | 'lod';

export interface ModelChangeEvent {
  kind: ModelChangeKind;
  id: string;
}

export type ModelChangeListener = (event: ModelChangeEvent) => void;

export interface LodSummary {
  enabled: boolean;
  /** 各档位（含原始网格，下标 0 恒为原始） */
  levels: { ratio: number; triangles: number }[];
  /** 当前生效的档位下标 */
  active: number;
  /** 档位切换被暂停的原因（例如伪彩标量场激活时必须回到全分辨率） */
  suspended: string | null;
}

interface ModelRecord {
  id: string;
  name: string;
  kind: ModelKind;
  mesh: Mesh;
  /** 全分辨率几何：带 BVH，是拾取 / stencil 封口 / 各类分析的基准 */
  geometry: BufferGeometry;
  /** 拾取专用网格：始终引用全分辨率几何，不进场景图，矩阵手动同步 */
  pickMesh: Mesh;
  material: MeshStandardMaterial;
  /** 半透明双 pass 用的背面网格；不启用时为 null */
  twin: Mesh<BufferGeometry, MeshStandardMaterial> | null;
  uniforms: MedicalUniforms;
  data: MeshData;
  stats: MeshStats;
  parseMs: number;
  bvhMs: number;
  visible: boolean;
  opacity: number;
  dataVersion: number;
  source: 'sample' | 'file' | 'imaging' | 'boolean';
  format: string;
  position: Vector3;
  rotationYDeg: number;
  scalarFields: Map<string, ScalarField>;
  activeScalar: string | null;
  /** LOD 档位（不含原始档）；空表示未生成 */
  lodLevels: LodLevel[];
  lodEnabled: boolean;
  /** 当前显示的档位下标，0 表示全分辨率 */
  lodActive: number;
  lodSuspended: string | null;
}

let uid = 0;
function nextId(): string {
  uid += 1;
  return `m${uid}`;
}

/**
 * 模型管理：几何、材质、变换、显隐、选中与资源释放。
 *
 * 关键约束：
 * 1. 每次几何数据变更都必须递增 dataVersion 并重建 BVH，
 *    否则会出现"顶点动了、BVH 还是旧的"导致拾取错位。
 * 2. 几何与材质在 remove 时显式 dispose，是 PERF-005 泄漏回归的基础。
 * 3. 标量场与几何强绑定：顶点数量一变（减面/平滑）就必须整体作废，
 *    否则伪彩会按旧顶点序着色，图像与数值面板对不上。
 */
export class ModelManager {
  readonly root = new Group();

  private records = new Map<string, ModelRecord>();
  private changeListeners = new Set<ModelChangeListener>();
  private selectedId: string | null = null;
  private selectionBox: Box3Helper | null = null;
  private bvhWorker: GenerateMeshBVHWorker | null = null;
  private clippingPlanes: Plane[] = [];
  private shaderSettings: ShaderSettings | null = null;
  private readonly tmpVector = new Vector3();
  private readonly tmpVector2 = new Vector3();

  constructor() {
    this.root.name = 'model-root';
  }

  /**
   * 订阅模型资源变更（几何被替换 / 模型被删除 / LOD 档位被重建）。
   *
   * 回调是**同步**触发的：订阅方必须在下一次渲染之前解除对旧几何的引用。
   */
  onChange(listener: ModelChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private emitChange(event: ModelChangeEvent): void {
    for (const listener of Array.from(this.changeListeners)) listener(event);
  }

  add(data: MeshData, options: AddModelOptions): ModelSummary {
    const scale = options.scaleToMm ?? 1;
    const meshData: MeshData = scale === 1 ? data : scaleMeshData(data, scale);
    const { geometry, bvhMs } = createGeometry(meshData);
    return this.registerModelRecord(meshData, options, geometry, bvhMs);
  }

  /**
   * 异步添加模型：优先在 Worker 线程构建 SAH BVH，避免大模型导入或重建时主线程卡顿。
   */
  async addAsync(data: MeshData, options: AddModelOptions): Promise<ModelSummary> {
    const scale = options.scaleToMm ?? 1;
    const meshData: MeshData = scale === 1 ? data : scaleMeshData(data, scale);
    const { geometry, bvhMs } = await this.buildGeometryAsync(meshData);
    return this.registerModelRecord(meshData, options, geometry, bvhMs);
  }

  private async buildGeometryAsync(
    data: MeshData,
  ): Promise<{ geometry: BufferGeometry; bvhMs: number }> {
    const geometry = createDisplayGeometry(data);
    const started = performance.now();
    let builtAsync = false;

    if (typeof Worker !== 'undefined') {
      try {
        if (!this.bvhWorker) this.bvhWorker = new GenerateMeshBVHWorker();
        if (!this.bvhWorker.running) {
          const bvh = await this.bvhWorker.generate(geometry, { strategy: SAH, targetLeafSize: 8 });
          (geometry as BufferGeometry & { boundsTree?: unknown }).boundsTree = bvh;
          builtAsync = true;
        }
      } catch {
        // Worker 不可用或失败时回退同步构建
      }
    }

    if (!builtAsync) {
      geometry.computeBoundsTree({ strategy: SAH, targetLeafSize: 8 });
    }
    return { geometry, bvhMs: performance.now() - started };
  }

  private registerModelRecord(
    meshData: MeshData,
    options: AddModelOptions,
    geometry: BufferGeometry,
    bvhMs: number,
  ): ModelSummary {
    const id = nextId();

    const palette = KIND_PALETTE[options.kind];
    const material = new MeshStandardMaterial({
      color: new Color(palette.color),
      roughness: palette.roughness,
      metalness: palette.metalness,
      side: DoubleSide, // 非闭合模型（如单层骨皮质）需要双面可见
      clippingPlanes: this.clippingPlanes,
      clipShadows: true,
    });
    const uniforms = createMedicalUniforms();
    injectMedicalShader(material, uniforms);

    const mesh = new Mesh(geometry, material);
    mesh.name = options.name;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.userData.modelId = id;
    mesh.renderOrder = options.kind === 'implant' ? 2 : 1;

    // 拾取网格与显示网格分离：LOD 只换显示几何，测量与截面必须永远落在全分辨率上，
    // 否则"屏幕上看到的"和"量出来的"会差一个减面误差。
    const pickMesh = new Mesh(geometry, material);
    pickMesh.name = `${options.name}（拾取）`;
    pickMesh.userData.modelId = id;
    pickMesh.matrixAutoUpdate = false;
    pickMesh.visible = false;

    const stats = computeMeshStats(meshData);

    const record: ModelRecord = {
      id,
      name: options.name,
      kind: options.kind,
      mesh,
      geometry,
      pickMesh,
      material,
      twin: null,
      uniforms,
      data: meshData,
      stats,
      parseMs: options.parseMs,
      bvhMs,
      visible: true,
      opacity: 1,
      dataVersion: 1,
      source: options.source,
      format: options.format,
      position: new Vector3(),
      rotationYDeg: 0,
      scalarFields: new Map(),
      activeScalar: null,
      lodLevels: [],
      lodEnabled: false,
      lodActive: 0,
      lodSuspended: null,
    };

    this.records.set(id, record);
    this.root.add(mesh);
    this.syncPickMesh(record);
    if (this.shaderSettings) this.syncShader(record);

    if (!this.selectedId) this.select(id);
    return this.toSummary(record);
  }

  remove(id: string): void {
    const record = this.records.get(id);
    if (!record) return;
    if (this.selectedId === id) this.select(null);

    this.root.remove(record.mesh);
    record.geometry.disposeBoundsTree();
    record.geometry.dispose();
    record.material.dispose();
    if (record.twin) record.twin.material.dispose();
    this.disposeLodLevels(record);
    this.records.delete(id);
    this.emitChange({ kind: 'removed', id });
  }

  clear(): void {
    for (const id of Array.from(this.records.keys())) this.remove(id);
  }

  /**
   * 用新几何替换模型的顶点数据（减面、平滑等处理后调用）。
   *
   * 三件事必须同时做，否则会出现"顶点动了、BVH 还是旧的"导致拾取错位：
   * 释放旧几何、重建 BVH、递增 dataVersion。材质与变换保持不变。
   *
   * 标量场在这里整体作废：顶点数与顶点序都变了，旧标量无法逐顶点对应。
   */
  replaceGeometry(id: string, data: MeshData): ModelSummary | null {
    const record = this.records.get(id);
    if (!record) return null;

    const { geometry, bvhMs } = createGeometry(data);
    return this.applyReplacedGeometry(record, id, data, geometry, bvhMs);
  }

  /**
   * 异步替换几何：优先在 Worker 线程构建 SAH BVH，避免高面数收尾冻结主线程；
   * Worker 不可用或正在占用时自动回退同步构建。
   */
  async replaceGeometryAsync(id: string, data: MeshData): Promise<ModelSummary | null> {
    const existing = this.records.get(id);
    if (!existing) return null;

    const { geometry, bvhMs } = await this.buildGeometryAsync(data);

    const current = this.records.get(id);
    if (!current) {
      geometry.disposeBoundsTree();
      geometry.dispose();
      return null;
    }
    return this.applyReplacedGeometry(current, id, data, geometry, bvhMs);
  }

  private applyReplacedGeometry(
    record: ModelRecord,
    id: string,
    data: MeshData,
    geometry: BufferGeometry,
    bvhMs: number,
  ): ModelSummary {
    record.geometry.disposeBoundsTree();
    record.geometry.dispose();

    record.geometry = geometry;
    record.pickMesh.geometry = geometry;
    record.mesh.geometry = geometry;
    if (record.twin) record.twin.geometry = geometry;
    record.data = data;
    record.stats = computeMeshStats(data);
    record.bvhMs = bvhMs;
    record.dataVersion += 1;
    record.scalarFields.clear();
    record.activeScalar = null;
    // 顶点数与顶点序都变了，旧档位无法逐顶点对应，必须整体作废
    this.disposeLodLevels(record);
    record.lodActive = 0;
    record.lodSuspended = null;
    record.mesh.updateMatrixWorld();
    this.syncPickMesh(record);
    this.syncShader(record);
    this.updateSelectionHelper();
    this.emitChange({ kind: 'geometry', id });
    return this.toSummary(record);
  }

  get(id: string): ModelRecord | undefined {
    return this.records.get(id);
  }

  /** 供拾取使用的可见网格列表：永远返回全分辨率几何 */
  getPickableMeshes(): Mesh[] {
    return Array.from(this.records.values())
      .filter((r) => r.visible)
      .map((r) => r.pickMesh);
  }

  getMeshes(): Mesh[] {
    return Array.from(this.records.values()).map((r) => r.mesh);
  }

  /** 选中框辅助线；后处理 pass 必须把它排除，否则会把包围盒描成轮廓线 */
  get selectionHelper(): Box3Helper | null {
    return this.selectionBox;
  }

  getMeshData(id: string): MeshData | undefined {
    return this.records.get(id)?.data;
  }

  /**
   * 当前用于伪彩的标量场本体。
   *
   * 导出 PLY 时需要把标量值一起写出去（否则曲率/厚度伪彩出了工作台就看不到了），
   * 而 `toSummary` 出于 Pinia 可序列化考虑只保留元信息，不带 values。
   */
  getActiveScalarField(id: string): ScalarField | undefined {
    const record = this.records.get(id);
    if (!record?.activeScalar) return undefined;
    return record.scalarFields.get(record.activeScalar);
  }

  /**
   * 把模型的变换烘进顶点，返回世界坐标下的 MeshData。
   *
   * 布尔运算与干涉检测必须在同一坐标系下进行，而顶点存的是局部坐标。
   * 在这里统一烘焙，`boolean/` 层就永远只处理纯数组，不需要理解 Object3D。
   */
  getWorldMeshData(id: string): MeshData | undefined {
    const record = this.records.get(id);
    if (!record) return undefined;
    return applyRigidTransform(record.data, {
      position: [record.position.x, record.position.y, record.position.z],
      rotationYDeg: record.rotationYDeg,
    });
  }

  isSelected(id: string): boolean {
    return this.selectedId === id;
  }

  select(id: string | null): void {
    this.selectedId = id;
    this.updateSelectionHelper();
  }

  getSelectedId(): string | null {
    return this.selectedId;
  }

  setVisible(id: string, visible: boolean): void {
    const record = this.records.get(id);
    if (!record) return;
    record.visible = visible;
    record.mesh.visible = visible;
    if (!visible && this.selectedId === id) this.updateSelectionHelper();
  }

  setOpacity(id: string, opacity: number): void {
    const record = this.records.get(id);
    if (!record) return;
    record.opacity = Math.min(1, Math.max(0.05, opacity));
    this.syncTransparency(record);
  }

  setPosition(id: string, x: number, y: number, z: number): void {
    const record = this.records.get(id);
    if (!record) return;
    record.position.set(x, y, z);
    record.mesh.position.copy(record.position);
    record.mesh.updateMatrixWorld();
    this.syncPickMesh(record);
    this.updateSelectionHelper();
  }

  setRotationY(id: string, degrees: number): void {
    const record = this.records.get(id);
    if (!record) return;
    record.rotationYDeg = degrees;
    record.mesh.rotation.set(0, (degrees * Math.PI) / 180, 0);
    record.mesh.updateMatrixWorld();
    this.syncPickMesh(record);
    this.updateSelectionHelper();
  }

  /** 所有可见模型的世界包围盒 */
  getVisibleBounds(): Box3 {
    const box = new Box3();
    let has = false;
    for (const record of this.records.values()) {
      if (!record.visible) continue;
      record.mesh.updateMatrixWorld();
      const b = new Box3().setFromObject(record.mesh);
      if (b.isEmpty()) continue;
      has ? box.union(b) : box.copy(b);
      has = true;
    }
    return box;
  }

  applyClippingPlanes(planes: Plane[]): void {
    this.clippingPlanes = planes;
    for (const record of this.records.values()) {
      record.material.clippingPlanes = planes;
      record.material.needsUpdate = true;
      if (record.twin) {
        record.twin.material.clippingPlanes = planes;
        record.twin.material.needsUpdate = true;
      }
    }
  }

  /** 全局着色器设置：伪彩、Fresnel、屏幕空间描边、双 pass 半透明 */
  applyShaderSettings(settings: ShaderSettings): void {
    this.shaderSettings = settings;
    for (const record of this.records.values()) {
      this.syncShader(record);
      this.syncTransparency(record);
    }
  }

  /**
   * 写入一个顶点标量场（曲率、厚度……）。
   *
   * 只保存数据，不改几何；着色要等 `setActiveScalar` 把它挂到 `scalar` 属性上。
   */
  setScalarField(id: string, field: ScalarField): boolean {
    const record = this.records.get(id);
    if (!record) return false;
    const vertexCount = record.data.position.length / 3;
    if (field.values.length !== vertexCount) return false;
    record.scalarFields.set(field.name, field);
    return true;
  }

  /** 切换当前用于伪彩的标量场；传 null 关闭伪彩 */
  setActiveScalar(id: string, name: string | null): boolean {
    const record = this.records.get(id);
    if (!record) return false;

    if (name === null) {
      record.activeScalar = null;
      record.geometry.deleteAttribute(SCALAR_ATTRIBUTE);
      record.lodSuspended = null;
      this.syncShader(record);
      return true;
    }

    const field = record.scalarFields.get(name);
    if (!field) return false;
    record.activeScalar = name;
    record.geometry.setAttribute(SCALAR_ATTRIBUTE, new BufferAttribute(field.values, 1));
    // 伪彩标量与顶点一一对应，减面档位的顶点数不同、顺序也不同，
    // 硬套会让颜色错位。此时必须回到全分辨率，而不是"颜色凑合看"。
    if (record.lodActive !== 0) this.applyLodLevel(record, 0);
    record.lodSuspended = record.lodLevels.length > 0 ? '伪彩标量场激活，需全分辨率顶点' : null;
    this.syncShader(record);
    return true;
  }

  // ---- LOD ----

  /**
   * 写入 LOD 档位（不含原始档）。
   *
   * 档位几何**不建 BVH**：它们只用于显示，拾取永远走全分辨率几何。
   * 这一点同时省掉了档位构建时最贵的一步。
   */
  setLodLevels(id: string, levels: { ratio: number; data: MeshData }[]): LodSummary | null {
    const record = this.records.get(id);
    if (!record) return null;

    this.disposeLodLevels(record);
    record.lodLevels = levels
      .map((level) => ({
        ratio: level.ratio,
        triangles: (level.data.index?.length ?? level.data.position.length / 3) / 3,
        geometry: createDisplayGeometry(level.data),
      }))
      // 面数从多到少排序，选择函数依赖这个顺序
      .sort((a, b) => b.triangles - a.triangles);

    if (record.activeScalar) {
      record.lodSuspended = '伪彩标量场激活，需全分辨率顶点';
      this.applyLodLevel(record, 0);
    }
    this.emitChange({ kind: 'lod', id });
    return this.lodSummary(record);
  }

  clearLod(id: string): void {
    const record = this.records.get(id);
    if (!record) return;
    this.applyLodLevel(record, 0);
    this.disposeLodLevels(record);
    record.lodEnabled = false;
    record.lodSuspended = null;
    this.emitChange({ kind: 'lod', id });
  }

  setLodEnabled(id: string, enabled: boolean): void {
    const record = this.records.get(id);
    if (!record) return;
    record.lodEnabled = enabled && record.lodLevels.length > 0;
    if (!record.lodEnabled) {
      this.applyLodLevel(record, 0);
      record.lodSuspended = null;
    }
  }

  /**
   * 按相机距离为所有启用 LOD 的模型选档。
   *
   * 在帧回调里调用（每帧都调，但只有相机变化时才会真的换档）。
   *
   * @returns 本次发生档位切换的模型数
   */
  updateLod(camera: PerspectiveCamera): number {
    let switched = 0;
    for (const record of this.records.values()) {
      if (!record.lodEnabled || record.lodLevels.length === 0) continue;
      if (record.activeScalar) continue; // 伪彩激活时锁在全分辨率

      const sphere = record.geometry.boundingSphere;
      if (!sphere) continue;
      const center = this.tmpVector.copy(sphere.center).applyMatrix4(record.mesh.matrixWorld);
      const scale = this.tmpVector2.setFromMatrixScale(record.mesh.matrixWorld).x;
      const distance = camera.position.distanceTo(center);
      const ratio = lodDistanceRatio(distance, sphere.radius * scale);

      const specs = this.lodSpecs(record);
      const next = selectLodLevelWithHysteresis(record.lodActive, ratio, specs);
      if (next !== record.lodActive && next >= 0) {
        this.applyLodLevel(record, next);
        switched += 1;
      }
    }
    return switched;
  }

  lodSummaryOf(id: string): LodSummary | null {
    const record = this.records.get(id);
    return record ? this.lodSummary(record) : null;
  }

  /**
   * 当前用于显示的几何（LOD 生效时是减面档位）。
   *
   * stencil 封口必须用它：封口面是按"背面数 − 正面数"在**可见表面**上数出来的，
   * 如果计数用全分辨率而画面用减面档位，封口边缘会从可见轮廓里露出来。
   */
  getDisplayGeometry(id: string): BufferGeometry | undefined {
    const record = this.records.get(id);
    return record ? this.displayGeometry(record) : undefined;
  }

  list(): ModelSummary[] {
    return Array.from(this.records.values()).map((r) => this.toSummary(r));
  }

  summary(id: string): ModelSummary | undefined {
    const record = this.records.get(id);
    return record ? this.toSummary(record) : undefined;
  }

  dispose(): void {
    this.clear();
    this.changeListeners.clear();
    if (this.bvhWorker) {
      this.bvhWorker.dispose();
      this.bvhWorker = null;
    }
    if (this.selectionBox) {
      this.root.remove(this.selectionBox);
      this.selectionBox.geometry.dispose();
      (this.selectionBox.material as { dispose: () => void }).dispose();
      this.selectionBox = null;
    }
  }

  /** 把全局着色器设置落到单个模型的 uniform 上 */
  private syncShader(record: ModelRecord): void {    const settings = this.shaderSettings;
    if (!settings) return;

    const field = record.activeScalar ? record.scalarFields.get(record.activeScalar) : undefined;
    const enabled = settings.pseudoColor && field !== undefined;
    const manual = settings.rangeMode === 'manual';
    const min = manual ? settings.rangeMin : field?.min ?? 0;
    const max = manual ? settings.rangeMax : field?.max ?? 1;

    applyPseudoColor(
      record.uniforms,
      COLOR_RAMPS[settings.ramp],
      min,
      max,
      enabled ? settings.pseudoMix : 0,
    );
    applyFresnelEdge(
      record.uniforms,
      settings.fresnel ? settings.fresnelStrength : 0,
      settings.fresnelPower,
      settings.fresnelColor,
    );
  }

  /**
   * 半透明渲染策略。
   *
   * three 对 `transparent + DoubleSide` 的材质**默认就会分两遍画**（先背面后正面），
   * 代价是每帧两次 `material.side` 改写 + `needsUpdate = true`，每次都要重算程序缓存键。
   * 所以这里提供的是三种明确可比的策略，而不是重复实现一遍默认行为：
   *
   * - 单 pass（`forceSinglePass = true`）：一遍画完，最省，但同一模型自身的面片
   *   按索引序绘制，嵌套处会出现"里层压住外层"；
   * - 隐式双 pass（three 默认）：视觉正确，每帧两次材质状态改写；
   * - 显式双 pass（本实现）：背面/正面各用一个**静态**材质，共享同一组 uniform，
   *   视觉与隐式一致，但没有每帧的材质改写。
   *
   * 显式双 pass 只对闭合模型有意义：非闭合模型（单层表面）没有"背面"可画，退回隐式路径。
   */
  private syncTransparency(record: ModelRecord): void {
    const settings = this.shaderSettings;
    const transparent = record.opacity < 1;
    const mode = settings?.twoPassTransparency ? 'explicit' : 'single';
    const explicit = transparent && mode === 'explicit' && record.stats.isClosed;

    record.material.opacity = record.opacity;
    record.material.transparent = transparent;
    record.material.depthWrite = !transparent;
    record.material.side = explicit ? FrontSide : DoubleSide;
    // 单 pass 模式下必须显式关掉 three 的隐式双 pass，否则"关掉开关"并不会真的少画一遍
    record.material.forceSinglePass = transparent && mode === 'single';
    record.material.needsUpdate = true;

    if (explicit) {
      if (!record.twin) {
        const material = record.material.clone();
        material.side = BackSide;
        material.transparent = true;
        material.depthWrite = false;
        material.forceSinglePass = true;
        material.clippingPlanes = this.clippingPlanes;
        // 背面 pass 必须共用同一组 uniform，否则伪彩/轮廓在正反两面不一致
        injectMedicalShader(material, record.uniforms);
        record.twin = new Mesh(this.displayGeometry(record), material);
        record.twin.name = `${record.name}（背面 pass）`;
        record.twin.matrixAutoUpdate = false;
        record.mesh.add(record.twin);
      }
      const twin = record.twin;
      twin.geometry = this.displayGeometry(record);
      twin.material.opacity = record.opacity;
      twin.material.clippingPlanes = this.clippingPlanes;
      twin.material.needsUpdate = true;
      twin.visible = true;
      twin.renderOrder = 3;
      record.mesh.renderOrder = 4;
      return;
    }

    if (record.twin) record.twin.visible = false;
    record.mesh.renderOrder = transparent ? 3 : record.kind === 'implant' ? 2 : 1;
  }

  // ---- LOD / 拾取网格的内部实现 ----

  /** 当前应当显示的几何：档位 0 为全分辨率 */
  private displayGeometry(record: ModelRecord): BufferGeometry {
    if (record.lodActive <= 0) return record.geometry;
    return record.lodLevels[record.lodActive - 1]?.geometry ?? record.geometry;
  }

  private applyLodLevel(record: ModelRecord, index: number): void {
    const clamped = Math.max(0, Math.min(index, record.lodLevels.length));
    record.lodActive = clamped;
    const geometry = this.displayGeometry(record);
    record.mesh.geometry = geometry;
    if (record.twin) record.twin.geometry = geometry;
  }

  private disposeLodLevels(record: ModelRecord): void {
    for (const level of record.lodLevels) level.geometry.dispose();
    record.lodLevels = [];
    record.lodActive = 0;
    // 显示网格可能正引用某个档位。档位几何已经 dispose，必须**立刻**换回全分辨率：
    // 留到下一帧的话，three 会把这个已释放的几何重新登记一遍，显存里就多出一份
    // 永远没人释放的缓冲（`renderer.info.memory.geometries` 会随之缓慢上涨）。
    record.mesh.geometry = record.geometry;
    if (record.twin) record.twin.geometry = record.geometry;
  }

  private lodSpecs(record: ModelRecord): LodLevelSpec[] {
    return [
      { ratio: 1, triangles: record.stats.triangleCount },
      ...record.lodLevels.map((level) => ({ ratio: level.ratio, triangles: level.triangles })),
    ];
  }

  private lodSummary(record: ModelRecord): LodSummary {
    return {
      enabled: record.lodEnabled,
      levels: this.lodSpecs(record).map((spec) => ({ ratio: spec.ratio, triangles: spec.triangles })),
      active: record.lodActive,
      suspended: record.lodSuspended,
    };
  }

  /** 拾取网格不参与场景图，矩阵必须手动跟随显示网格 */
  private syncPickMesh(record: ModelRecord): void {
    record.pickMesh.matrix.copy(record.mesh.matrix);
    record.pickMesh.matrixWorld.copy(record.mesh.matrixWorld);
    record.pickMesh.matrixWorldNeedsUpdate = false;
  }

  private toSummary(record: ModelRecord): ModelSummary {
    return {
      id: record.id,
      name: record.name,
      kind: record.kind,
      visible: record.visible,
      opacity: record.opacity,
      stats: record.stats,
      parseMs: record.parseMs,
      bvhMs: record.bvhMs,
      dataVersion: record.dataVersion,
      source: record.source,
      format: record.format,
      position: [record.position.x, record.position.y, record.position.z],
      rotationYDeg: record.rotationYDeg,
      scalarFields: Array.from(record.scalarFields.values()).map((f) => ({
        name: f.name,
        label: f.label,
        unit: f.unit,
        min: f.min,
        max: f.max,
      })),
      activeScalar: record.activeScalar,
      lod: this.lodSummary(record),
    };
  }

  private updateSelectionHelper(): void {
    if (this.selectionBox) {
      this.root.remove(this.selectionBox);
      this.selectionBox.geometry.dispose();
      (this.selectionBox.material as { dispose: () => void }).dispose();
      this.selectionBox = null;
    }
    if (!this.selectedId) return;
    const record = this.records.get(this.selectedId);
    if (!record || !record.visible) return;

    record.mesh.updateMatrixWorld();
    const box = new Box3().setFromObject(record.mesh);
    if (box.isEmpty()) return;
    // 选中框用中性蓝灰，与截面轮廓（青色）区分，避免两套框线混在一起
    const helper = new Box3Helper(box, new Color('#4b6b88'));
    helper.renderOrder = 10;
    this.selectionBox = helper;
    this.root.add(helper);
  }
}

function createGeometry(data: MeshData): { geometry: BufferGeometry; bvhMs: number } {
  const geometry = createDisplayGeometry(data);
  const started = performance.now();
  geometry.computeBoundsTree({ strategy: SAH, targetLeafSize: 8 });
  return { geometry, bvhMs: performance.now() - started };
}

/** 只用于显示的几何：顶点 + 索引 + 法线 + 包围体，不建 BVH */
function createDisplayGeometry(data: MeshData): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(data.position, 3));
  if (data.index) geometry.setIndex(new BufferAttribute(data.index, 1));

  geometry.setAttribute('normal', new BufferAttribute(computeNormals(data, 'angle'), 3));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

function scaleMeshData(data: MeshData, scale: number): MeshData {
  const position = new Float32Array(data.position.length);
  for (let i = 0; i < data.position.length; i++) position[i] = data.position[i] * scale;
  return { ...data, position };
}
