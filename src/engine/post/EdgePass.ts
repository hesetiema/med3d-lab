import {
  Color,
  DepthTexture,
  DoubleSide,
  Mesh,
  MeshNormalMaterial,
  NearestFilter,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  UnsignedIntType,
  Vector2,
  WebGLRenderTarget,
} from 'three';
import type { ColorRepresentation, Object3D, PerspectiveCamera, Plane, WebGLRenderer } from 'three';

/**
 * 屏幕空间边缘提取（深度 + 法线 Sobel）。
 *
 * 与材质里的 Fresnel 轮廓是互补关系：
 * - Fresnel 只在掠射角处发亮，抓得到**外轮廓**，抓不到面与面之间的**折痕**
 *   （两个面朝向不同但都正对相机时 N·V 都很接近 1）；
 * - Sobel 在 G-buffer 上做差分，法线突变（折痕）与深度突变（遮挡边）都能抓到，
 *   代价是多一遍几何绘制（draw call 翻倍）——性能面板里能直接看到。
 *
 * 实现上刻意**不重绘主颜色**：主画面照常渲染到屏幕，本 pass 只把描边以半透明叠加层
 * 画上去。这样既不破坏 tone mapping / 色彩空间链路，也不影响 CSS2D 标注。
 */

export const EDGE_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/**
 * Sobel 算子：3×3 邻域，加权差分。
 *
 * 深度项除以中心深度做归一化：透视下远处的深度差天然更小，
 * 不归一化的话阈值要么在近处过灵敏、要么在远处完全失效。
 */
export const EDGE_FRAGMENT = /* glsl */ `
uniform sampler2D tNormal;
uniform sampler2D tDepth;
uniform vec2 uTexel;
uniform float uNear;
uniform float uFar;
uniform float uThreshold;
uniform float uStrength;
uniform vec3 uColor;
varying vec2 vUv;

#include <packing>

float linearDepth(vec2 uv) {
  float d = texture2D(tDepth, uv).x;
  return -perspectiveDepthToViewZ(d, uNear, uFar);
}

void main() {
  vec2 t = uTexel;

  float d00 = linearDepth(vUv + t * vec2(-1.0, -1.0));
  float d10 = linearDepth(vUv + t * vec2( 0.0, -1.0));
  float d20 = linearDepth(vUv + t * vec2( 1.0, -1.0));
  float d01 = linearDepth(vUv + t * vec2(-1.0,  0.0));
  float d11 = linearDepth(vUv);
  float d21 = linearDepth(vUv + t * vec2( 1.0,  0.0));
  float d02 = linearDepth(vUv + t * vec2(-1.0,  1.0));
  float d12 = linearDepth(vUv + t * vec2( 0.0,  1.0));
  float d22 = linearDepth(vUv + t * vec2( 1.0,  1.0));

  float gxD = (d20 + 2.0 * d21 + d22) - (d00 + 2.0 * d01 + d02);
  float gyD = (d02 + 2.0 * d12 + d22) - (d00 + 2.0 * d10 + d20);
  float depthEdge = length(vec2(gxD, gyD)) / max(d11, 1e-3);

  vec3 n00 = texture2D(tNormal, vUv + t * vec2(-1.0, -1.0)).xyz;
  vec3 n10 = texture2D(tNormal, vUv + t * vec2( 0.0, -1.0)).xyz;
  vec3 n20 = texture2D(tNormal, vUv + t * vec2( 1.0, -1.0)).xyz;
  vec3 n01 = texture2D(tNormal, vUv + t * vec2(-1.0,  0.0)).xyz;
  vec3 n21 = texture2D(tNormal, vUv + t * vec2( 1.0,  0.0)).xyz;
  vec3 n02 = texture2D(tNormal, vUv + t * vec2(-1.0,  1.0)).xyz;
  vec3 n12 = texture2D(tNormal, vUv + t * vec2( 0.0,  1.0)).xyz;
  vec3 n22 = texture2D(tNormal, vUv + t * vec2( 1.0,  1.0)).xyz;

  vec3 gxN = (n20 + 2.0 * n21 + n22) - (n00 + 2.0 * n01 + n02);
  vec3 gyN = (n02 + 2.0 * n12 + n22) - (n00 + 2.0 * n10 + n20);
  float normalEdge = length(gxN) + length(gyN);

  float edge = max(smoothstep(uThreshold, uThreshold * 2.0, depthEdge),
                   smoothstep(uThreshold, uThreshold * 2.0, normalEdge));
  if (edge < 0.004) discard;

  gl_FragColor = vec4(uColor, edge * uStrength);
}
`;

export interface EdgePassOptions {
  /** Sobel 阈值，越小描边越敏感 */
  threshold: number;
  /** 描边不透明度 */
  strength: number;
  color: ColorRepresentation;
}

export class EdgePass {
  private target: WebGLRenderTarget;
  private readonly normalMaterial: MeshNormalMaterial;
  private readonly quadScene = new Scene();
  private readonly quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quad: Mesh<PlaneGeometry, ShaderMaterial>;
  private width = 1;
  private height = 1;

  constructor(private readonly renderer: WebGLRenderer) {
    this.target = this.createTarget(1, 1);

    // overrideMaterial 会顶替每个网格自己的材质，因此它必须自带剖切平面，
    // 否则 G-buffer 里会出现"没被切开"的轮廓，描边与画面错位。
    this.normalMaterial = new MeshNormalMaterial({ side: DoubleSide });

    const material = new ShaderMaterial({
      uniforms: {
        tNormal: { value: this.target.texture },
        tDepth: { value: this.target.depthTexture },
        uTexel: { value: new Vector2(1, 1) },
        uNear: { value: 0.5 },
        uFar: { value: 5000 },
        uThreshold: { value: 0.35 },
        uStrength: { value: 0.9 },
        uColor: { value: new Color('#37e0c8') },
      },
      vertexShader: EDGE_VERTEX,
      fragmentShader: EDGE_FRAGMENT,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.quad = new Mesh(new PlaneGeometry(2, 2), material);
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);
  }

  private createTarget(width: number, height: number): WebGLRenderTarget {
    const depthTexture = new DepthTexture(width, height, UnsignedIntType);
    depthTexture.minFilter = NearestFilter;
    depthTexture.magFilter = NearestFilter;

    const target = new WebGLRenderTarget(width, height, {
      depthBuffer: true,
      depthTexture,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
    });
    target.texture.name = 'edge-gbuffer';
    return target;
  }

  setSize(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.target.setSize(w, h);
    this.quad.material.uniforms.uTexel.value.set(1 / w, 1 / h);
  }

  setOptions(options: EdgePassOptions): void {
    const uniforms = this.quad.material.uniforms;
    uniforms.uThreshold.value = Math.max(0.01, options.threshold);
    uniforms.uStrength.value = Math.min(1, Math.max(0, options.strength));
    (uniforms.uColor.value as Color).set(options.color);
  }

  /** G-buffer 的剖切平面，必须与主渲染一致 */
  setClippingPlanes(planes: Plane[]): void {
    const current = this.normalMaterial.clippingPlanes;
    const same =
      (current?.length ?? 0) === planes.length &&
      planes.every((plane, i) => current?.[i] === plane);
    if (same) return;
    this.normalMaterial.clippingPlanes = planes;
    this.normalMaterial.needsUpdate = true;
  }

  /**
   * 叠加描边。
   *
   * @param hide 主渲染里存在、但不应参与描边的对象（网格辅助线、截面轮廓、标注等）
   */
  render(
    scene: Scene,
    camera: PerspectiveCamera,
    hide: Object3D[] = [],
  ): void {
    const renderer = this.renderer;
    const uniforms = this.quad.material.uniforms;
    uniforms.uNear.value = camera.near;
    uniforms.uFar.value = camera.far;

    const visibility = hide.map((object) => object.visible);
    for (const object of hide) object.visible = false;

    const previousTarget = renderer.getRenderTarget();
    const previousOverride = scene.overrideMaterial;
    const previousAutoClear = renderer.autoClear;

    scene.overrideMaterial = this.normalMaterial;
    renderer.setRenderTarget(this.target);
    renderer.autoClear = true;
    renderer.render(scene, camera);

    scene.overrideMaterial = previousOverride;
    renderer.setRenderTarget(previousTarget);
    for (let i = 0; i < hide.length; i++) hide[i].visible = visibility[i];

    // 叠加层：不能清屏，否则主画面会被擦掉
    renderer.autoClear = false;
    renderer.render(this.quadScene, this.quadCamera);
    renderer.autoClear = previousAutoClear;
  }

  dispose(): void {
    this.target.depthTexture?.dispose();
    this.target.dispose();
    this.normalMaterial.dispose();
    this.quad.geometry.dispose();
    this.quad.material.dispose();
  }
}
