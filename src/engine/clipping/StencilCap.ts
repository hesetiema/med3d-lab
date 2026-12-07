import {
  AlwaysStencilFunc,
  BackSide,
  DecrementWrapStencilOp,
  DoubleSide,
  FrontSide,
  Group,
  IncrementWrapStencilOp,
  Mesh,
  MeshBasicMaterial,
  NotEqualStencilFunc,
  PlaneGeometry,
  Quaternion,
  Vector3,
  ZeroStencilOp,
} from 'three';
import type { BufferGeometry, Matrix4, Plane, Sphere } from 'three';
import type { ModelManager } from '../ModelManager';

/** 与几何封口一致的暖色，保证两种方案切换时观感不跳变 */
const CAP_COLOR = 0xd9a86a;

interface CapEntry {
  back: Mesh;
  front: Mesh;
  cap: Mesh;
}

export interface StencilCapStats {
  /** 参与封口的模型数（闭合且可见） */
  models: number;
  /** 可见但被跳过的模型数（非闭合，stencil 计数对它们没有意义） */
  skipped: number;
}

/**
 * 截面填充 · stencil 双 pass 方案（CLIP-003 备选方案落地）。
 *
 * 原理：剖切平面把闭合实体切开后，沿视线方向数"背面数 − 正面数"。
 * 计数非零的像素，就是视线穿过剖面进入实体内部的位置——那里需要补一块封口面。
 *
 *   pass 1  背面：stencil +1（colorWrite / depthWrite / depthTest 全关）
 *   pass 2  正面：stencil −1
 *   pass 3  在剖切平面上画一个大四边形，只画 stencil ≠ 0 的像素，并顺手把 stencil 清零
 *
 * 与几何封口（SectionOutline 的轮廓三角化）的取舍：
 * - stencil 视觉上永远正确，非凸、带孔截面也不会自交；
 * - 但它只存在于帧缓冲里，拿不到几何，因此算不了面积、导不出封口面；
 * - 需要闭合网格：非闭合模型（单层骨皮质）计数会漏，视觉上出现"破洞"，直接跳过。
 *
 * 两者在 UI 上可切换，验证的是同一件事的两种代价。
 */
export class StencilCap {
  readonly group = new Group();

  private entries = new Map<string, CapEntry>();
  private readonly backMaterial: MeshBasicMaterial;
  private readonly frontMaterial: MeshBasicMaterial;
  private readonly capMaterial: MeshBasicMaterial;
  private readonly planeGeometry = new PlaneGeometry(1, 1);
  private enabled = false;

  private readonly tmpQuaternion = new Quaternion();
  private readonly tmpCenter = new Vector3();
  private readonly tmpScale = new Vector3();
  private readonly zAxis = new Vector3(0, 0, 1);

  constructor(private readonly models: ModelManager) {
    this.group.name = 'stencil-cap';
    this.group.visible = false;

    // 计数 pass 必须同时关掉颜色、深度写入与深度测试：
    // 深度测试一旦打开，被遮挡的背面不再计数，剖面就会缺一块。
    const counter = {
      colorWrite: false,
      depthWrite: false,
      depthTest: false,
      stencilWrite: true,
      stencilFunc: AlwaysStencilFunc,
    } as const;

    this.backMaterial = new MeshBasicMaterial({
      ...counter,
      side: BackSide,
      stencilZPass: IncrementWrapStencilOp,
    });
    this.frontMaterial = new MeshBasicMaterial({
      ...counter,
      side: FrontSide,
      stencilZPass: DecrementWrapStencilOp,
    });

    // 封口面：stencil ≠ 0 才画；三个 op 都置零，保证下一个模型从干净的 stencil 开始。
    // 深度测试保留，让更近的物体能正确遮挡封口面。
    this.capMaterial = new MeshBasicMaterial({
      color: CAP_COLOR,
      side: DoubleSide,
      stencilWrite: true,
      stencilFunc: NotEqualStencilFunc,
      stencilRef: 0,
      stencilFail: ZeroStencilOp,
      stencilZFail: ZeroStencilOp,
      stencilZPass: ZeroStencilOp,
    });
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.group.visible = enabled;
    if (!enabled) this.clear();
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * 按当前剖切平面重建各模型的计数网格与封口面。
   *
   * 必须在剖切平面变化、模型增删、模型变换之后调用。
   */
  update(plane: Plane): StencilCapStats {
    if (!this.enabled) return { models: 0, skipped: 0 };

    this.pruneMissingModels();
    this.applyClipping(plane);

    let models = 0;
    let skipped = 0;
    let order = 0;

    for (const summary of this.models.list()) {
      const record = this.models.get(summary.id);
      if (!record || !record.visible) continue;
      if (!summary.stats.isClosed) {
        skipped += 1;
        continue;
      }

      const geometry = this.models.getDisplayGeometry(summary.id) ?? record.geometry;
      const entry = this.ensureEntry(summary.id, geometry, record.mesh.matrixWorld);
      this.placeCap(entry.cap, plane, geometry.boundingSphere, record.mesh.matrixWorld);

      // 同一模型的三个 pass 必须相邻且有序，否则 stencil 计数会串到别的模型上
      entry.back.renderOrder = 20 + order * 3;
      entry.front.renderOrder = 20 + order * 3;
      entry.cap.renderOrder = 21 + order * 3;
      order += 1;
      models += 1;
    }

    return { models, skipped };
  }

  private ensureEntry(id: string, geometry: BufferGeometry, worldMatrix: Matrix4): CapEntry {
    let entry = this.entries.get(id);
    if (!entry) {
      const back = new Mesh(geometry, this.backMaterial);
      const front = new Mesh(geometry, this.frontMaterial);
      const cap = new Mesh(this.planeGeometry, this.capMaterial);
      for (const mesh of [back, front, cap]) {
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
      }
      entry = { back, front, cap };
      this.entries.set(id, entry);
      this.group.add(back, front, cap);
    }

    // 几何可能被替换（减面/平滑），引用必须跟着更新
    entry.back.geometry = geometry;
    entry.front.geometry = geometry;
    for (const mesh of [entry.back, entry.front]) {
      mesh.matrix.copy(worldMatrix);
      mesh.matrixWorldNeedsUpdate = true;
    }
    return entry;
  }

  private applyClipping(plane: Plane): void {
    // 计数 pass 必须被同一个平面裁剪，否则会把被切掉的部分也数进去
    for (const material of [this.backMaterial, this.frontMaterial]) {
      const current = material.clippingPlanes;
      if (current && current.length === 1 && current[0] === plane) continue;
      material.clippingPlanes = [plane];
      material.needsUpdate = true;
    }
  }

  /** 把封口四边形摆到剖切平面上，尺寸覆盖模型包围球 */
  private placeCap(
    cap: Mesh,
    plane: Plane,
    sphere: Sphere | null,
    worldMatrix: Matrix4,
  ): void {
    if (!sphere) {
      cap.visible = false;
      return;
    }

    // 包围球心（局部）→ 世界，再投影到平面上：四边形只需覆盖剖面，不必覆盖整个模型
    const center = this.tmpCenter.copy(sphere.center).applyMatrix4(worldMatrix);
    const distance = plane.distanceToPoint(center);
    center.addScaledVector(plane.normal, -distance);

    const size = Math.max(sphere.radius * 2.4, 1);
    this.tmpQuaternion.setFromUnitVectors(this.zAxis, plane.normal);
    this.tmpScale.set(size, size, 1);
    cap.matrix.compose(center, this.tmpQuaternion, this.tmpScale);
    cap.matrixWorldNeedsUpdate = true;
    cap.visible = true;
  }

  private pruneMissingModels(): void {
    for (const [id, entry] of this.entries) {
      const record = this.models.get(id);
      if (record && record.visible) continue;
      this.group.remove(entry.back, entry.front, entry.cap);
      this.entries.delete(id);
    }
  }

  private clear(): void {
    for (const entry of this.entries.values()) {
      this.group.remove(entry.back, entry.front, entry.cap);
    }
    this.entries.clear();
  }

  dispose(): void {
    this.clear();
    this.planeGeometry.dispose();
    this.backMaterial.dispose();
    this.frontMaterial.dispose();
    this.capMaterial.dispose();
  }
}
