import {
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  LinearFilter,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
  Vector2,
} from 'three';
import type { MeshStandardMaterial, Texture } from 'three';
import {
  COLOR_RAMPS,
  buildRampTextureData,
  resolveScalarRange,
  type ColorRampDefinition,
  type ColorRampId,
} from '@/core/color/ramp';

/**
 * 医用着色器注入层（P0-2）。
 *
 * 为什么用 `onBeforeCompile` 注入而不是整块 `ShaderMaterial`：
 * 医疗可视化里光照不是装饰。伪彩如果丢了 PBR 漫反射/高光，读者就无法判断
 * 曲面上的凹凸走向，伪彩图会变成一张"平涂的彩色剪影"。注入方案保留了 three
 * 完整的标准材质光照管线（含 clippingPlanes、stencil、tone mapping），
 * 只在两个语义明确的位置插入代码：
 *
 *   1. `color_fragment` 之后 —— 用 ColorRamp LUT 替换固有色（伪彩高亮）
 *   2. `emissivemap_fragment` 之后 —— 叠加 Fresnel 轮廓发光（几何边缘提取）
 *
 * 屏幕空间边缘提取（Sobel）需要 G-buffer，放在 `engine/post/EdgePass.ts`，
 * 与这里的 Fresnel 是两条互补的路：Fresnel 只抓轮廓，屏幕空间能抓折痕。
 */

// ---- GLSL 片段：单独导出，文档与面试可以直接引用 ----

export const MEDICAL_VERTEX_PARS = /* glsl */ `
attribute float scalar;
varying float vScalar;
`;

export const MEDICAL_VERTEX_MAIN = /* glsl */ `
vScalar = scalar;
`;

export const MEDICAL_FRAGMENT_PARS = /* glsl */ `
uniform sampler2D uRamp;
uniform vec2 uScalarRange;
uniform float uPseudoMix;
uniform float uEdgeStrength;
uniform float uEdgePower;
uniform vec3 uEdgeColor;
varying float vScalar;
`;

/**
 * 伪彩：把顶点标量归一化后查 1D LUT，替换固有色。
 *
 * 用 mix 而不是直接赋值：uPseudoMix 允许在"原材质"与"伪彩"之间连续过渡，
 * 效果对照页靠它做淡入淡出，不必来回切材质。
 */
export const MEDICAL_PSEUDO_COLOR = /* glsl */ `
{
  float t = clamp((vScalar - uScalarRange.x) / max(uScalarRange.y - uScalarRange.x, 1e-6), 0.0, 1.0);
  vec3 rampColor = texture2D(uRamp, vec2(t, 0.5)).rgb;
  diffuseColor.rgb = mix(diffuseColor.rgb, rampColor, uPseudoMix);
}
`;

/**
 * 几何边缘提取：Fresnel 项。
 *
 * pow(1 - |N·V|, k) 在掠射角处趋近 1，因此轮廓会被提亮。
 * 取绝对值是为了双面材质：背面不该出现负值导致轮廓发黑。
 * k 越大轮廓越细（默认 2.5 左右是"看得见但不糊"的平衡点）。
 */
export const MEDICAL_FRESNEL_EDGE = /* glsl */ `
{
  vec3 viewDir = normalize(vViewPosition);
  float ndv = clamp(abs(dot(normalize(normal), viewDir)), 0.0, 1.0);
  float fresnel = pow(1.0 - ndv, uEdgePower);
  totalEmissiveRadiance += uEdgeColor * fresnel * uEdgeStrength;
}
`;

export interface MedicalUniforms {
  uRamp: { value: Texture };
  uScalarRange: { value: Vector2 };
  uPseudoMix: { value: number };
  uEdgeStrength: { value: number };
  uEdgePower: { value: number };
  uEdgeColor: { value: Color };
}

const rampTextures = new Map<ColorRampId, DataTexture>();

/**
 * 取（并缓存）色带纹理。
 *
 * 纹理标记为 SRGBColorSpace：LUT 数据本身是 sRGB 编码的（与 UI 图例的 CSS 颜色一致），
 * 交给 GPU 解码成线性空间参与光照，颜色才与图例对得上。
 */
export function getRampTexture(id: ColorRampId): DataTexture {
  const cached = rampTextures.get(id);
  if (cached) return cached;

  const data = buildRampTextureData(COLOR_RAMPS[id], 256);
  const texture = new DataTexture(data, 256, 1, RGBAFormat, UnsignedByteType);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  rampTextures.set(id, texture);
  return texture;
}

export function disposeRampTextures(): void {
  for (const texture of rampTextures.values()) texture.dispose();
  rampTextures.clear();
}

export function createMedicalUniforms(): MedicalUniforms {
  return {
    uRamp: { value: getRampTexture('viridis') },
    uScalarRange: { value: new Vector2(0, 1) },
    uPseudoMix: { value: 0 },
    uEdgeStrength: { value: 0 },
    uEdgePower: { value: 2.5 },
    uEdgeColor: { value: new Color('#37e0c8') },
  };
}

/**
 * 给标准材质注入医用着色器片段。
 *
 * customProgramCacheKey 必须固定：three 用它区分"同一材质类型但着色器被改过"的程序，
 * 不设的话注入过的材质会和普通标准材质共用同一个编译产物，注入代码直接消失。
 */
export function injectMedicalShader(material: MeshStandardMaterial, uniforms: MedicalUniforms): void {
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${MEDICAL_VERTEX_PARS}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${MEDICAL_VERTEX_MAIN}`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${MEDICAL_FRAGMENT_PARS}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${MEDICAL_PSEUDO_COLOR}`)
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>\n${MEDICAL_FRESNEL_EDGE}`,
      );
  };
  material.customProgramCacheKey = () => 'med3d-medical-v1';
}

/** 更新伪彩参数；返回实际采用的上下限（发散色带会被对称化） */
export function applyPseudoColor(
  uniforms: MedicalUniforms,
  ramp: ColorRampDefinition,
  min: number,
  max: number,
  mix: number,
): { min: number; max: number } {
  const range = resolveScalarRange(ramp, min, max);
  uniforms.uRamp.value = getRampTexture(ramp.id);
  uniforms.uScalarRange.value.set(range.min, range.max);
  uniforms.uPseudoMix.value = Math.min(1, Math.max(0, mix));
  return range;
}

/** 更新 Fresnel 轮廓参数 */
export function applyFresnelEdge(
  uniforms: MedicalUniforms,
  strength: number,
  power: number,
  color: string,
): void {
  uniforms.uEdgeStrength.value = Math.max(0, strength);
  uniforms.uEdgePower.value = Math.max(0.1, power);
  uniforms.uEdgeColor.value.set(color);
}
