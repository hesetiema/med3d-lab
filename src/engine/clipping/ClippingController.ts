import { Box3, Matrix4, Plane, Vector3 } from 'three';
import { normalFromEuler } from '@/core/geometry/section';
import type { ModelManager } from '../ModelManager';

export interface ClippingParams {
  enabled: boolean;
  /** 平面法线的俯仰角，度 */
  pitch: number;
  /** 平面法线的偏航角，度 */
  yaw: number;
  /** 沿法线的偏移，mm */
  offset: number;
}

/**
 * 视觉剖切控制器（CLIP-001）。
 *
 * 只做"视觉剖切"：通过 material.clippingPlanes 丢弃片段，
 * 不修改原始网格。真正切开网格需要布尔运算（M3），两条路径互不影响。
 *
 * 平面的锚点取可见模型包围盒中心，保证拖动 offset 时不会一上手就把模型切没。
 */
export class ClippingController {
  readonly plane = new Plane(new Vector3(0, 0, 1), 0);
  private params: ClippingParams = { enabled: false, pitch: 0, yaw: 0, offset: 0 };
  private anchor = new Vector3(0, 0, 0);
  private appliedPlanes: Plane[] = [];

  constructor(private readonly models: ModelManager) {}

  get current(): ClippingParams {
    return { ...this.params };
  }

  /** 用当前可见模型的包围盒重新锚定平面，模型变换/导入后调用 */
  refitAnchor(): void {
    const box: Box3 = this.models.getVisibleBounds();
    if (!box.isEmpty()) box.getCenter(this.anchor);
    this.apply();
  }

  apply(patch: Partial<ClippingParams> = {}): void {
    this.params = { ...this.params, ...patch };
    const normal = normalFromEuler(this.params.pitch, this.params.yaw);
    this.plane.normal.set(normal[0], normal[1], normal[2]);
    // constant = -n·(anchor) + offset，使 offset=0 时平面正好过锚点
    this.plane.constant = -this.plane.normal.dot(this.anchor) + this.params.offset;

    const next = this.params.enabled ? [this.plane] : [];
    const changed = next.length !== this.appliedPlanes.length;
    this.appliedPlanes = next;
    if (changed) this.models.applyClippingPlanes(next);
  }

  /** 把当前世界平面转换到指定模型局部空间，供截面提取使用 */
  toLocalPlane(worldMatrix: Matrix4): Plane {
    const local = this.plane.clone();
    local.applyMatrix4(new Matrix4().copy(worldMatrix).invert());
    return local;
  }

  /** 相机侧：让平面在视野中可读，用于给平面加可视边框（M2 增强） */
  get anchorPoint(): Vector3 {
    return this.anchor.clone();
  }

  dispose(): void {
    this.appliedPlanes = [];
    this.models.applyClippingPlanes([]);
  }
}
