import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Group,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
} from 'three';
import { extractSection } from '@/core/geometry/section';
import type { SectionResult, Vec3 } from '@/core/types';
import type { ModelManager } from '../ModelManager';
import type { ClippingController } from './ClippingController';
import type { SectionSummary } from '../types';

const OUTLINE_COLOR = 0x37e0c8;
// 剖面用暖色实心填充，与冷色骨面形成明确区分，避免"看不出被切开"
const CAP_COLOR = 0xd9a86a;

interface ModelSectionObjects {
  outline: LineSegments;
  cap: Mesh;
}

/**
 * 截面可视化（CLIP-002 / CLIP-003 的可视化部分）。
 *
 * 计算在模型局部空间完成（平面先被逆变换到局部空间），
 * 渲染时把对象的矩阵设为模型世界矩阵，模型变换后自动跟随。
 *
 * 封口采用"用提取到的闭合轮廓三角化"的方式，而不是 stencil 双 pass：
 * 1. 轮廓本来就是业务需要的数据（周长、面积、导出），复用它零额外成本；
 * 2. 三角化结果可直接导出为几何，stencil 方案只解决"看起来实心"；
 * 3. 对非凸截面，扇形三角化仍可能出错，此时关闭封口只留轮廓线。
 * stencil 方案作为备选记录在技术方案 5.2，二者取舍见 README。
 */
export class SectionOutline {
  readonly group = new Group();
  private objects = new Map<string, ModelSectionObjects>();
  private capMaterial: MeshBasicMaterial;
  private outlineMaterial: LineBasicMaterial;
  /** 几何封口的开关；stencil 方案启用时关掉它，两种封口不叠加 */
  private capVisible = true;

  constructor(
    private readonly models: ModelManager,
    private readonly clipping: ClippingController,
  ) {
    this.group.name = 'section-visuals';
    this.capMaterial = new MeshBasicMaterial({
      color: CAP_COLOR,
      side: DoubleSide, // 剖面从两侧都可读
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.outlineMaterial = new LineBasicMaterial({
      color: OUTLINE_COLOR,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
    });
  }

  /**
   * 重算所有可见模型的截面。
   *
   * 主线程同步计算：示例模型（<10 万面）足够快，百万面模型需迁移到 Worker（M4）。
   */
  update(): SectionSummary | null {
    if (!this.clipping.current.enabled) {
      this.clearObjects();
      return null;
    }

    // 模型被删除后，其截面对象必须同步销毁，否则几何体在显存里持续累积
    this.pruneMissingModels();

    const start = performance.now();
    let segments = 0;
    let loops = 0;
    let perimeter = 0;
    let netArea = 0;
    let hasOpenEnds = false;

    const selectedId = this.models.getSelectedId();

    for (const summary of this.models.list()) {
      const record = this.models.get(summary.id);
      if (!record || !record.visible) continue;

      const localPlane = this.clipping.toLocalPlane(record.mesh.matrixWorld);
      const result = extractSection(record.data, {
        normal: [localPlane.normal.x, localPlane.normal.y, localPlane.normal.z],
        constant: localPlane.constant,
      });

      // 所有可见模型都画轮廓，但统计只针对选中模型：
      // 把骨骼与植入物的周长/面积相加在业务上没有意义。
      const countStats = selectedId === null || selectedId === summary.id;
      if (countStats) {
        segments += result.segments.length;
        loops += result.loops.length;
        perimeter += result.totalPerimeter;
        netArea += result.netArea;
        hasOpenEnds = hasOpenEnds || result.hasOpenEnds;
      }

      this.updateModelVisuals(summary.id, result, record.mesh.matrixWorld);
    }

    return {
      segments,
      loops,
      perimeter,
      netArea,
      hasOpenEnds,
      computeMs: Number((performance.now() - start).toFixed(1)),
    };
  }

  private updateModelVisuals(modelId: string, result: SectionResult, worldMatrix: Matrix4): void {
    let objects = this.objects.get(modelId);
    if (!objects) {
      const outline = new LineSegments(new BufferGeometry(), this.outlineMaterial);
      outline.frustumCulled = false;
      outline.matrixAutoUpdate = false;
      outline.renderOrder = 8;

      const cap = new Mesh(new BufferGeometry(), this.capMaterial);
      cap.frustumCulled = false;
      cap.matrixAutoUpdate = false;
      cap.renderOrder = 7;

      objects = { outline, cap };
      this.objects.set(modelId, objects);
      this.group.add(outline, cap);
    }

    // 轮廓线
    const linePositions = new Float32Array(result.segments.length * 6);
    result.segments.forEach((seg, i) => {
      linePositions.set([seg.a[0], seg.a[1], seg.a[2]], i * 6);
      linePositions.set([seg.b[0], seg.b[1], seg.b[2]], i * 6 + 3);
    });
    objects.outline.geometry = replaceAttribute(objects.outline.geometry, linePositions);
    objects.outline.visible = result.segments.length > 0;

    // 封口面：闭合轮廓做扇形三角化
    const capPositions = buildCapPositions(result);
    objects.cap.geometry = replaceAttribute(objects.cap.geometry, capPositions);
    objects.cap.visible = this.capVisible && capPositions.length > 0;

    objects.outline.matrix.copy(worldMatrix);
    objects.cap.matrix.copy(worldMatrix);
  }

  private pruneMissingModels(): void {
    for (const [modelId, objects] of this.objects) {
      if (this.models.get(modelId)) continue;
      this.group.remove(objects.outline, objects.cap);
      objects.outline.geometry.dispose();
      objects.cap.geometry.dispose();
      this.objects.delete(modelId);
    }
  }

  private clearObjects(): void {
    for (const { outline, cap } of this.objects.values()) {
      this.group.remove(outline, cap);
      outline.geometry.dispose();
      cap.geometry.dispose();
    }
    this.objects.clear();
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  /** 几何封口开关：与 stencil 封口互斥，切换方案时由 bridge 调用 */
  setCapVisible(visible: boolean): void {
    this.capVisible = visible;
    for (const objects of this.objects.values()) {
      objects.cap.visible = visible && objects.cap.geometry.getAttribute('position').count > 0;
    }
  }

  dispose(): void {
    this.clearObjects();
    // 材质是共享实例，随组一起释放
    this.capMaterial.dispose();
    this.outlineMaterial.dispose();
  }
}

/**
 * 把新一批顶点写进轮廓几何；顶点数不变时原地覆写，否则整块换掉。
 *
 * 为什么不能"顶点数变了就 setAttribute 一个新属性"：
 * three 只在 `geometry.dispose()` 时清理**当时还挂在 geometry 上的**属性缓冲，
 * 被 setAttribute 顶替掉的旧属性既不在 attributes 里、也没人 deleteBuffer，
 * 它的 GL buffer 会一直留到浏览器 GC 那个 WebGLBuffer 包装对象为止——
 * 在显存紧张的工作站上，这等于把释放时机交给 GC，不可控。
 * 整块 dispose + 重建只多一次对象分配，但释放是确定的。
 *
 * @returns 应当继续使用的几何（可能是新对象）
 */
function replaceAttribute(geometry: BufferGeometry, positions: Float32Array): BufferGeometry {
  const existing = geometry.getAttribute('position');
  if (existing && existing.count === positions.length / 3) {
    (existing as BufferAttribute).copyArray(positions);
    existing.needsUpdate = true;
    return geometry;
  }

  geometry.dispose();
  const next = new BufferGeometry();
  next.setAttribute('position', new BufferAttribute(positions, 3));
  next.computeBoundingSphere();
  return next;
}

/**
 * 把每条闭合轮廓三角化为封口面。
 *
 * 采用"质心扇形"：连接质心与相邻两点，对凸/星形截面（骨皮质剖面通常是）
 * 正确且 O(n)；对高度非凸的截面会自交，此时视觉上表现为错误填充，
 * 因此 UI 允许关闭封口只保留轮廓。
 */
function buildCapPositions(result: SectionResult): Float32Array {
  const vertices: number[] = [];
  for (const loop of result.loops) {
    if (!loop.closed || loop.points.length < 3) continue;
    const centroid = centroidOf(loop.points);
    for (let i = 0; i < loop.points.length; i++) {
      const a = loop.points[i];
      const b = loop.points[(i + 1) % loop.points.length];
      vertices.push(centroid[0], centroid[1], centroid[2], a[0], a[1], a[2], b[0], b[1], b[2]);
    }
  }
  return new Float32Array(vertices);
}

function centroidOf(points: Vec3[]): Vec3 {
  let x = 0;
  let y = 0;
  let z = 0;
  for (const p of points) {
    x += p[0];
    y += p[1];
    z += p[2];
  }
  const n = points.length || 1;
  return [x / n, y / n, z / n];
}
