import {
  AddEquation,
  Color,
  CustomBlending,
  DoubleSide,
  HalfFloatType,
  Mesh,
  NearestFilter,
  OneFactor,
  OneMinusSrcAlphaFactor,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  WebGLRenderTarget,
  ZeroFactor,
} from 'three';
import type { Object3D, PerspectiveCamera, Plane, WebGLRenderer } from 'three';

const OIT_VERTEX = /* glsl */ `
varying vec3 vNormalView;
varying vec3 vViewPos;
#include <clipping_planes_pars_vertex>
void main() {
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  vViewPos = -mvPosition.xyz;
  vNormalView = normalize(normalMatrix * normal);
  gl_Position = projectionMatrix * mvPosition;
  #include <clipping_planes_vertex>
}
`;

/**
 * Weighted Blended OIT 累积 pass（McGuire & Bavoil, 2013）：
 * 输出 vec4(premultipliedColor * w, alpha * w) 到 RGBA16F 缓冲做加法混合。
 */
const OIT_ACCUM_FRAGMENT = /* glsl */ `
uniform vec3 uColor;
uniform float uOpacity;
varying vec3 vNormalView;
varying vec3 vViewPos;
#include <clipping_planes_pars_fragment>

void main() {
  #include <clipping_planes_fragment>
  vec3 N = normalize(vNormalView);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(vViewPos);
  float ndotl = abs(dot(N, V));
  vec3 lit = uColor * (0.35 + 0.65 * ndotl);

  float z = abs(vViewPos.z);
  float a = clamp(uOpacity, 0.01, 0.99);
  float w = a * clamp(10.0 / (1e-5 + pow(z / 5.0, 2.0) + pow(z / 200.0, 6.0)), 1e-2, 3e3);
  gl_FragColor = vec4(lit * a * w, a * w);
}
`;

/**
 * 透射率（Revealage）pass：
 * 通过 Zero / OneMinusSrcAlpha 混合累乘 Π(1 - alpha_i)。
 */
const OIT_REVEAL_FRAGMENT = /* glsl */ `
uniform float uOpacity;
#include <clipping_planes_pars_fragment>
void main() {
  #include <clipping_planes_fragment>
  float a = clamp(uOpacity, 0.01, 0.99);
  gl_FragColor = vec4(a, 0.0, 0.0, a);
}
`;

const OIT_COMPOSITE_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const OIT_COMPOSITE_FRAGMENT = /* glsl */ `
uniform sampler2D tAccum;
uniform sampler2D tReveal;
varying vec2 vUv;

void main() {
  float reveal = texture2D(tReveal, vUv).r;
  if (reveal >= 0.999) discard;
  vec4 accum = texture2D(tAccum, vUv);
  vec3 avgColor = accum.rgb / max(accum.a, 1e-4);
  gl_FragColor = vec4(avgColor, 1.0 - reveal);
}
`;

/**
 * 加权混合顺序无关透明（Weighted Blended OIT）：
 * 解决多个半透明器官/植入物互相穿插时的对象级排序错误，
 * 无需每帧按相机距离对网格或三角面排序。
 */
export class OitPass {
  private accumTarget: WebGLRenderTarget;
  private revealTarget: WebGLRenderTarget;
  private accumMaterial: ShaderMaterial;
  private revealMaterial: ShaderMaterial;
  private compositeMaterial: ShaderMaterial;
  private quad: Mesh;
  private quadScene: Scene;
  private quadCamera: OrthographicCamera;
  private readonly clearColor = new Color();

  constructor(private readonly renderer: WebGLRenderer) {
    this.accumTarget = new WebGLRenderTarget(1, 1, {
      type: HalfFloatType,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      depthBuffer: true,
    });
    this.revealTarget = new WebGLRenderTarget(1, 1, {
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      depthBuffer: false,
    });

    this.accumMaterial = new ShaderMaterial({
      vertexShader: OIT_VERTEX,
      fragmentShader: OIT_ACCUM_FRAGMENT,
      uniforms: {
        uColor: { value: new Color('#ffffff') },
        uOpacity: { value: 0.5 },
      },
      side: DoubleSide,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: CustomBlending,
      blendEquation: AddEquation,
      blendSrc: OneFactor,
      blendDst: OneFactor,
      clipping: true,
    });

    this.revealMaterial = new ShaderMaterial({
      vertexShader: OIT_VERTEX,
      fragmentShader: OIT_REVEAL_FRAGMENT,
      uniforms: {
        uOpacity: { value: 0.5 },
      },
      side: DoubleSide,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: CustomBlending,
      blendEquation: AddEquation,
      blendSrc: ZeroFactor,
      blendDst: OneMinusSrcAlphaFactor,
      clipping: true,
    });

    this.compositeMaterial = new ShaderMaterial({
      vertexShader: OIT_COMPOSITE_VERTEX,
      fragmentShader: OIT_COMPOSITE_FRAGMENT,
      uniforms: {
        tAccum: { value: this.accumTarget.texture },
        tReveal: { value: this.revealTarget.texture },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });

    this.quad = new Mesh(new PlaneGeometry(2, 2), this.compositeMaterial);
    this.quad.frustumCulled = false;
    this.quadScene = new Scene();
    this.quadScene.add(this.quad);
    this.quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  }

  setSize(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    this.accumTarget.setSize(w, h);
    this.revealTarget.setSize(w, h);
  }

  setClippingPlanes(planes: Plane[]): void {
    this.accumMaterial.clippingPlanes = planes;
    this.revealMaterial.clippingPlanes = planes;
  }

  render(scene: Scene, camera: PerspectiveCamera, transparentMeshes: Mesh[]): void {
    // 若当前没有透明网格，直接走常规渲染
    if (transparentMeshes.length === 0) {
      this.renderer.render(scene, camera);
      return;
    }

    // 1. 先正常渲染不透明对象（暂时隐藏透明网格）
    const prevVisible = transparentMeshes.map((m) => m.visible);
    for (const m of transparentMeshes) m.visible = false;
    this.renderer.render(scene, camera);
    for (let i = 0; i < transparentMeshes.length; i++) transparentMeshes[i].visible = prevVisible[i];

    // 2. 在独立 Scene 中按每个透明网格的颜色/不透明度绘制到 accum 与 reveal RT
    const prevTarget = this.renderer.getRenderTarget();
    const prevAutoClear = this.renderer.autoClear;
    const prevClearAlpha = this.renderer.getClearAlpha();
    this.renderer.getClearColor(this.clearColor);

    this.renderer.autoClear = false;

    this.renderer.setRenderTarget(this.accumTarget);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear(true, false, false);
    this.renderTransparentList(transparentMeshes, prevVisible, camera, this.accumMaterial);

    this.renderer.setRenderTarget(this.revealTarget);
    this.renderer.setClearColor(0xffffff, 1);
    this.renderer.clear(true, false, false);
    this.renderTransparentList(transparentMeshes, prevVisible, camera, this.revealMaterial);

    // 3. 合成回主屏幕缓冲
    this.renderer.setRenderTarget(prevTarget);
    this.renderer.render(this.quadScene, this.quadCamera);

    this.renderer.setClearColor(this.clearColor, prevClearAlpha);
    this.renderer.autoClear = prevAutoClear;
  }

  private renderTransparentList(
    meshes: Mesh[],
    visibleFlags: boolean[],
    camera: PerspectiveCamera,
    mat: ShaderMaterial,
  ): void {
    const tempScene = new Scene();
    tempScene.matrixWorldAutoUpdate = false;
    const savedMaterials: Array<{ mesh: Mesh; parent: Object3D | null; origMat: unknown }> = [];

    for (let i = 0; i < meshes.length; i++) {
      if (!visibleFlags[i]) continue;
      const mesh = meshes[i];
      const origMat = mesh.material as { color?: Color; opacity?: number };
      if (mat.uniforms.uColor && origMat.color) {
        (mat.uniforms.uColor.value as Color).copy(origMat.color);
      }
      if (mat.uniforms.uOpacity) {
        mat.uniforms.uOpacity.value = origMat.opacity ?? 0.5;
      }
      savedMaterials.push({ mesh, parent: mesh.parent, origMat: mesh.material });
      mesh.material = mat;
      tempScene.add(mesh);
    }

    this.renderer.render(tempScene, camera);

    for (const item of savedMaterials) {
      item.mesh.material = item.origMat as Mesh['material'];
      if (item.parent) item.parent.add(item.mesh);
    }
  }

  dispose(): void {
    this.accumTarget.dispose();
    this.revealTarget.dispose();
    this.accumMaterial.dispose();
    this.revealMaterial.dispose();
    this.compositeMaterial.dispose();
    this.quad.geometry.dispose();
  }
}
