import {
  BackSide,
  BoxGeometry,
  ClampToEdgeWrapping,
  Data3DTexture,
  DataTexture,
  GLSL3,
  LinearFilter,
  Mesh,
  PerspectiveCamera,
  RGBAFormat,
  RedFormat,
  Scene,
  ShaderMaterial,
  UnsignedByteType,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { VolumeData } from '@/core/imaging/types';
import {
  buildTransferLut,
  findTransferPreset,
  normalizeVolumeToUint8,
  type TransferPresetId,
} from '@/core/imaging/transferFunction';

const VOLUME_VERTEX = /* glsl */ `
out vec3 vLocalPos;
out vec3 vCamLocal;

void main() {
  vLocalPos = position;
  vCamLocal = (inverse(modelMatrix) * vec4(cameraPosition, 1.0)).xyz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/**
 * 3D 光线步进体渲染片元着色器（GLSL 300 es）：
 * - 支持 DVR（Direct Volume Rendering + 中心差分梯度 Phong 光照 + Early Ray Termination）；
 * - 支持 MIP（最大密度投影）；
 * - 带随机步长抖动消除木纹条带，支持轴向 Z 裁剪。
 */
const VOLUME_FRAGMENT = /* glsl */ `
precision highp float;
precision highp sampler3D;

uniform sampler3D uVolume;
uniform sampler2D uTransfer;
uniform vec3 uHalfSize;
uniform vec3 uVoxelStep;
uniform float uThresholdShift;
uniform float uOpacityScale;
uniform float uClipZ;
uniform int uMode; // 0 = DVR, 1 = MIP

in vec3 vLocalPos;
in vec3 vCamLocal;
out vec4 fragColor;

vec2 intersectBox(vec3 ro, vec3 rd, vec3 boxMin, vec3 boxMax) {
  vec3 invDir = 1.0 / rd;
  vec3 t0s = (boxMin - ro) * invDir;
  vec3 t1s = (boxMax - ro) * invDir;
  vec3 tsmaller = min(t0s, t1s);
  vec3 tbigger = max(t0s, t1s);
  float tNear = max(max(tsmaller.x, tsmaller.y), tsmaller.z);
  float tFar = min(min(tbigger.x, tbigger.y), tbigger.z);
  return vec2(tNear, tFar);
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 sampleGradient(vec3 uvw) {
  float dx = texture(uVolume, uvw + vec3(uVoxelStep.x, 0.0, 0.0)).r
           - texture(uVolume, uvw - vec3(uVoxelStep.x, 0.0, 0.0)).r;
  float dy = texture(uVolume, uvw + vec3(0.0, uVoxelStep.y, 0.0)).r
           - texture(uVolume, uvw - vec3(0.0, uVoxelStep.y, 0.0)).r;
  float dz = texture(uVolume, uvw + vec3(0.0, 0.0, uVoxelStep.z)).r
           - texture(uVolume, uvw - vec3(0.0, 0.0, uVoxelStep.z)).r;
  return vec3(dx, dy, dz);
}

void main() {
  vec3 ro = vCamLocal;
  vec3 rd = normalize(vLocalPos - vCamLocal);

  vec3 boxMin = -uHalfSize;
  vec3 boxMax = uHalfSize;
  boxMax.z = mix(-uHalfSize.z, uHalfSize.z, clamp(uClipZ, 0.02, 1.0));

  vec2 hit = intersectBox(ro, rd, boxMin, boxMax);
  if (hit.x > hit.y || hit.y < 0.0) discard;

  float tStart = max(hit.x, 0.0);
  float tEnd = hit.y;
  float dt = 0.0085;
  float jitter = hash12(gl_FragCoord.xy) * dt;
  float t = tStart + jitter;

  vec3 size = uHalfSize * 2.0;

  if (uMode == 1) {
    float maxVal = 0.0;
    for (int i = 0; i < 240; i++) {
      if (t > tEnd) break;
      vec3 p = ro + rd * t;
      vec3 uvw = (p + uHalfSize) / size;
      float s = clamp(texture(uVolume, uvw).r - uThresholdShift, 0.0, 1.0);
      if (s > maxVal) maxVal = s;
      t += dt;
    }
    if (maxVal < 0.02) discard;
    vec4 tf = texture(uTransfer, vec2(maxVal, 0.5));
    fragColor = vec4(tf.rgb, clamp(tf.a * uOpacityScale, 0.0, 1.0));
    return;
  }

  vec4 acc = vec4(0.0);
  vec3 lightDir = normalize(vec3(0.5, 0.7, 0.9));

  for (int i = 0; i < 240; i++) {
    if (t > tEnd || acc.a > 0.96) break;
    vec3 p = ro + rd * t;
    vec3 uvw = (p + uHalfSize) / size;
    float raw = texture(uVolume, uvw).r;
    float val = clamp(raw - uThresholdShift, 0.0, 1.0);

    vec4 tf = texture(uTransfer, vec2(val, 0.5));
    float alpha = 1.0 - pow(1.0 - clamp(tf.a * uOpacityScale, 0.0, 0.99), dt * 65.0);

    if (alpha > 0.004) {
      vec3 grad = sampleGradient(uvw);
      float gLen = length(grad);
      vec3 color = tf.rgb;
      if (gLen > 0.004) {
        vec3 N = grad / gLen;
        vec3 V = -rd;
        float diff = abs(dot(N, lightDir));
        vec3 H = normalize(lightDir + V);
        float spec = pow(max(abs(dot(N, H)), 0.0), 24.0) * 0.35;
        color = color * (0.32 + 0.68 * diff) + vec3(spec);
      }
      acc.rgb += (1.0 - acc.a) * color * alpha;
      acc.a += (1.0 - acc.a) * alpha;
    }
    t += dt;
  }

  if (acc.a < 0.01) discard;
  fragColor = vec4(acc.rgb, acc.a);
}
`;

export interface VolumeRenderOptions {
  preset: TransferPresetId;
  thresholdShift: number;
  opacityScale: number;
  clipZ: number;
}

/**
 * 轻量级 3D 体渲染器（按需渲染，与 MPR 工作区第四象限集成）。
 */
export class VolumeRenderer {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera: PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly resizeObserver: ResizeObserver;

  private mesh: Mesh | null = null;
  private volumeTex: Data3DTexture | null = null;
  private transferTex: DataTexture | null = null;
  private material: ShaderMaterial | null = null;

  private rafId = 0;
  private dirty = true;
  private disposed = false;

  constructor(private readonly container: HTMLElement) {
    this.renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setClearColor(0x060b11, 1);
    this.container.appendChild(this.renderer.domElement);

    this.camera = new PerspectiveCamera(38, 1, 0.05, 20);
    this.camera.position.set(1.35, 0.85, 1.55);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 0.4;
    this.controls.maxDistance = 6;
    this.controls.addEventListener('change', () => this.requestRender());

    this.resize();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);

    this.loop();
  }

  setVolume(vol: VolumeData | null, options: VolumeRenderOptions): void {
    this.clearVolume();
    if (!vol) {
      this.requestRender();
      return;
    }

    const [nx, ny, nz] = vol.dims;
    const u8 = normalizeVolumeToUint8(vol);
    const volTex = new Data3DTexture(u8, nx, ny, nz);
    volTex.format = RedFormat;
    volTex.type = UnsignedByteType;
    volTex.minFilter = LinearFilter;
    volTex.magFilter = LinearFilter;
    volTex.wrapS = ClampToEdgeWrapping;
    volTex.wrapT = ClampToEdgeWrapping;
    volTex.wrapR = ClampToEdgeWrapping;
    volTex.unpackAlignment = 1;
    volTex.needsUpdate = true;
    this.volumeTex = volTex;

    const lut = buildTransferLut(options.preset, 256);
    const tfTex = new DataTexture(lut, 256, 1, RGBAFormat, UnsignedByteType);
    tfTex.minFilter = LinearFilter;
    tfTex.magFilter = LinearFilter;
    tfTex.wrapS = ClampToEdgeWrapping;
    tfTex.wrapT = ClampToEdgeWrapping;
    tfTex.needsUpdate = true;
    this.transferTex = tfTex;

    const sx = nx * vol.spacing[0];
    const sy = ny * vol.spacing[1];
    const sz = nz * vol.spacing[2];
    const maxDim = Math.max(sx, sy, sz, 1e-3);
    const boxW = sx / maxDim;
    const boxH = sy / maxDim;
    const boxD = sz / maxDim;

    const presetObj = findTransferPreset(options.preset);
    const mat = new ShaderMaterial({
      glslVersion: GLSL3,
      vertexShader: VOLUME_VERTEX,
      fragmentShader: VOLUME_FRAGMENT,
      side: BackSide,
      transparent: true,
      depthWrite: false,
      uniforms: {
        uVolume: { value: volTex },
        uTransfer: { value: tfTex },
        uHalfSize: { value: new Vector3(boxW / 2, boxH / 2, boxD / 2) },
        uVoxelStep: { value: new Vector3(1 / nx, 1 / ny, 1 / nz) },
        uThresholdShift: { value: options.thresholdShift },
        uOpacityScale: { value: options.opacityScale },
        uClipZ: { value: options.clipZ },
        uMode: { value: presetObj.mode === 'mip' ? 1 : 0 },
      },
    });
    this.material = mat;

    const geom = new BoxGeometry(boxW, boxH, boxD);
    const mesh = new Mesh(geom, mat);
    this.mesh = mesh;
    this.scene.add(mesh);

    this.camera.position.set(1.25, 0.75, 1.45);
    this.controls.target.set(0, 0, 0);
    this.controls.update();
    this.requestRender();
  }

  updateOptions(options: VolumeRenderOptions): void {
    if (!this.material || !this.transferTex) return;
    const presetObj = findTransferPreset(options.preset);
    const lut = buildTransferLut(options.preset, 256);
    (this.transferTex.image.data as Uint8Array).set(lut);
    this.transferTex.needsUpdate = true;

    this.material.uniforms.uThresholdShift.value = options.thresholdShift;
    this.material.uniforms.uOpacityScale.value = options.opacityScale;
    this.material.uniforms.uClipZ.value = options.clipZ;
    this.material.uniforms.uMode.value = presetObj.mode === 'mip' ? 1 : 0;
    this.requestRender();
  }

  requestRender(): void {
    this.dirty = true;
  }

  private resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.requestRender();
  }

  private loop = (): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.loop);
    const moved = this.controls.update();
    if (moved || this.dirty) {
      this.dirty = false;
      this.renderer.render(this.scene, this.camera);
    }
  };

  private clearVolume(): void {
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    if (this.material) {
      this.material.dispose();
      this.material = null;
    }
    if (this.volumeTex) {
      this.volumeTex.dispose();
      this.volumeTex = null;
    }
    if (this.transferTex) {
      this.transferTex.dispose();
      this.transferTex = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.clearVolume();
    this.controls.dispose();
    this.renderer.domElement.remove();
    this.renderer.dispose();
  }
}
