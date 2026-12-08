import {
  ACESFilmicToneMapping,
  AmbientLight,
  Color,
  DirectionalLight,
  GridHelper,
  Group,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
  Box3,
} from 'three';
import { CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import type { Mesh, Object3D } from 'three';
import { CameraRig } from './CameraRig';
import { RenderScheduler } from './render/RenderScheduler';

export interface ViewerOptions {
  container: HTMLElement;
  /** 关闭抗锯齿可换取低端设备帧率，性能面板里可切换 */
  antialias?: boolean;
  /** 是否按需渲染（默认开启）；关闭后每帧都重画，用于做优化前后对照 */
  renderOnDemand?: boolean;
}

/**
 * 渲染引擎外壳：渲染器、场景、相机、循环、尺寸与生命周期。
 *
 * 职责边界：只负责"把场景画出来"，不认识业务模型（骨骼/植入物），
 * 也不做拾取与剖切。这类能力由 ModelManager / Picker / ClippingController 提供。
 */
export class Viewer {
  readonly renderer: WebGLRenderer;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly rig: CameraRig;
  readonly labelRenderer: CSS2DRenderer;

  /** 世界辅助元素（网格、坐标轴）单独成组，便于一键开关 */
  readonly helpers = new Group();

  /** 按需渲染调度器；帧率统计与性能报告都读它的计数器 */
  readonly scheduler: RenderScheduler;

  /** 最近若干帧的帧间隔（ms），只记录真正渲染了的帧；基准脚本据此算 P95 */
  readonly frameLog: number[] = [];

  private gridMaterial: import('three').Material | null = null;

  /**
   * 场景渲染钩子：非空时接管 `renderer.render(scene, camera)`。
   * 后处理（屏幕空间描边）需要在主画面之上再画一遍，必须走这里而不是另开循环。
   */
  private sceneRenderer:
    | ((renderer: WebGLRenderer, scene: Scene, camera: PerspectiveCamera) => void)
    | null = null;

  private readonly container: HTMLElement;
  private readonly resizeObserver: ResizeObserver;
  private transformControls: TransformControls | null = null;
  private transformCallback: ((pos: [number, number, number], rotYDeg: number) => void) | null = null;
  private frameHandlers = new Set<
    (deltaSeconds: number, rendered: boolean, rawFrameMs: number) => void
  >();
  private resizeHandlers = new Set<(width: number, height: number) => void>();
  private rafId = 0;
  private lastTime = 0;
  private disposed = false;
  private readonly onVisibilityChange = () => this.requestRender();
  private readonly onContextRestored = () => this.requestRender();

  constructor(options: ViewerOptions) {
    this.container = options.container;

    this.renderer = new WebGLRenderer({
      antialias: options.antialias ?? true,
      alpha: false,
      powerPreference: 'high-performance',
      stencil: true, // 剖面封口依赖 stencil buffer（M2）
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.setClearColor(new Color('#0a1119'), 1);
    // 视觉剖切的前提开关，缺了它 clippingPlanes 完全不生效
    this.renderer.localClippingEnabled = true;
    // 一帧里可能有多次 render（后处理叠加层），默认的 autoReset 会让 draw call 只剩最后一次的计数
    this.renderer.info.autoReset = false;
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.outline = 'none';
    this.container.appendChild(this.renderer.domElement);

    this.scene = new Scene();

    this.camera = new PerspectiveCamera(42, 1, 0.5, 5000);
    this.rig = new CameraRig(this.camera, this.renderer.domElement);
    this.scheduler = new RenderScheduler(options.renderOnDemand ?? true);
    // 相机被代码改动（fitToBox / reset / alignAxis）时控制器未必在下一帧报"有变化"，
    // 所以让 rig 直接通知调度器，避免"点了复位但画面没动"。
    this.rig.onChange = () => this.scheduler.invalidate();

    this.labelRenderer = new CSS2DRenderer();
    this.labelRenderer.domElement.style.position = 'absolute';
    this.labelRenderer.domElement.style.top = '0';
    this.labelRenderer.domElement.style.left = '0';
    this.labelRenderer.domElement.style.pointerEvents = 'none';
    this.container.appendChild(this.labelRenderer.domElement);

    this.setupLights();
    this.setupHelpers();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this.resize();

    // 标签页切回来 / 上下文恢复后画布内容可能已被合成器丢弃，必须补画一帧
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.renderer.domElement.addEventListener('webglcontextrestored', this.onContextRestored);
  }

  private setupLights(): void {
    // 三点布光：主光定形、补光提亮暗部、环境光保证背光面不死黑
    const hemi = new AmbientLight(0xbfd4ff, 0.55);
    this.scene.add(hemi);

    const key = new DirectionalLight(0xffffff, 2.1);
    key.position.set(1, 1.6, 1.2);
    this.scene.add(key);

    const fill = new DirectionalLight(0x8fb4ff, 0.9);
    fill.position.set(-1.2, 0.4, -0.9);
    this.scene.add(fill);

    const rim = new DirectionalLight(0x63f2d6, 0.55);
    rim.position.set(-0.4, -1, 0.8);
    this.scene.add(rim);
  }

  private setupHelpers(): void {
    const grid = new GridHelper(600, 24, 0x22334a, 0x16202e);
    grid.position.y = 0;
    const material = Array.isArray(grid.material) ? grid.material[0] : grid.material;
    material.transparent = true;
    material.opacity = 0.55;
    material.depthWrite = false;
    this.gridMaterial = material;
    this.helpers.add(grid);
    this.scene.add(this.helpers);
  }

  setHelpersVisible(visible: boolean): void {
    this.helpers.visible = visible;
  }

  /**
   * 剖切时降低网格透明度：被切掉的那部分体积里仍会留下网格线，
   * 视觉上像"浮在剖面里"，调暗后不再干扰剖面阅读。
   */
  setHelpersDim(dim: boolean): void {
    if (!this.gridMaterial) return;
    this.gridMaterial.opacity = dim ? 0.12 : 0.55;
    this.gridMaterial.needsUpdate = true;
  }

  resize(): void {
    if (this.disposed) return;
    const width = this.container.clientWidth || 1;
    const height = this.container.clientHeight || 1;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    this.labelRenderer.setSize(width, height);
    for (const handler of this.resizeHandlers) handler(width, height);
    // setSize 会清空画布，按需渲染下必须立刻补画，否则窗口缩放后是一片空白
    this.scheduler.invalidate();
  }

  /** 尺寸变化回调：后处理的 render target 需要跟着重建 */
  onResize(handler: (width: number, height: number) => void): () => void {
    this.resizeHandlers.add(handler);
    handler(this.container.clientWidth || 1, this.container.clientHeight || 1);
    return () => this.resizeHandlers.delete(handler);
  }

  fitToBox(box: Box3): void {
    this.rig.fitToBox(box);
  }

  onFrame(
    handler: (deltaSeconds: number, rendered: boolean, rawFrameMs: number) => void,
  ): () => void {
    this.frameHandlers.add(handler);
    return () => this.frameHandlers.delete(handler);
  }

  /** 场景内容变了：请求重画。engineBridge 在每次状态变更后调用 */
  requestRender(frames = 2): void {
    this.scheduler.invalidate(frames);
  }

  setRenderOnDemand(enabled: boolean): void {
    this.scheduler.setOnDemand(enabled);
  }

  get renderOnDemand(): boolean {
    return this.scheduler.isOnDemand;
  }

  /** 接管场景渲染；传 null 恢复默认的 `renderer.render(scene, camera)` */
  setSceneRenderer(
    renderer: ((renderer: WebGLRenderer, scene: Scene, camera: PerspectiveCamera) => void) | null,
  ): void {
    this.sceneRenderer = renderer;
  }

  get transformHelper(): Object3D | null {
    return this.transformControls ? this.transformControls.getHelper() : null;
  }

  setTransformGizmo(
    target: Mesh | null,
    mode: 'translate' | 'rotate' | null,
    onChange?: (pos: [number, number, number], rotYDeg: number) => void,
  ): void {
    this.transformCallback = onChange ?? null;
    if (!target || !mode) {
      if (this.transformControls) {
        this.transformControls.detach();
        this.transformControls.getHelper().visible = false;
      }
      this.requestRender();
      return;
    }

    if (!this.transformControls) {
      const tc = new TransformControls(this.camera, this.renderer.domElement);
      tc.addEventListener('dragging-changed', (event) => {
        this.rig.controls.enabled = !event.value;
        this.requestRender();
      });
      tc.addEventListener('objectChange', () => {
        const obj = tc.object;
        if (obj && this.transformCallback) {
          const rotYDeg = (obj.rotation.y * 180) / Math.PI;
          this.transformCallback([obj.position.x, obj.position.y, obj.position.z], rotYDeg);
        }
        this.requestRender();
      });
      this.scene.add(tc.getHelper());
      this.transformControls = tc;
    }

    this.transformControls.setMode(mode);
    this.transformControls.attach(target);
    this.transformControls.getHelper().visible = true;
    this.requestRender();
  }

  start(): void {
    if (this.rafId) return;
    this.lastTime = performance.now();
    this.scheduler.beginWarmup(this.lastTime);
    const loop = (now: number) => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(loop);
      // 动画用的 delta 要钳制（切回标签页时会出现几百毫秒的跳变），
      // 但性能统计必须用**未钳制**的真实帧间隔，否则慢帧会被削平成 250 ms，
      // P95 与 1% low 就都失去了意义。
      const rawMs = now - this.lastTime;
      const deltaMs = Math.min(rawMs, 250);
      this.lastTime = now;

      // OrbitControls.update() 在相机（含阻尼尾段）发生变化时返回 true
      const cameraChanged = this.rig.controls.update();
      const rendered = this.scheduler.shouldRender(now, cameraChanged);
      for (const handler of this.frameHandlers) handler(deltaMs / 1000, rendered, rawMs);
      if (!rendered) return;

      this.frameLog.push(rawMs);
      if (this.frameLog.length > 2000) this.frameLog.shift();

      this.renderer.info.reset();
      if (this.sceneRenderer) this.sceneRenderer(this.renderer, this.scene, this.camera);
      else this.renderer.render(this.scene, this.camera);
      this.labelRenderer.render(this.scene, this.camera);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  stop(): void {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
  }

  /** 顺序：监听 → 控制器 → 画布 → 渲染器，避免回调在销毁后触发 */
  dispose(): void {
    this.disposed = true;
    this.stop();
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.renderer.domElement.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.resizeObserver.disconnect();
    this.frameHandlers.clear();
    this.resizeHandlers.clear();
    if (this.transformControls) {
      this.transformControls.detach();
      this.scene.remove(this.transformControls.getHelper());
      this.transformControls.dispose();
      this.transformControls = null;
    }
    this.rig.dispose();
    this.labelRenderer.domElement.remove();
    this.renderer.domElement.remove();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
