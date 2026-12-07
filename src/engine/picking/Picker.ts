import { Raycaster, Vector2, Vector3 } from 'three';
import type { PerspectiveCamera } from 'three';
import type { Vec3 } from '@/core/types';
import type { ModelManager } from '../ModelManager';

export interface PickResult {
  modelId: string;
  point: Vec3;
  /** 世界空间法线，用于标签偏移与测厚方向 */
  normal: Vec3;
  distance: number;
  triangleIndex: number;
}

/**
 * BVH 加速的表面拾取（MEAS-001 / GEO-001）。
 *
 * 只对可见模型发射一条射线，并开启 firstHitOnly，
 * 让 BVH 在找到首个命中后立即终止遍历，而不是收集全部交点再排序。
 */
export class Picker {
  private readonly raycaster = new Raycaster();
  private readonly ndc = new Vector2();

  constructor(
    private readonly camera: PerspectiveCamera,
    private readonly models: ModelManager,
    private readonly domElement: HTMLElement,
  ) {
    this.raycaster.firstHitOnly = true;
  }

  pickFromClient(clientX: number, clientY: number): PickResult | null {
    const rect = this.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    this.ndc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    return this.pick(this.ndc);
  }

  pick(ndc: Vector2): PickResult | null {
    const meshes = this.models.getPickableMeshes();
    if (meshes.length === 0) return null;

    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(meshes, false);
    if (hits.length === 0) return null;

    const hit = hits[0];
    const modelId = hit.object.userData.modelId as string | undefined;
    if (!modelId || !hit.point) return null;

    const normal = new Vector3(0, 1, 0);
    if (hit.face) {
      normal.copy(hit.face.normal).transformDirection(hit.object.matrixWorld);
    }

    return {
      modelId,
      point: [hit.point.x, hit.point.y, hit.point.z],
      normal: [normal.x, normal.y, normal.z],
      distance: hit.distance,
      triangleIndex: hit.faceIndex ?? -1,
    };
  }

  /** 沿任意方向发射线，返回最近命中点（测厚用），不依赖鼠标位置 */
  castRay(origin: Vec3, direction: Vec3, maxDistance = 1000): Vec3 | null {
    const meshes = this.models.getPickableMeshes();
    if (meshes.length === 0) return null;
    this.raycaster.set(
      new Vector3(origin[0], origin[1], origin[2]),
      new Vector3(direction[0], direction[1], direction[2]).normalize(),
    );
    this.raycaster.near = 1e-4;
    this.raycaster.far = maxDistance;
    const hits = this.raycaster.intersectObjects(meshes, false);
    if (hits.length === 0 || !hits[0].point) return null;
    const p = hits[0].point;
    return [p.x, p.y, p.z];
  }
}
