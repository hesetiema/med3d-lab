import { Box3, Sphere, Vector3 } from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { PerspectiveCamera } from 'three';

const DEFAULT_DIRECTION = new Vector3(1, 0.75, 1).normalize();
const DEFAULT_TARGET = new Vector3(0, 0, 0);

/**
 * 相机与轨道控制器封装。
 *
 * 复位逻辑保留"首次 fitToBox"的目标与距离，
 * 这样导入新模型后按 R 键能回到用户真正在看的视角，而不是世界原点。
 */
export class CameraRig {
  readonly controls: OrbitControls;

  /**
   * 相机被代码改动时触发（fitToBox / reset / alignAxis）。
   * 按需渲染下必须显式通知，否则控制器下一帧报"无变化"，画面会停在上一个视角。
   */
  onChange: (() => void) | null = null;

  private homeTarget = DEFAULT_TARGET.clone();
  private homePosition = new Vector3(160, 120, 160);

  constructor(
    readonly camera: PerspectiveCamera,
    domElement: HTMLElement,
  ) {
    this.controls = new OrbitControls(camera, domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.rotateSpeed = 0.85;
    this.controls.panSpeed = 0.9;
    this.controls.zoomSpeed = 0.9;
    this.controls.minDistance = 1;
    this.controls.maxDistance = 5000;
    this.camera.position.copy(this.homePosition);
    this.controls.target.copy(this.homeTarget);
    this.controls.update();
  }

  /** 让包围盒充满视口，fov 方向留 60% 余量 */
  fitToBox(box: Box3, factor = 1.6): void {
    if (box.isEmpty()) return;
    const sphere = box.getBoundingSphere(new Sphere());
    const radius = Math.max(sphere.radius, 1e-3);
    const fov = (this.camera.fov * Math.PI) / 180;
    const distance = (radius / Math.sin(fov / 2)) * factor;

    this.homeTarget.copy(sphere.center);
    // 立方体包围球到包围盒角点的距离偏大，按包围盒对角线缩放更贴合视觉
    this.homePosition.copy(sphere.center).addScaledVector(DEFAULT_DIRECTION, distance);

    this.camera.position.copy(this.homePosition);
    this.camera.near = Math.max(distance / 1000, 0.1);
    this.camera.far = distance * 20;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(this.homeTarget);
    this.controls.update();
    this.onChange?.();
  }

  /** 回到上一次适配的视角 */
  reset(): void {
    this.camera.position.copy(this.homePosition);
    this.controls.target.copy(this.homeTarget);
    this.controls.update();
    this.onChange?.();
  }

  /** 正视角：沿 -Z 看（近似轴位方向），用于快速对照 */
  alignAxis(axis: 'x' | 'y' | 'z'): void {
    const target = this.controls.target;
    const distance = this.camera.position.distanceTo(target) || 200;
    const dir = new Vector3(
      axis === 'x' ? 1 : 0,
      axis === 'y' ? 1 : 0,
      axis === 'z' ? 1 : 0,
    );
    this.camera.position.copy(target).addScaledVector(dir, distance);
    if (axis === 'y') this.camera.position.z += 0.001;
    this.camera.up.set(0, 1, 0);
    if (axis === 'y') this.camera.up.set(0, 0, -1);
    this.camera.lookAt(target);
    this.controls.update();
    this.onChange?.();
  }

  dispose(): void {
    this.controls.dispose();
  }
}
