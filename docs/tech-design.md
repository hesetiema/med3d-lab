# Med3D Workbench 开发技术方案

## 1. 文档信息

| 项目 | 内容 |
| --- | --- |
| 文档名称 | Med3D Workbench 开发技术方案（Technical Design） |
| 版本 | v1.1 |
| 状态 | 开发基线，与 `docs/prd.md` v1.0 对齐；M1 / M2 / M6 已实现（见 10 章排期） |
| 上游输入 | `docs/prd.md`、`docs/job-prep-plan.md`、目标岗位 JD |
| 覆盖范围 | M1～M6（P0 核心版本 + DICOM/MPR/Marching Cubes）；M7（WASM/WebGPU）只做扩展点设计 |
| 读者 | 项目开发者、代码评审者、面试追问者 |

本方案回答三个问题：**代码怎么分层**、**每个硬性算法怎么落地**、**怎么证明它真的有效**。所有设计都围绕 PRD 的验收编号（DATA/VIEW/CLIP/MEAS/GEO/MESH/SHDR/DCM/PERF）追溯，避免出现"功能做了但无法验收"的情况。

---

## 2. 技术选型

### 2.1 选型结论

| 领域 | 选型 | 版本 | 选择理由 | 被否决的方案 |
| --- | --- | --- | --- | --- |
| 构建 | Vite | ^8.4 | 原生 ESM、Worker 与 `?worker` 语法开箱可用、冷启动快 | Webpack（配置成本高，对 Worker/GLSL 支持弱） |
| 框架 | Vue 3 + `<script setup>` | ^3.5 | 复用既有工程经验；响应式系统与引擎命令式循环解耦清晰 | React（无收益，且需重写已有经验） |
| 语言 | TypeScript | ~5.9 | 几何算法需要强类型约束（Vector3 语义、单位、坐标系） | JS（百万级顶点运算中类型错误代价过高） |
| 状态 | Pinia | ^4.1 | 面板状态、工具状态、任务状态三类域天然分离 | 组件内 provide/inject（跨面板通信会退化为事件风暴） |
| 渲染 | Three.js | ^0.187 | BufferGeometry 底层可读写、clipping/stencil/ShaderMaterial 能力完整 | Babylon.js（封装过厚，不利于展示底层机制）、裸 WebGL2（工期不可控） |
| 空间加速 | three-mesh-bvh | ^0.10 | `acceleratedRaycast`、`shapecast`、`bvhcast` 直接支撑拾取与干涉检测 | 自研 BVH 作为生产路径（重复维护，且性能无优势） |
| 布尔运算 | three-bvh-csg | ^0.0.19 | 基于 BVH 的 CSG，支持 `Evaluator` 复用，纯 TS 无需 WASM | 自研 BSP（鲁棒性坑深）、manifold-3d WASM（增加加载与调试成本，留作备选） |
| 测试 | Vitest | ^5.1 | 与 Vite 同源，几何纯函数测试零配置 | Jest（需额外 ESM/TS 转译配置） |
| GLSL | 内联模板字符串 + `onBeforeCompile` 注入标准材质 | - | 避免引入 glslify 等构建插件，着色器源码可在 DevTools 直接断点 | 整块自定义 `ShaderMaterial`（会丢掉 PBR 光照，伪彩图退化成平涂剪影）；实际实现见 5.9 |

### 2.2 版本锁定策略

- `three` 与 `@types/three` 必须同版本（`0.187.x`），否则类型与运行时不一致。
- `three-bvh-csg@0.0.19` 的 peer 要求是 `three >= 0.179` 且 `three-mesh-bvh >= 0.9.11`，当前组合满足。
- 三个核心库升级前必须先跑 `npm run test` 与冒烟用例（加载→剖切→测量→布尔），失败即回退。

### 2.3 明确不做的事

- 不引入 UI 组件库。面板、滑杆、树控件手写，单文件 CSS + CSS 变量控制主题，避免"看起来像套模板"。
- 不引入 `@react-three/fiber` 类声明式封装。Three.js 用命令式类封装，直接体现对渲染循环与生命周期的掌控。
- 不做微前端拆分。PRD 中微前端只作为简历差异化描述，首版用分层目录 + 依赖方向约束表达同样的解耦思想（见 3.1）。

---

## 3. 总体架构

### 3.1 分层与依赖方向

依赖只能自上而下，禁止反向引用。这条规则由 ESLint（`import/no-restricted-paths`）在 M5 阶段加入，当前先靠目录约定 + Code Review 保证。

```
┌──────────────────────────────────────────────────────────┐
│  UI 层  ui/**  ·  stores/**                              │
│  只做：渲染面板、收集用户意图、订阅引擎事件               │
│  禁止：直接 new THREE.*、直接读 BufferAttribute           │
└───────────────┬──────────────────────────────────────────┘
                │ 命令（Viewer 方法调用） / 事件（bridge 回调）
┌───────────────▼──────────────────────────────────────────┐
│  引擎层  engine/**                                       │
│  Viewer / CameraRig / ModelManager / RenderLoop           │
│  Picker / ClippingController / SectionBuilder / Stats     │
│  职责：场景图、材质、渲染循环、拾取、资源生命周期         │
└───────────────┬──────────────────────────────────────────┘
                │ 只传纯数据（Float32Array / Uint32Array / 普通对象）
┌───────────────▼──────────────────────────────────────────┐
│  算法层  core/**（纯 TS，无 three 依赖，可 Node 内单测）  │
│  math/  geometry/  mesh/                                 │
└───────────────┬──────────────────────────────────────────┘
                │
┌───────────────▼──────────────────────────────────────────┐
│  基础设施  io/**（解析、导出、示例数据）  workers/**      │
└──────────────────────────────────────────────────────────┘
```

**关键约束**：`core/**` 不得 `import three`。所有几何计算在 `Float32Array` + 自定义轻量向量函数上完成，这样：

1. 单测可在 Node 环境跑，不需要 WebGL。
2. Worker 里可以安全复用（Worker 中 `three` 可用，但避免把 `BufferGeometry` 作为跨线程数据）。
3. 面试时能明确说"算法层与渲染层解耦，输入输出是 TypedArray 与方法约定，不是 Three.js 对象"。

### 3.2 目录结构

只列**当前真实存在**的文件；未落地的能力单独放在"计划中"，避免拿设计稿当交付物。

```
doctor-3d/
├─ docs/{prd.md, tech-design.md, job-prep-plan.md}
├─ public/data/              医学影像样本 + SOURCES.md（来源、校验方式、许可）
├─ src/
│  ├─ main.ts / App.vue / env.d.ts
│  ├─ styles/{tokens.css, global.css}
│  ├─ ui/
│  │  ├─ layout/{TopBar,LeftPanel,RightPanel,StatusBar}.vue
│  │  ├─ panes/{ImportPanel,ModelTree,Viewport,InspectorPanel,ClippingPanel,MeasurePanel,PerfPanel,ImagingPanel}.vue
│  │  ├─ imaging/{ImagingWorkspace,MprCanvas}.vue   2×2 MPR 工作区
│  │  └─ widgets/{PanelSection,SliderRow}.vue
│  ├─ stores/{useSceneStore,useToolStore,useClippingStore,useImagingStore}.ts
│  ├─ app/
│  │  ├─ engineBridge.ts     引擎与 Pinia 的唯一接缝（含模式切换、减面编排）
│  │  ├─ imagingService.ts   体数据持有者：载入、切片、十字联动、阈值重建
│  │  └─ meshTasks.ts        Worker 任务封装（Promise + 进度 + 同步降级）
│  ├─ engine/
│  │  ├─ Viewer.ts / CameraRig.ts / ModelManager.ts / StatsCollector.ts / types.ts
│  │  ├─ picking/Picker.ts
│  │  ├─ clipping/{ClippingController, SectionOutline}.ts
│  │  └─ annotations/Annotations.ts
│  ├─ core/                  纯 TS，零 three 依赖
│  │  ├─ math/{vec3.ts, plane.ts}
│  │  ├─ geometry/{section.ts, measure.ts, meshStats.ts, overlap.ts, curvature.ts, thickness.ts, fieldStats.ts}
│  │  ├─ color/{ramp.ts}
│  │  ├─ mesh/{normals.ts, weld.ts, cleanup.ts, topology.ts, laplacian.ts, decimate.ts, transform.ts, tjunction.ts}
│  │  ├─ imaging/{volume.ts, window.ts, mpr.ts, marchingCubes.ts, mcTables.ts, reconstruct.ts, histogram.ts, types.ts}
│  │  └─ types.ts
│  ├─ boolean/               依赖 three，零 WebGL（可 Node 单测）
│  │  ├─ geometry.ts         MeshData ↔ BufferGeometry（必须拷贝数组）
│  │  ├─ csg.ts              门禁 → 求交 → 焊接 / T-junction / 退化清理
│  │  └─ interference.ts     表面相交 + 包含关系 + 干涉体积
│  ├─ io/
│  │  ├─ loaders/createLoader.ts
│  │  ├─ exporters/serialize.ts   STL / OBJ / PLY 序列化（纯数组，零 three）
│  ├─ perf/frameJank.ts           帧间隔卡顿统计（纯逻辑，零依赖）
│  │  ├─ medical/{dicom.ts, nifti.ts, metaImage.ts, decompress.ts, common.ts, index.ts}
│  │  └─ samples/procedural.ts
│  └─ workers/{decimate.worker.ts, protocol.ts}
├─ tests/{plane,section,meshStats,mesh,imaging,medical,decimate,boolean,ramp,curvature,lod,render,export,picking,frameJank}.spec.ts
└─ scripts/{verify.mjs（94 项断言）, benchmark.mjs（性能基准）}
```

**计划中（尚未实现，不要在评审时当作已有能力）**：`stores/useTaskStore.ts`（通用任务队列）、`engine/post/OitPass`（加权混合 OIT）、`io/exporters/` 的流式/Worker 化。

### 3.3 状态流：单向命令 + 事件回写

引擎是命令式的，Vue 是声明式的，两者用"命令下行 / 事件上行"桥接，禁止双向绑定到 Three.js 对象。

```
用户操作 → Pinia action → Viewer 命令方法 → 引擎内部变更
                                              ↓
UI 渲染 ← Pinia state 更新 ← SceneEvents 回调（节流）
```

规则：

- `ModelManager` 变更后主动发出 `models:changed`（含纯数据快照，不含 THREE 对象）。
- `StatsCollector` 每 500 ms 聚合一次，发出 `stats:tick`，UI 不逐帧刷新。
- 工具产生的测量结果存 Pinia（可持久化到 localStorage），渲染由 `MeasureRenderer` 订阅 store 完成重绘。

### 3.4 资源生命周期

这是 PRD PERF-005 的直接落点，采用"所有权 + 引用计数"的简化模型：

| 资源 | 所有者 | 释放时机 |
| --- | --- | --- |
| `BufferGeometry` | `ModelRecord` | `removeModel(id)` 时 `geometry.dispose()` |
| `Material` | `MaterialRegistry`（按 key 共享） | 引用计数归零时 dispose |
| `Texture` | `MaterialRegistry` | 同上 |
| `CSS2DObject` 标签 | `AnnotationLayer` | 随测量/标记删除 |
| BVH（`boundsTree`） | 挂在 `geometry.boundsTree` | 随 geometry 释放 |
| Worker | 单例，常驻 | 应用卸载时 `terminate()` |

`Viewer.dispose()` 按 `annotations → models → materials → renderer → controls → listeners` 顺序拆除，并置空引用。

#### 3.4.1 为什么"释放"必须是同步的

`ModelManager` 提供同步变更通知 `onChange`（几何被替换 / 模型被删除 / LOD 档位被重建时立刻回调）。
它不是事件总线的洁癖，而是显存正确性的硬约束：

- stencil 计数网格、显示网格的背面 pass 等**外部对象握着模型几何的引用**；
- 几何一旦 `dispose()` 而引用还在，下一帧 three 会按 `geometry.id` 把它**重新登记**（`WebGLGeometries.get` 只看 id），显存里就多出一份永远没人释放的缓冲；
- 放到 90 ms 的截面节流里刷新是修不好的：渲染循环随时可能插进来。

这条是泄漏回归实测抓出来的：每轮多 1 个几何体、6 个 GL buffer、2 个 VAO（`scripts/leak.mjs`）。
同一类问题还有两处，一并修掉：

- `disposeLodLevels` 释放档位后必须立刻把显示网格换回全分辨率，否则档位几何会被"复活"；
- `SectionOutline` 在截面顶点数变化时不能只 `setAttribute` 新属性——被顶替掉的旧属性的 GL buffer 不会随 `geometry.dispose()` 释放（three 只清理当时还挂着的属性），必须整块 dispose + 重建。

#### 3.4.2 泄漏回归怎么测才不是空断言

`scripts/leak.mjs`（`npm run leak`）跑"预热 1 轮 + 实测 10 轮"，每轮 6 万面，覆盖全部**按模型分配**的资源：
全分辨率几何 + BVH、背面 pass 材质、顶点标量属性、LOD 档位、截面轮廓与封口几何、stencil 计数网格、原地替换几何。

计数分三层，缺一不可：

| 层 | 手段 | 能看到什么 |
| --- | --- | --- |
| three 记账 | `renderer.info.memory` / `info.programs` | 几何体、纹理、着色器程序 |
| 驱动视角 | `engine/perf/GlResourceProbe.ts`（包装 `create*/delete*` 成对方法） | 任何 GL 对象，包括 three 不记账的 buffer / VAO / framebuffer |
| JS 侧引用 | 场景对象数、DOM 节点数、CDP 强制 GC 后的堆 | 引用泄漏与标签泄漏 |

每一轮同时记录**峰值**与**卸载后**两个快照：峰值高于基线才说明这一轮真的分配过资源，
否则"卸载后回到基线"就是一条空断言。实测 10 轮后三层计数逐轮等于基线，
GL 累计 `created − deleted` 与基线存活数配平；JS 堆 7.08 → 7.70 MB，末三轮增量 ≤ 0.06 MB/轮。


---

## 4. 核心数据模型

```ts
// core/types.ts
export interface MeshData {
  position: Float32Array;      // 顶点坐标，单位 mm，Y-up
  normal?: Float32Array;       // 顶点法线，缺失时由 normals.ts 重算
  index?: Uint32Array;         // 三角面索引，缺失表示非索引化（需先转索引）
  transform?: Float32Array;    // 4x4 列主序世界矩阵（可选）
}

export interface MeshStats {
  vertexCount: number;
  triangleCount: number;
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
  size: [number, number, number];   // mm
  surfaceArea: number;              // mm²
  volume: number | null;            // mm³，闭合网格用散度定理，非闭合为 null
  isClosed: boolean;
  openEdgeCount: number;
  nonManifoldEdgeCount: number;
  degenerateTriangleCount: number;
  duplicateVertexCount: number;
  isolatedVertexCount: number;
}

export interface SectionSegment {
  a: [number, number, number];
  b: [number, number, number];
}

export interface SectionResult {
  segments: SectionSegment[];
  loops: number[][];        // 每条闭环的 segment 索引序列
  isClosed: boolean;
  perimeter: number;        // mm
  area: number;             // mm²（闭环投影面积，平面内多边形面积）
  plane: { normal: [number, number, number]; constant: number };
}
```

单位与坐标系（写入 README，且所有 Worker 消息中显式携带）：

- **单位**：内部统一 mm。引擎层支持导入单位换算（`AddModelOptions.scaleToMm`），但 UI 尚未暴露单位选择，导入与导出当前都按 mm 原样处理；**导出不做单位回写**，导出的坐标恒为 mm，需要其他单位时由下游转换。
- **坐标系**：Y-up 右手系，与 Three.js 一致；DICOM 的 LPS 转换在 M6 处理，转换矩阵单独成模块。
- **世界坐标 vs 局部坐标**：测量结果一律存世界坐标（PRD MEAS-002 要求变换后一致），模型变换不影响已存测量值。

---

## 5. 核心算法设计

### 5.1 BVH 拾取（GEO-001 / MEAS-001）

**生产路径**：`three-mesh-bvh`。

```ts
// engine/picking/Picker.ts（要点）
geometry.computeBoundsTree({ maxLeafTris: 10, strategy: SAH });
mesh.raycast = acceleratedRaycast;

pick(ndc: Vector2, candidates: Mesh[]): PickResult | null {
  raycaster.setFromCamera(ndc, camera);
  raycaster.firstHitOnly = true;   // 只取最近命中，避免全量排序
  const hits = raycaster.intersectObjects(candidates, false);
  return hits[0] ?? null;
}
```

设计要点：

1. **只对可见、可选中的模型参与拾取**，`ModelManager` 维护候选集合，避免整场景遍历。
2. `firstHitOnly = true` 配合 BVH 剪枝，复杂度从 O(N) 降到 O(log N) 量级。
3. BVH 在**几何数据定稿后构建一次**，`geometry.userData.bvhVersion` 记录版本；任何顶点修改（平滑/减面）都会重建并递增版本，避免"改了顶点却用旧树"的经典 bug。
4. 拾取点回填 `point + face.normal`，供测量吸附与标记锚定；法线用于沿法线偏移标签，避免标签被模型吃掉。

**对照实验**（GEO-001 验收，**已实现**）：`core/geometry/bruteForceRaycast.ts`（Möller–Trumbore 线性扫描）
对比 BVH，由 `engine/picking/PickBenchmark.ts` 驱动。公平性靠三条硬约束保证：
同一批**确定性**射线（先一次生成、两条路径共用）、同一份全分辨率几何、同一种背面剔除（FrontSide）。
结果同时给出命中一致性——"落空不一致"必须为 0，否则加速没有意义。

实测（`benchmark/results.json`）：2 万面 96×、10 万面 652×、20 万面 1191×；
BVH 稳定在 6.5–8.8 µs/条，暴力随面数线性增长（795 → 4237 → 9043 µs/条）。
单测另外断言：两条路径距离一致，三角形下标只在并列命中时不同且此时必须等距。

### 5.2 动态剖切与剖面封口（CLIP-001 / CLIP-003 / SHDR-001）

Three.js 的 `clippingPlanes` 只是"片元丢弃"，剖面是**空的**——能看到模型内部却没有封口面，视觉上像破了个洞。封口有两套可行方案，本项目**已实现方案 B**，方案 A 作为后续增强保留：

#### 方案 A：stencil 双 pass（备选，未采用）

1. 关闭颜色/深度写入，先用 `BackSide` 渲染并 `INCREMENT_WRAP`，再用 `FrontSide` 渲染并 `DECREMENT_WRAP`，被切开的屏幕区域 stencil 值非 0。
2. 在剖切平面放一张足够大的四边形，`stencilFunc=NotEqual, stencilRef=0`，只画掩码内的像素。

优点是纯渲染管线技巧、与几何数据无关；缺点是需要额外的 pass 与渲染顺序控制，而且封口面是一张平面贴片，**拿不到可用于计算和导出的几何**。

#### 方案 B：复用提取到的轮廓做三角化（已实现）

1. 已有 `core/geometry/section.ts` 提取出闭合轮廓（周长、面积本来就要算），直接复用。
2. 每个闭合环以质心做扇形三角化：`(centroid, pᵢ, pᵢ₊₁)`，得到真实的三维封口面。
3. 封口面与轮廓线一起挂在模型世界矩阵下，模型移动/旋转后自动跟随，无需重算。

选择理由：

- **零额外数据成本**：轮廓是业务必需产物（周长、面积、导出），封口只是它的副产品。
- **封口面即几何**：可直接导出、可再做布尔、可统计面积，而 stencil 只解决"看起来实心"。
- **实现可解释**：面试追问"封口怎么做的"时，能讲清楚三角化与法线朝向，而不是背渲染管线。
- **已知局限**：扇形三角化对高度非凸的截面（如带内孔的骨皮质）会自交；此时 UI 只保留轮廓线，或改用耳切法。`cap` 与 `outline` 分离实现，替换三角化算法不影响其它模块。

#### 共同约束

- **视觉剖切 vs 实体切割**：PRD CLIP-004 把两者分开。视觉剖切走 `clippingPlanes`，不修改原始网格、可实时拖动；实体切割走 5.4 的布尔运算，生成新模型。UI 上分别对应"开启剖切"与 M3 的"切割"按钮。
- **非闭合网格**：`hasOpenEnds === true` 时 UI 明确提示"截面面积仅供参考"，不静默给出错误数字。
- **性能**：`material.clippingPlanes` 在 `ClippingController` 中复用同一个 `Plane` 实例；截面重算按 90 ms 尾触发节流，拖动滑杆时不会每帧重算。

### 5.3 截面线段提取（CLIP-002）

与封口是两个独立能力：封口解决"看起来是实心的"，线段提取解决"拿得到几何数据"。后者才能算周长、面积，也才能导出给下游（如手术导板轮廓）。

算法（`core/geometry/section.ts`，纯 TS）：

```
输入：position, index, plane(n, d)
1. 逐三角形计算三个顶点到平面的有符号距离 s0,s1,s2
2. 快速剔除：s 全正 或 全负 或 全部 |s| < eps（共面三角形跳过，避免退化线段）
3. 对跨越平面的两条边做线性插值求交点：
     t = s0 / (s0 - s1)        // 注意与 eps 的稳定性处理
4. 得到 0 或 2 个交点（退化情况 1 个点则丢弃），写入线段列表
5. 端点焊接：以 1e-4 mm 容差对插值坐标做哈希（量化后 Map），保证相邻三角形共享端点
6. 轮廓串联：邻接表遍历，按"每个端点度数=2"抽取闭环；度数≠2 的端点标记为开放端
7. 面积：将闭环点投影到平面局部 2D 基，用鞋带公式累加（外环取正、内环取负 → 带孔截面总面积）
```

复杂度 O(T)（T 为三角形数），单线程处理 100 万面约 40～80 ms，因此**放在 Worker 中执行**（PERF-002），拖动平面时用 `requestIdleCallback` 节流的低频版本（每 120 ms 一次）做实时轮廓预览。

### 5.4 干涉检测与布尔运算（GEO-002 / GEO-003）

> 本节已按 M3 的实际实现回写。设计稿里提到但**尚未实现**的两项已明确标注，不要当作已有能力。

**干涉检测（植入物 vs 骨骼）** 分两级，先用便宜的、再用精确的：

| 级别 | 方法 | 用途 | 状态 |
| --- | --- | --- | --- |
| L1 粗筛 | 世界空间包围盒相交 | 排除不相关对象 | 未单独实现（BVH 根节点已天然承担） |
| L2 精确 | `bvhcast` 双向遍历 + 三角形对相交测试 | 表面相交判定 | 已实现 |
| L3 包含 | 射线奇偶法（多点投票） | 判定"一个完全在另一个内部" | 已实现 |
| L4 体积 | CSG 交集 + 散度定理 | 干涉体积 mm³ | 已实现 |

实现位置：`boolean/interference.ts`，三角形判定谓词在 `core/geometry/overlap.ts`（纯 TS，零依赖）。

```ts
// 实际实现（简化）
bvhA.bvhcast(bvhB, IDENTITY, {
  intersectsTriangles: (triA, triB) => {
    if (trianglesIntersect(toTriangle(triA), toTriangle(triB))) pairs++;
    return false; // 继续收集；earlyExit 模式下命中即返回 true
  },
});
```

**BVH 只负责剪枝，判定谓词与暴力实现是同一个函数。** 这样单测可以断言"加速路径的相交对数量 == O(Na×Nb) 暴力实现的数量"，BVH 版本一旦算错会立刻暴露。

设计稿之外补上的一条关键口径：**表面相交 ≠ 干涉**。植入物完全埋在骨内时两个表面没有任何三角形相交，但确实重叠。因此完整分析必须单独判定包含关系，否则会漏判。UI 上实时模式只判表面相交，完整分析才给包含关系与体积——两者结论不同是**预期行为**，面板会把原因写出来。

判定口径刻意区分"接触"与"干涉"：两条交线段的重叠长度必须大于容差才算相交；恰好接触（共享一条边、顶角相碰）不算，避免共享边的相邻三角形被误判。

**尚未实现**（设计稿里有，实现里没有）：
- `penetrationDepth` 逐顶点穿透深度——需要先定义测厚方向，属于厚度分析的延伸；
- 相交三角形的高亮覆盖层——目前只给数值，不画高亮。

**布尔运算**：`three-bvh-csg` 的 `Evaluator` + `Brush`，实现位置 `boolean/csg.ts`。

```ts
const evaluator = new Evaluator();
evaluator.attributes = ['position', 'normal']; // 我们的网格没有 uv
evaluator.useGroups = false;                    // 单一材质，不需要分组
const result = evaluator.evaluate(brushA, brushB, SUBTRACTION);
```

工程约束（否则一定会踩坑）：

1. **输入必须是闭合、定向一致、无自交的网格**。执行前跑 `topology.ts` 的 `validateForCSG()`，不通过则拒绝执行并给出具体原因。CSG 对坏输入不报错，只会产出"看起来像结果"的破碎网格——医疗场景里这种静默错误比报错危险得多。
2. **必须在世界空间执行**：用 `core/mesh/transform.ts` 把位移与旋转烘进顶点（`ModelManager.getWorldMeshData`），`boolean/` 层因此完全不需要理解 Object3D。
3. **输出必须做三步后处理，顺序不能换**：

   | 步骤 | 不做的后果 |
   | --- | --- |
   | 顶点焊接（容差 5e-4 mm） | CSG 按三角形逐个生成顶点，交线两侧各带副本，拓扑上处处开放边 |
   | T-junction 修复（`core/mesh/tjunction.ts`） | 两个面沿同一条共享边插入了**不同的**分裂点，几何正确但拓扑不闭合 |
   | 清除退化三角形 | T-junction 修复会刻意保留零面积三角形来维持闭合，它们必须留在拓扑里但不能进统计 |

   T-junction 是实现中最反直觉的一处：三角形级 CSG 在 A 的面上按 B 的三角形边切、在 B 的面上按 A 的三角形边切，两边的分裂点落在同一条交线的不同位置。实测 100 mm 立方体与偏移立方体求交，输出是 17 顶点、21 三角形、21 条开放边，而它几何上就是一个规整的长方体。焊接容差也不是随便取的：默认 1e-4 mm 会漏掉间距约 1e-4 的顶点对（恰好落在量化桶两侧），留下一批长度 1e-4 的假开放边。

   修复时的实现陷阱：必须**从被分裂边的对顶点**扇形剖分。从边的端点扇形剖分会产出三点共线的零面积三角形，等于没分裂。
4. 结果几何重建 BVH，并作为**新模型**加入模型树，两个输入自动隐藏（非破坏式，对应 MESH-005）。
5. 失败兜底：`try/catch` + 空结果检查，失败保留原模型并在面板上列出具体原因。
6. 允许清单：立方体、球、圆柱等标准体 + 已通过校验的骨骼模型。**Marching Cubes 在体数据边界截断时重建出的网格不闭合，会被门禁拒绝**——这是已知限制，不是缺陷。

### 5.5 空间测量（MEAS-002 / MEAS-004 / MEAS-005）

| 功能 | 算法 | 验收 |
| --- | --- | --- |
| 两点测距 | 世界坐标欧氏距离，`|p1-p2|` | 100 mm 立方体对边测量误差 ≤ 0.1 mm |
| 三点测角 | 以中间点为顶点：`acos(dot(u,v)/(|u||v|))`，结果转度 | 直角用例偏差 ≤ 0.05° |
| 局部测厚（拾取点） | 以拾取点法线为轴，双向发射线，命中两侧表面得厚度 | 板状测试模型误差 ≤ 1%（界面标注"近似"） |
| 顶点厚度场 | 中心射线优先 + 半角 30° 锥形兜底，射线走模型自身 BVH | 空心球壁厚误差 < 3%；实心球等于直径，见 5.9 |
| 离散曲率 | 余切权 Laplacian（平均曲率）+ 角亏（高斯曲率）+ 混合 Voronoi 面积 | 球面 H 误差 < 3%、K 误差 < 5%，见 5.9 |

测量渲染：线段用 `Line2`（`LineMaterial` 支持像素宽度，普通 `Line` 在多数平台宽度固定为 1px，这是必须注意的坑），角度用两段射线 + `EllipseCurve` 弧，标签用 `CSS2DRenderer` 挂在 `CSS2DLayer` 上，随相机自动跟随。

### 5.6 网格清理与法线（MESH-001 / MESH-002 / MESH-006）

- **重复顶点焊接**：坐标按 `1e-5` 量化后哈希分桶 → 建立 `old→new` 映射 → 重建索引 → 丢弃退化索引三元组。O(V+T)。
- **退化三角形**：面积 < `1e-12` 或存在重复索引的三角形剔除。
- **开放边/非流形边**：`Map<edgeKey, count>`，`count===1` 为开放边，`count>2` 为非流形边。`edgeKey` 用 `min(a,b) * N + max(a,b)`（`N` 为顶点数，需注意超过 `2^53` 的溢出，百万级安全）。
- **孤立顶点**：索引中未出现的顶点。
- **法线重算**：提供面积加权（Three.js 默认行为）与角度加权两种。角度加权在细长三角形多的医疗网格上明显更平滑，`computeVertexNormals` 的等价实现放在 `core/mesh/normals.ts`，便于单测和 Worker 复用。
- **有限修复**：只做"焊接 + 退化清理 + 孤立点删除"三类确定可行的修复；非流形边只报告位置并提供跳转高亮，**不自动缝合**（自动缝合在没有语义信息时必然产出错误几何，PRD MESH-006 明确要求"无法可靠修复时明确拒绝"）。

### 5.7 Laplacian 平滑（MESH-003）

```
p_i' = p_i + λ * ( 1/|N(i)| * Σ_{j∈N(i)} (p_j - p_i) )
```

- 均匀权重版本先行（实现简单、可解释）；余切权重作为增强项，需处理钝角三角形的负权重（clamp 到 0）。
- **边界锁定**：开放边上的顶点不参与移动，否则模型边缘会收缩。
- **体积保护**：每次迭代后可选做一次"沿法线补偿"，避免多次迭代后整体缩小（医疗场景下尺寸漂移是硬伤）。
- 参数：迭代次数 1～20、λ 0.05～0.9；每次参数变化在 Worker 中基于**上一次的结果**增量计算，而不是从原始网格重算（否则拖滑杆会卡）。
- 非破坏式：`ModelRecord.derived` 保存派生版本链，UI 提供"恢复原始"。

### 5.8 减面（MESH-004，已实现）

**不采用 `SimplifyModifier`**：它每次折叠都重建全网格邻接，十万面级就要几十秒；医疗场景里"调参—看效果—再调"是高频操作，不能接受。

实现为**自研 QEM（Garland & Heckbert）边折叠**，文件 `core/mesh/decimate.ts`（约 560 行，零 three 依赖）。

**数据结构**

1. 顶点二次型：4×4 对称矩阵压成 10 个 `Float64`（`a² ab ac ad b² bc bd c² cd d²`），按三角形面积加权累加——大表面对形状约束更强，避免平坦区域先被压掉。
2. 边代价：`vᵀ(Q₁+Q₂)v`，其中 `v` 来自解 `A·v = -b`；矩阵奇异（近平面、单面）时在**端点与中点**三个候选里取代价最小者，保证位置始终合理。
3. 优先队列：自实现二叉最小堆，**惰性删除**。出堆时比对两个顶点的 `version`，不一致说明这条边在之前的塌缩里已失效，直接丢弃——比"从堆中间删元素"简单得多，实测代价可控。
4. 邻接表：`vertex → faces` 数组，每次塌缩后**就地压实**（过滤已死面），否则列表会随塌缩次数无限增长，链接条件检查会越来越慢。

**三道拓扑守卫**（宁可少塌一条边，也不产出非流形）

| 守卫 | 判据 | 防的是什么 |
| --- | --- | --- |
| 共享面数 | 必须为 2（内部边）；为 1 时按 `preserveBoundary` 决定是否放弃 | 边界被吃掉、非流形边 |
| 链接条件 | 公共邻居数 == 共享面数 | 把两片不相连的曲面缝在一起（"捏扁"褶皱） |
| 特征边 + 法线翻转 | 两面法线夹角 > `featureAngleDeg`（默认 60°）不塌；塌缩后任一相邻面翻转或零面积则放弃 | 骨脊/骨皮质断端被磨圆 |

**代价与边界**

- 全特征模型拒绝简化：100 mm 立方体所有棱都是 90°，比例设 50% 也一个面都不减（单测固化此行为）。这是刻意取舍，不是失败。
- MC 输出自带约 2.5 k 个近零面积三角形（112 k 面里），减面既不新增也不清理它们；需要时单独跑网格清理。
- 简化不保证闭合性——输入本就开放时输出仍开放，但开放边数会下降（真实 CTA 1072 → 856）。

**性能与线程**

| 输入 | 目标 | 结果 | 耗时 |
| --- | --- | --- | --- |
| 球体 2 208 面 | 50% | 1 104 面，体积 −0.17% | 64 ms |
| CTA step=2，112 104 面 | 50% | 56 052 面 | 1.1 s |
| CTA step=1，521 340 面 | 50% | 260 670 面 | 12 s（Worker） |

计算放在 `workers/decimate.worker.ts`：主线程只传 `position/index`（结构化克隆，**不 transfer**——原始 buffer 还被 BufferGeometry 引用，转移会让模型数据失效），结果数组再 transfer 回来。`meshTasks.ts` 负责 Promise 化、进度转发与降级：Worker 不可用时退回同步计算，并在返回值的 `mode` 字段标注 `'sync'`，UI 如实显示"主线程降级"，不假装一直是异步。

**仍待改进**：算完后的收尾（重建几何 + 计算法线 + BVH + 统计）在主线程，521 k → 261 k 时约 1.6 s（BVH 0.85 s），期间界面会顿一下。彻底解决需要把法线与统计也放进 Worker，并把 BVH 构建改为可中断的分块构建（M4）。

### 5.9 医疗渲染效果 Shader（SHDR-001～004）

> 本节已按 M4 的实际实现回写。设计稿原本打算整块换成 `ShaderMaterial`，实际改为 `onBeforeCompile` 注入——理由见下。

**为什么注入而不是替换**：伪彩如果丢了 PBR 光照，读者就无法判断曲面上的凹凸走向，图会退化成一张平涂的彩色剪影。注入方案保留 three 完整的标准材质光照管线（含 `clippingPlanes`、stencil、tone mapping），只在两个语义明确的位置插入代码：

| 效果 | 注入位置 | 核心 GLSL |
| --- | --- | --- |
| 伪彩高亮 | `color_fragment` 之后 | `t = clamp((vScalar − uScalarRange.x)/(uScalarRange.y − uScalarRange.x), 0, 1); diffuseColor.rgb = mix(diffuseColor.rgb, texture2D(uRamp, vec2(t, 0.5)).rgb, uPseudoMix)` |
| Fresnel 轮廓 | `emissivemap_fragment` 之后 | `pow(1 − clamp(abs(dot(normalize(normal), normalize(vViewPosition))), 0, 1), uEdgePower)` |

实现位置：`engine/materials/medicalShader.ts`（GLSL 片段单独导出，文档与面试可直接引用）、`core/color/ramp.ts`（色带数据与 LUT 生成，纯函数可单测）。

**色带的三条硬约束**：

1. LUT（256×1 `DataTexture`）、CSS 图例、数值归一化都从同一份控制点派生，图例颜色与着色结果不会对不上；
2. 发散色带（有符号量）自动把范围对称化成 ±max，零点永远落在中性白上，否则"白色 = 0"的约定失效；
3. 声明 `monotonicLuminance` 的色带由单测强制校验亮度单调。Turbo 的亮度并不单调（黄绿最亮、两端偏暗），因此在定义里如实标为 `false`，UI 图例上明说"不能靠明暗估读大小"。

**屏幕空间边缘提取**（`engine/post/EdgePass.ts`）：深度 + 法线 Sobel，与 Fresnel 互补——Fresnel 只在掠射角处发亮，抓得到外轮廓、抓不到面与面之间的折痕。实现上不重绘主颜色：主画面照常渲染到屏幕，描边以半透明叠加层画上去，因此不破坏 tone mapping / 色彩空间链路，也不影响 CSS2D 标注。深度项除以中心深度做归一化，否则透视下远处的深度差天然更小，阈值在近处过灵敏、在远处完全失效。代价是多一遍几何绘制，验收脚本断言 draw call 确实上升。

**透明度混合**：three 对 `transparent + DoubleSide` 的材质默认就会分两遍画（先背面后正面），代价是每帧两次 `material.side` 改写 + `needsUpdate = true`。因此这里提供三种明确可比的策略：单 pass（`forceSinglePass`）、three 的隐式双 pass、显式双 pass（背面/正面各一个静态材质，共享同一组 uniform）。验收脚本断言开关让 draw call 差 1（3 ↔ 4）。多透明体互相穿插仍依赖对象级排序，彻底解决需要深度剥离或加权混合 OIT（未做）。

**截面填充做了两个版本**，面板上可切换：

| 方案 | 优点 | 缺点 |
| --- | --- | --- |
| 几何封口（轮廓三角化） | 封口面是真实几何：能算面积、能导出 | 非凸/带孔截面会自交 |
| stencil 双 pass | 视觉上永远正确 | 只存在于帧缓冲里，拿不到几何；需要闭合网格 |

stencil 方案的三步：背面 stencil +1、正面 stencil −1（两个 pass 都必须关掉颜色写入、深度写入与**深度测试**——深度测试一旦打开，被遮挡的背面不再计数，剖面会缺一块），然后在剖切平面上画一个大四边形，只画 stencil ≠ 0 的像素并顺手把 stencil 清零。多模型场景下每个模型的三个 pass 必须用 `renderOrder` 相邻排序，否则计数会串到别的模型上；非闭合模型直接跳过并在面板上显示跳过数量。

### 5.10 曲率与厚度分析（MEAS-004 / MEAS-005 的正式实现）

设计稿里 P0 阶段没有真实标量场，曾计划"用顶点法线 Y 分量或世界高度当标量，语义标注为示意"。**实际实现直接跳到了真标量**：曲率与厚度都是逐顶点算出来的物理量，伪彩因此有临床语义，不再是示意。

**平均曲率 H** 用余切权 Laplacian（Meyer et al., 2003）：

```
Δp_i = (1 / A_i) · Σ_j (cot α_ij + cot β_ij)/2 · (p_j − p_i)
H_i  = −(Δp_i · n_i) / 2
```

余切权来自三角形上的有限元刚度矩阵，规则网格上退化为五点差分，对非均匀剖分不会像均匀权那样系统性偏大。面积用混合 Voronoi 面积（钝角三角形按 Meyer 规则分摊）。**高斯曲率 K** 用角亏 K = (2π − Σθ)/A，是内蕴量。主曲率 k₁,₂ = H ± √(H² − K)，H² − K < 0 时截断到 0。

实测收敛（球 R50，解析解 H = 0.02、K = 4e-4）：32×16 剖分 H 误差 0.08% / K 0.83%；64×32 为 0.02% / 0.21%；128×64 为 0.01% / 0.05%（16 k 面 56 ms）。

**厚度**是"中心射线优先 + 锥形兜底"：沿内法线的中心射线命中就直接采用，打空时才在半角 30° 的圆锥面上取 6 条射线取最短。**不是**"永远取圆锥内最短"——那会让凸实体系统性偏薄（实心球上锥面弦长是 2R·cos30°，少 13%，且与模型无关、无法补偿）。射线走模型自己的 BVH，不借用 Picker（Picker 对所有可见模型求交，读数会变成"到最近物体的距离"）。

射线求交有一处必须处理的退化：射线恰好穿过对侧顶点或边时，包围该顶点的三角形全部落在重心坐标边界上，浮点误差让它们一致判为不相交，射线穿到更远的一片才停——实测在空心球上造出 1/2212 个 90 mm 的假尖峰。修法是给起点加按顶点哈希取角的切向偏移（1e-4 mm）：固定方向会与某些网格边恰好共面，抖动必须"随机"但确定（用哈希而非 `Math.random()`，否则两次计算结果不同，伪彩图会跳）。

开放边界顶点的曲率不可信（邻域只覆盖一半），这些顶点用字段均值填充后再着色，面板显示被填充的数量，不假装算出了真值。

### 5.11 医学影像管线（DCM-001～004）

目标不是"支持 DICOM 格式"，而是把**真实影像数据**变成可测量、可剖切的三角网格，并让中间态（体数据、MPR 切片）本身可交互。参照对象是 vtk.js：VTK 在这一块的成熟度来自 20 年积累的读片惯例与坐标约定，照抄它的模块划分能少走弯路；但 vtk.js 的 DICOM 支持并不在主干（`Sources/IO/Image` 只有 HDR/TGA/TIFF，`Sources/IO/Misc` 是 ITKImageReader），所以解析层必须自研，不能"引个库就完事"。

#### 5.11.1 与 vtk.js 的模块对照

| vtk.js 概念 | 本项目对应 | 差异与取舍 |
| --- | --- | --- |
| `vtkImageData`（dimensions / spacing / origin / direction） | `VolumeGeometry`（`dims` / `spacing` / `origin` / `axes`） | 用 3 个单位列向量 `axes` 代替 3×3 `direction`，避免每处都要做矩阵乘法；行列式必须 +1（右手系），由 `assertOrthonormal` 强制 |
| `vtkImageMapper` + `vtkImageSlice` 渲染切片 | `extractSlice()` + `MprCanvas` 的 `ImageData` | 不引入 vtk 的渲染管线，切片直接从体数据抽平面样本，交给 2D canvas 上屏——MPR 不需要 WebGL |
| `vtkWindowLevelLookupTable` | `windowToUnit()` / `sliceToRGBA()` | 严格按 DICOM PS3.3 C.11.2.1.2 的线性 VOI LUT 公式实现，保证与工作站软件窗宽窗位一致 |
| `vtkImageMarchingCubes` | `extractIsoSurface()` | 索引化输出（棱哈希共享顶点）而非重复顶点，输出直接是 `MeshData`，可接 `three-mesh-bvh` 与全部 P0 能力 |
| `vtkImageCroppingRegions` / `vtkResliceCursorWidget` | MPR 十字联动 + 滚轮翻层 | 只做定位与翻层，不做任意斜切（斜 MPR 属后续） |
| `vtkPiecewiseFunction`（传输函数） | 阈值预设 + Otsu/P99.4 自动阈值 | 等值面不用传输函数，用单一标量阈值；传输函数留给体渲染（未做） |

#### 5.11.2 格式支持范围

| 格式 | 实现要点 | 明确不支持 |
| --- | --- | --- |
| DICOM 序列 | Implicit / Explicit VR、Deflated LE；8/16 bit 有/无符号；`RescaleSlope/Intercept`；多帧；按 `ImagePositionPatient` 在层法向上的投影排序 | JPEG / JPEG-LS / JPEG2000 有损压缩（需 WASM 解码器）、大端显式 VR |
| NIfTI-1 / NIfTI-2 | 348 / 540 字节头；`.nii` 与 `.nii.gz`；9 种 datatype；`scl_slope/inter`；sform → qform → pixdim 优先级 | 4D 时间序列（只取第 1 帧） |
| MetaImage（`.mha/.mhd`） | 头文本到 `ElementDataFile` 行；`TransformMatrix`、`CompressedData=True`（zlib） | 分离式 `.mhd` + `.raw` 需两个文件同时选中（当前只读内联数据） |

解压复用浏览器原生 `DecompressionStream`（gzip / deflate / deflate-raw），不引入 pako/fflate：gzip 体数据在 Safari 16.4+ / Chrome 80+ 均已支持，省掉 ~50 KB 依赖。TS 5.9 的 `ReadableWritablePair` 泛型与 DOM 类型有冲突，需两处 `as unknown as` 断言，已注释原因。

失败处理原则：**报原始错误，不报笼统结论**。单文件解析失败时直接抛该文件的 `ImagingError`（带 `hint` 字段给出修正建议），而不是聚合为"全部解析失败"——后者会让用户无从下手。

#### 5.11.3 坐标系统一：LPS 是唯一真相

三层坐标必须一次讲清，否则 MPR、测量、重建会各自为政：

```
体素索引 (i,j,k)
   │ ×spacing 加 origin，沿 axes 累加
   ▼
LPS 毫米坐标（DICOM 标准：x→患者左，y→患者后，z→患者上）
   │ lpsToApp(p) = [x, z, -y]   ← 纯旋转，行列式 +1
   ▼
应用世界坐标（Three.js 惯例，Y 轴向上）
```

- 解析器**一律输出 LPS**：NIfTI 原生是 RAS，在 `nifti.ts` 末尾统一翻成 LPS（`flip(v) = v === 0 ? 0 : -v`，用于消除 `-0`，否则包围盒比较会出现 `-0 !== 0` 的假失败）。
- `lpsToApp` 是唯一的坐标系换算点（`core/imaging/volume.ts`）。MPR 十字、测距端点、重建网格顶点全部走它，因此"屏幕上量到的距离"和"体素间距 × 体素数"必然一致。
- 应用坐标下**不保留**患者的头位姿态：影像进入场景后统一按解剖轴摆放（+Y = 患者上），这样相机复位、剖切默认平面才有稳定语义。头位姿态只用于读片（见下）。

#### 5.11.4 MPR 方向自适应：不要写死符号

三个视图的读片方向是"期望的世界方向"，不是"数组的 ± 方向"：

| 视图 | 屏幕右应为 | 屏幕下应为 |
| --- | --- | --- |
| 轴位（Axial） | 患者左（L） | 患者后（P） |
| 冠状位（Coronal） | 患者左（L） | 患者下（I） |
| 矢状位（Sagittal） | 患者后（P） | 患者下（I） |

初版把方向写死为 `colStep = +1` 之类，在自己的测试数据上正常，换真实 CTA 就**上下颠倒**：该数据的 `TransformMatrix = [1 0 0; 0 -1 0; 0 0 1]`，第二列（y 轴）反向，解剖上的"前"落在数组索引增大的方向。

修法是让方向由数据推导：

```ts
const s = signTowards(vol.axes[a], want);   // 点乘取符号，0 时退回 +1
colStep = s.col, rowStep = s.row
```

判据是"该轴在期望世界方向上的投影符号"。这样同一份代码在轴位、冠状、矢状、以及任意翻转的数据上都能给出正确解剖朝向，且方位字母（A/P/R/L）与图像内容永远一致——而不是"标签自洽、图像颠倒"。已固化为单测：构造 y 轴反向的体数据，断言轴位图 `top = 'A'`、`bottom = 'P'`、`left = 'R'`、`right = 'L'`。

#### 5.11.5 Marching Cubes：角点退化是必须处理的缺陷

三角化表取自 Lorensen & Cline 原表（从 three 的 `MarchingCubes.js` 的 `triTable` 逐字导出为 `Int8Array`，268 行，避免手抄错位），顶点在棱上按标量线性插值：

```
t = (iso - v0) / (v1 - v0)
```

问题出在整数 CT 数据上：**HU 值是整数，角点值精确等于阈值的概率极高**，此时 `t → 0` 或 `1`，同一角点会被多条相邻棱各建一个位置完全相同的顶点。它们坐标相同但索引不同，于是拓扑上出现"缝合不上"的裂缝——表现为开放边数不为 0、体积算不出。

实测：半径 20 的球面，`R = 20` 恰好让 6 个轴向极点的角点值等于阈值，产出 `openEdgeCount = 32`、体积 `null`；`R = 20.3` 则完全正常。这种"某些半径才坏"的 bug 最容易被漏测。

修法是把退化情况收敛到角点顶点：`t <= 1e-6 || t >= 1 - 1e-6` 时改用 `cornerMap` 缓存的角点顶点索引，保证走同一顶点。修复后同一用例得 `open = 0 / closed = true / vol = 33393.8`（解析解 33 510，误差 0.35%）。

其他工程细节：

- **索引化输出**：棱 ID = `min(i,j) * N + max(i,j)` 作为哈希键缓存顶点索引；体积用散度定理一次扫描即可，无需后处理。
- **降采样 `step`**：按 `step` 抽稀角点再做 MC。等值面面积不变而采样格变粗，面数约按 `step²` 下降（实测 510 k → 112 k → 40 k），用于大体积快速预览（UI 提供 1/2/3 三档）。
- **可选 Laplacian 平滑**：MC 结果天然有阶梯感，`smoothIterations` 0～3 次（λ=0.4）由用户权衡——平滑改善读图但会轻微收缩体积，需要精确尺寸时选 0。默认 0，不替用户做取舍。
- **让出主线程**：分片 `await setTimeout(0)` 并回调 `onProgress`，避免 30 s 白屏；真正的 Worker 化仍列在 M4。

#### 5.11.6 自动阈值与窗宽窗位

影像数据的值域是"未知单位"（示例数据 0～1128，未标定 HU），让用户在这个区间里盲猜阈值不可接受。两条自动策略：

| 场景 | 方法 | 示例数据的取值 |
| --- | --- | --- |
| 阈值（分背景/组织） | Otsu 大津法（最大化类间方差），类间方差退化时退回 60% 分位 | 组织表面 ≈ 35 → step=2 时 112 104 面（step=1 时 521 340 面） |
| 阈值（骨/增强血管） | P99.4 分位数 | 骨 / 血管 ≈ 131 → 37 730 面 |
| 窗宽窗位（有 `WindowCenter/Width`） | 直接用 DICOM 自带值 | - |
| 窗宽窗位（CT 无标签） | 骨窗 C400 / W1800 | - |
| 窗宽窗位（非 HU 数据） | 2%～99.5% 分位带 | C72 / W141 |

直方图抽样 30 万点（体素数超过此值时等距抽样），单次 Otsu 耗时 < 5 ms。CT 预设提供骨窗 400/1800、软组织 40/400、脑窗 40/80、血管 250/600、肺窗 -600/1500，与临床习惯一致。

窗宽窗位按 DICOM 线性 VOI LUT 实现而不是简单的 `(v - c) / w + 0.5`：

```
lower = c - 0.5 - (w - 1) / 2
upper = c - 0.5 + (w - 1) / 2
unit  = clamp((v - lower) / (upper - lower), 0, 1)
```

差异体现在 CT 上就是 ±0.5 HU 的偏移——单张看不出，但和 PACS 对照时会发现"同一个窗位，我们的图偏亮一点"。已写入单测并注释公式出处。

#### 5.11.7 与 P0 能力的对接

重建结果不是特殊对象，而是普通 `MeshData`：走 `engineBridge.addMesh()` 进入 `ModelManager`，`source` 记为 `'imaging'`。因此剖切、截面统计、测距、标记、网格检查、性能面板**全部立即可用**，没有第二条渲染路径。实测（示例 CTA，250×250×113，0.83 mm 各向同性）：

| 阶段 | 耗时（实测，Node 环境） |
| --- | --- |
| MHA 解析 + zlib 解压 | 226 ms |
| MC step=2：112 104 面 | 提取 213 ms，含坐标换算与统计共 459 ms |
| MC step=1：509 670 面 | 提取 1 098 ms，含坐标换算与统计共 2 484 ms |
| BVH 构建（112 k 面） | ~145 ms |
| 端到端（点击"生成三维模型"到进模型树） | < 5 s |

默认步长 2 不是偷懒：step=1 的面数是 4.5 倍、耗时 5 倍，但在 250×250 的原始分辨率上视觉差异有限；需要更细的表面时用户可自己切到 1，代价如实显示在进度条与结果行里。

影像模式下 `viewer.stop()` 释放渲染循环：MPR 全屏覆盖视口，继续渲染只是白烧 GPU。切回三维工作台时 `viewer.start()` 恢复。

边界约束在此处仍然成立：`core/imaging/**` 零 three 依赖（`extractIsoSurface` 输出纯 TypedArray）；14 MB 的体素数组**不进 Pinia**，只存在 `imagingService` 的模块级变量里，store 只存可序列化摘要（维度、间距、值域、窗位、阈值、进度）。

### 5.12 渲染侧优化：按需渲染与 LOD（PERF-006 / PERF-007）

#### 5.12.1 按需渲染

判定规则集中在 `engine/render/RenderScheduler`，**不依赖 three**，因此可以脱离 WebGL 单测（7 例）。`Viewer` 只负责把"相机是否变了"（`OrbitControls.update()` 的返回值，含阻尼尾段）喂进去。

| 条件 | 行为 | 理由 |
| --- | --- | --- |
| 关闭按需渲染 | 每帧都画 | 与优化前做对照 |
| 启动后 800 ms 预热期 | 每帧都画 | 着色器编译、首帧上屏、填满第一个 500 ms 统计窗口 |
| 相机变化 | 画 | 阻尼尾段也算变化 |
| 显式 `invalidate()` | 画 | 场景内容变了 |

关键细节：

- **`invalidate()` 默认 2 帧预算**。帧回调里也可能改场景（LOD 换档、stencil 重建），那时本帧判定已经做完，只能靠下一帧补上。
- **窗口缩放 / 标签页切回 / 上下文恢复必须补画**：`setSize` 会清空画布，合成器也可能丢弃内容。
- **相机被代码改动要显式通知**：`fitToBox` / `reset` / `alignAxis` 内部已调用 `controls.update()`，下一帧的 `update()` 不会再报"有变化"，所以 `CameraRig` 暴露 `onChange` 回调。
- **统计必须区分两种帧**：已渲染帧才有 draw call 与帧间隔；被跳过的帧 rAF 照常触发但 GPU 负载为 0。窗口内一帧没画时发 `idle=true` 的快照并**保留上一次实测值**，而不是把 FPS 清零。
- **帧间隔用未钳制的真实值**：动画用的 delta 被钳到 250 ms（避免切回标签页时的大跳变），但统计若用钳制值，慢帧会被削平，P95 与 1% low 全部失去意义。

#### 5.12.2 LOD

档位由 QEM 减面在 Worker 里从**原始网格**各自生成（不是逐级减），档位几何**不建 BVH**。

| 决策 | 取值 | 理由 |
| --- | --- | --- |
| 切换度量 | 相机到包围球表面的距离 ÷ 包围球半径 | 无量纲：100 mm 骨骼与 2 mm 螺钉共用一套阈值 |
| 阈值 | 8 / 16 | fov 42° 下模型占满高度时距离约 2.8 r；超过 8 r 时模型已不足屏幕 1/3 |
| 滞回 | 12% | 避免相机在阈值附近轻微晃动时来回换绑定几何 |
| 档位比例 | 50% / 25% | 与减面面板已有档位一致 |

**显示几何与拾取几何分离**是这一节最重要的约束：每个模型另有一个不进入场景图的 `pickMesh`，永远引用全分辨率几何，矩阵手动同步。拾取、截面提取、布尔、干涉、曲率/厚度全部走全分辨率，因此"屏幕上看到的"与"量出来的"不会因为减面而分叉。验收脚本对此有断言：LOD 生效时拾取几何的三角面数仍等于原始面数。

两个必须处理的耦合：

- **伪彩标量场与顶点一一对应**，减面档位的顶点数与顺序都不同，因此标量场激活时 LOD 暂停、回到全分辨率，并在面板上写明原因。
- **stencil 封口必须跟随显示几何**。封口是按"背面数 − 正面数"在**可见表面**上数出来的；计数用全分辨率而画面用减面档位，封口边缘会从可见轮廓里露出来。换档时由帧回调触发 `refreshStencilCap()` 重建。

几何封口（轮廓三角化）仍按全分辨率 `MeshData` 计算，因此 LOD 生效时轮廓线与可见表面之间可能有细微错位——这是刻意的取舍：轮廓线是测量结果，必须准。

实测数据见 `benchmark/results.json`。

---

## 6. Worker 设计

### 6.1 为什么需要

PRD PERF-002 与 7.1 明确要求超过 50 ms 的同步任务迁移。会超标的操作：STL 解析（大文件）、截面提取、Laplacian 迭代、QEM 减面、BVH 批量构建、干涉检测。

### 6.2 协议（已实现：减面）

当前只有一个重型任务真正进了 Worker —— QEM 减面。协议按"一个任务类型一个契约"写，比通用任务总线少一层泛型，也更容易读：

```ts
// workers/protocol.ts（真实实现）
export interface DecimateRequest {
  id: number;
  position: Float32Array;
  index: Uint32Array | null;
  options: { ratio?: number; targetTriangles?: number; preserveBoundary?: boolean; maxNormalFlipDeg?: number };
}

export type DecimateResponse =
  | { id: number; type: 'progress'; ratio: number }
  | { id: number; type: 'done'; position: Float32Array; index: Uint32Array; meta: DecimateMeta }
  | { id: number; type: 'error'; message: string };
```

四条约束：

1. **输入不 transfer，输出 transfer**。输入数组还被 `BufferGeometry` 引用，转移会让主线程上的模型数据变成 detached（后续拾取、剖切、再次减面全部报错）。所以输入走结构化克隆（11 万面约 2 MB，代价可接受），输出是新数组，直接 transfer。这与"一律 transfer"的直觉相反，是本项目踩过的最容易犯的错。
2. **进度消息不带大数组**，只有 0～1 的比例，`core/mesh/decimate` 每 2048 次塌缩回调一次。
3. **错误隔离**：Worker 内 `try/catch`，异常回传 `{type:'error'}`；`onerror` 触发时把所有挂起任务 reject 并标记 Worker 失效，下一次调用自动降级为主线程同步计算。
4. **执行位置可观测**：`decimateMesh()` 返回 `mode: 'worker' | 'sync'`，UI 在日志里如实写"Worker 线程"或"主线程降级"，验收脚本断言必须是前者。
5. **`forceSync` 只给基准用**：`decimateMesh(data, options, onProgress, forceSync)` 的第四个参数强制走主线程，它存在的唯一意义是当对照组——用来量化"这件事如果不放 Worker，界面会冻多久"。生产路径不传。

### 6.3 主线程封装（已实现）

```ts
// app/meshTasks.ts
const result = await decimateMesh(data, { ratio: 0.5 }, (p) => (progress.value = p));
const summary = models.replaceGeometry(result.data);  // 主线程收尾：重建几何 + BVH + 统计
```

`meshTasks.ts` 维护单例 Worker、`id → Promise` 任务表、进度回调与降级。**没有**实现取消：减面是用户主动触发的短任务，取消需要 Worker 内轮询代际标记，收益低于复杂度，先记在 M4。

通用任务总线（`parse.stl` / `section.extract` / `overlap.detect` 等）仍是设计稿，等第二个任务真正需要 Worker 时再抽象——过早抽象只会得到既不通用的协议又多一层壳。

---

## 7. 性能方案

### 7.1 指标采集（PERF-001）

`StatsCollector` 每 500 ms 汇总并通过 `stats:tick` 推给 UI：

| 指标 | 来源 | 说明 |
| --- | --- | --- |
| FPS | 渲染循环帧间隔滑动平均（窗口 60 帧） | 同时记录 1% low，避免只看均值 |
| draw calls / triangles | `renderer.info.render` | 每帧读，500 ms 取最后一次 |
| geometries / textures | `renderer.info.memory` | 用于 PERF-005 泄漏检测 |
| JS heap | `performance.memory`（Chrome） | 非标准 API，做可用性判断 |
| 关键操作耗时 | `performance.now()` 包裹 | 解析、BVH 构建、截面、平滑、减面、CSG |
| 已渲染 / 已跳过帧 | `RenderScheduler` 计数器 | 按需渲染下 FPS 必须区分两种帧，否则空闲时也显示 60 |
| 帧间隔（未钳制） | `Viewer.frameLog` | 动画用的 delta 被钳到 250 ms，统计必须用真实值，否则 P95 会被削平 |

### 7.2 基准用例（PERF-003）

| 档位 | 三角面数 | 来源 | 记录项 |
| --- | --- | --- | --- |
| S | 10 万 | 程序化细分球 | 解析耗时、FPS、拾取耗时、减面耗时 |
| M | 50 万 | 程序化细分球 + 公开骨骼简化版 | 同上 + 内存 |
| L | 100 万 | 公开骨骼 STL 高模 | 同上 + 截面/布尔耗时与稳定性 |

**已实现**：`scripts/benchmark.mjs`（无头浏览器 + 固定脚本 + 三轮中位数）输出 `benchmark/results.json`。

- 环境信息取自 `navigator.userAgent` + `WEBGL_debug_renderer_info`；检测到软件渲染（SwiftShader / llvmpipe）时在报告顶部显式告警：绝对帧率不可代表真实显卡，只有同环境下的前后对照有意义。
- 模型用 `createHighPolySphere(n)` 程序化生成，面数可控、不依赖外部数据；额外记录一组 50 万面的加载耗时。
- **只写实测值**：没有测到的项目列在报告最后一节"本报告没有覆盖的内容"，不写预期。
- 样本不足 30 帧的格子标 ⚠️，而不是硬算一个没有统计意义的 P95。

报告章节：环境 → 加载与 BVH → LOD 档位生成 → 按需渲染（静止窗口）→ 轨道交互（LOD 关/开 × 近/中/远景）→ 拾取（BVH vs 暴力）→ 阻塞对照（主线程 vs Worker）→ 内存与显存计数 → 未覆盖项。

### 7.3 四组对照实验（PERF-004）

1. **按需渲染 vs 每帧重画**（已实现）：静止 5 s 窗口内已渲染帧 / 跳过帧。
2. **LOD 关 vs 开**（已实现）：近景 / 中景 / 远景三档视角下的平均 FPS、1% low、帧间隔 P95、渲染三角面、draw call。
3. **暴力拾取 vs BVH 拾取**（已实现）：2 万 / 10 万 / 20 万面三档，同一批确定性射线，每条射线耗时 + 命中一致性，见报告第 6 节。
4. **主线程 vs Worker**（已实现）：同一减面任务、同一份输入、同一个 ratio，用 rAF 间隔衡量界面是否还能响应，见报告第 7 节。
   - 卡顿阈值由**基线帧间隔**推出（`max(50 ms, 基线中位数 × 2)`），不写死常数——软件渲染下空闲帧间隔本身 200–370 ms，写死 50 ms 会把每一帧都判成卡顿；
   - 测量前必须固定渲染状态：软件渲染下渲染线程与 Worker 抢 CPU，按需渲染关闭时 Worker 反而慢一倍以上（主线程冻结时无人渲染，算法独占 CPU）；
   - 报告把"每帧重画"那组单独列成一节说明这个现象，而不是拿它当结论。

### 7.4 优化清单（按收益排序，落地时逐条验证）

- BVH 只构建一次 + 版本号失效（避免重复构建）。
- `firstHitOnly` + 候选集合裁剪。
- 大数组走 transfer，避免结构化克隆。
- 材质共享（`MaterialRegistry`），减少 shader 编译与状态切换。
- 几何体合并（同一模型的多个 primitive 合并为一个 draw call）。
- 静态模型的 `matrixAutoUpdate = false`。
- 剖切封口 pass 惰性执行。
- 像素比上限 `Math.min(devicePixelRatio, 2)`。
- **按需渲染**（已落地，见 5.12）：无交互时不提交 draw call。
- **LOD 档位**（已落地，见 5.12）：QEM 档位按相机距离切换，档位不建 BVH。

---

## 8. 测试策略

### 8.1 单元测试（`core/**`，Vitest）

| 用例 | 断言 |
| --- | --- |
| `plane.intersectTriangle` | 立方体 12 个三角形被 y=0 平面切割 → 4 条线段；共面三角形不产出线段 |
| `section.extract` | 单位球被中心平面切割 → 周长 ≈ 2πr（容差 1%）、面积 ≈ πr²（容差 1%）、闭环数 = 1 |
| `measure.distance / angle` | 已知坐标用例；输入 3 点共线时角度返回 0 且不产生 NaN |
| `meshStats.compute` | 立方体：V=24/T=12、面积=6a²、体积=a³；开放边检测对去掉一面的立方体返回 4 |
| `mesh.weld` | 构造重复顶点网格 → 焊接后顶点数正确、索引不越界 |
| `decimate`（9 例） | 球体 50%/25% 面数达标且闭合、体积误差 <5%；`targetTriangles` 优先；法线守卫更严时塌缩数不增；三角汤先焊接；空网格返回空；开口网格边界不被吃掉；立方体因特征保护拒绝简化 |
| `overlap` / `interference`（25 例） | 十字交叉与共面重叠三角形相交、贴边与顶点接触不相交；BVH 加速路径的相交对数量与暴力实现**完全一致**；完全包含时表面不相交但仍判为干涉；分离时体积为 0；非闭合输入体积为 null 并给出原因 |
| `boolean` | 两立方体交集体积 5e5、差集 1e6−5e5、并集 1.5e6（解析解）；分离立方体交集为空；非闭合输入被门禁拦截并给出可读原因；运算不污染输入索引顺序 |
| `transform` / `tjunction` | 平移保持体积与拓扑、绕 Y 旋转 90° 把 +X 转到 −Z；复合变换等于依次应用；焊接容差 5e-4 下球-盒布尔开放边为 0 |
| `color.ramp`（14 例） | 端点与控制点一致、越界与 NaN 被钳制、控制点升序且覆盖 0/1；声明亮度单调的色带确实单调（Turbo 如实标为否）；发散色带中点为中性白且两侧分别偏蓝/偏红；LUT 按纹素中心采样；发散色带自动对称化；上下限颠倒与退化范围不产生除零 |
| `curvature` / `thickness`（11 例） | 球面 H 误差 < 3%、K 误差 < 5%、两主曲率相等；凸面符号为正；平面网格曲率为 0；开放边界顶点被标记为不可信；退化输入无 NaN；空心球壁厚误差 < 3%；实心球厚度等于直径（未被锥形采样拉低）；中心射线打空时锥形兜底；未命中顶点不污染统计；射线穿对侧顶点不漏交 |
| `mesh.lod`（9 例） | 距离比值按包围球表面计算（相机在球内为 0、半径为 0 或非数时不产生 NaN）；8 / 16 阈值逐级降档；阈值边界值不降档；自定义阈值生效；12% 滞回在阈值附近不来回切档；非法档位下标退回普通选择 |
| `render.RenderScheduler`（7 例） | 关闭按需渲染时每帧都画；预热期内每帧都画、预热后静止即跳过；相机变化（含阻尼尾段）重新触发渲染；`invalidate` 默认 2 帧预算；多次 invalidate 取最大值；开关按需渲染立刻恢复连续渲染；计数器可清零 |
| `io/exporters/serialize`（23 例） | 二进制 STL 字节布局（84 + 50×面数）与面法线朝向；文件头不以 "solid" 开头；退化三角形写零法线而非 NaN；ASCII 与二进制几何一致；OBJ 用 1 起始下标且引用不越界、只在自带法线时写 vn；PLY 头与字节布局、标量场名清洗且不注入新属性、长度不匹配拒绝导出；五种格式与导入器往返后面数/面积/体积一致；变换烘焙后世界坐标正确；文件名清洗 |
| `core/geometry/bruteForceRaycast`（11 例） | 球面命中距离等于到球面的距离；背面剔除与 three 的 FrontSide 语义一致；`near` / `maxDistance` 生效；零方向与退化三角形不产生命中；命中点确实落在返回的三角形上；与 BVH 在 200 条随机射线上距离一致、下标只在并列时不同且此时等距 |
| `core/perf/frameJank`（18 例） | 流畅帧不计入卡顿；主线程冻结表现为单个超长间隔；连续长间隔合并为一次卡顿；被流畅帧隔开的长间隔不合并；恰好等于阈值不算卡顿（严格大于）；丢弃负值与非有限值；P95 取高分位而非最大值；`stallRatio` 在窗口为 0 / 非数 / 负数时返回 0 且封顶到 1；阈值 = `max(50 ms, 基线中位数 × 2)`，放大的阈值仍能判出真冻结且不误判正常抖动 |
| `extractIsoSurface` | 球体标量场 → 闭合（开放边 0）、体积误差 < 1%（解析解 4/3πr³）；角点恰好等于阈值时不产裂缝 |
| `extractSlice` / `signTowards` | y 轴反向的体数据上，轴位图仍为 A 上/P 下/R 左/L 右 |
| `windowToUnit` | 骨窗 400/1800 下 +400 HU 映射到 0.4975（DICOM 线性 VOI LUT 的 ±0.5 偏移） |
| `estimateWindow` / `otsuThreshold` | 双峰直方图阈值落在两峰之间；退化分布退回 60% 分位 |
| `parseMetaImage` / `parseNifti` / `parseDicomSeries` | 手写最小样本 → 维度、间距、origin、axes 均正确；NIfTI 的 RAS 已翻为 LPS；层间距不一致时报错 |

几何断言的通用原则：**用解析解验证数值解**，容差写进测试常量，避免"看起来对"。

当前共 181 例：几何/网格 53 + 影像 26 + 减面 9 + 布尔/干涉 25 + 色带 14 + 曲率/厚度 11 + LOD 9 + 渲染调度 7 + 导出 23 + 拾取 11 + 卡顿统计 18。测试文件与 `src` 一一对应，不存在"表里有、代码没有"的条目。

### 8.2 集成冒烟（手动，M5 固化脚本）

PRD 第 15 章的 10 步演示脚本即验收清单，每一步形成"操作 → 期望"表格，发布前逐条过。

### 8.3 验收映射

PRD 每个需求编号在本方案的落点：

| PRD 编号 | 代码位置 | 验证方式 |
| --- | --- | --- |
| DATA-001～005 | `io/`、`ImportPanel.vue` | 手动三类样本 + 单测（手写 STL vs 官方 Loader 对照） |
| VIEW-001～003 | `engine/Viewer.ts`、`CameraRig.ts`、`ui/layout` | 手动 |
| CLIP-001～004 | `engine/clipping/`、`core/geometry/section.ts` | 单测（截面）+ 手动（封口视觉） |
| MEAS-001～005 | `engine/picking/`、`core/geometry/measure.ts` | 单测（数值）+ 手动 |
| GEO-001 / 004 | `core/geometry/meshStats.ts`、`engine/picking/Picker.ts` | 单测（体积/面积/包围盒）+ 手动拾取 |
| GEO-002～003 | **已实现**（干涉检测、布尔切割） | M3 完成；`boolean/` 层 + 布尔/干涉面板，验收用解析解对照 |
| MESH-001～003 / 006 | `core/mesh/{normals,weld,cleanup,topology,laplacian}.ts` | 单测（焊接/清理/法线/Laplacian） |
| MESH-004（减面） | `core/mesh/decimate.ts`、`workers/decimate.worker.ts` | 9 例单测 + `verify.mjs` 第 12 步（真实重建网格减半、BVH 重建、Worker 未降级） |
| MESH-005（前后对比） | `ui/panes/InspectorPanel.vue` | 简化后展示面数/顶点/耗时/体积变化，`verify.mjs` 断言对比行存在 |
| SHDR-001～004 | `engine/materials/` | 手动 + 截图 |
| DCM-001～002 | `io/medical/`、`core/imaging/volume.ts` | 单测（三种格式样本 → 维度/间距/坐标）+ 真实 CTA 手动导入 |
| DCM-003 | `core/imaging/{mpr,window}.ts`、`ui/imaging/` | 单测（方向自适应、VOI LUT）+ `scripts/verify.mjs` 方位字母与十字联动断言 |
| DCM-004 | `core/imaging/{marchingCubes,reconstruct}.ts` | 单测（球体闭合性/体积）+ verify（真实数据 > 5 万面、进模型树、可剖切） |
| PERF-001（FPS/draw calls/内存） | `engine/StatsCollector.ts`、`engine/render/RenderScheduler.ts`、`ui/panes/PerfPanel.vue` | verify 断言：静止时已渲染帧不增长、跳过帧增长；关闭按需渲染后跳过帧恒为 0 |
| PERF-002（长任务迁移） | `workers/decimate.worker.ts` | 减面在 Worker 内，`mode` 字段断言未降级 |
| PERF-003（基准报告） | `scripts/benchmark.mjs` → `benchmark/results.json` | 已实现：固定脚本 + 三轮中位数 + 环境信息 |
| PERF-004（对照实验） | `scripts/benchmark.mjs`、`engine/picking/PickBenchmark.ts`、`engine/perf/BlockingBenchmark.ts` | 已实现四组（按需渲染、LOD、暴力拾取 vs BVH、主线程 vs Worker） |
| EXPORT-001（网格导出） | `io/exporters/serialize.ts`、`ui/panes/ExportPanel.vue` | 单测 23 例 + verify 13 项：字节布局、往返一致性、位姿烘焙、真实浏览器下载事件 |
| PERF-005（泄漏回归） | `scripts/leak.mjs`、`app/leakHarness.ts`、`engine/perf/GlResourceProbe.ts` | 已实现：预热 1 轮 + 实测 10 轮（6 万面），三层计数（`info.memory` / GL 探针 / 场景对象与 DOM）逐轮回到基线，且峰值高于基线；`tests/glProbe.spec.ts` 8 例 + `tests/modelManager.spec.ts` 7 例；回归过程中修掉 2 处真实泄漏（stencil 计数网格持有已 dispose 几何、截面旧属性缓冲不释放） |

---

## 9. 风险与应对

| 风险 | 概率 | 影响 | 应对 |
| --- | --- | --- | --- |
| stencil 封口在某些封闭模型上出现穿透/闪烁 | 中 | 演示效果受损 | 封口 pass 只在平面脏时执行；备选方案为"双面渲染 + `clipShadows` 补偿"；最差降级为半透明填充并告知限制 |
| QEM 减面自研质量不达标 | 中 | 工期拖延 | 设定时间盒（2 天），超时降级 `SimplifyModifier` 并如实记录 |
| three-bvh-csg 在真实骨骼模型上失败 | 中高 | GEO-003 无法覆盖骨骼 | 严格输入校验 + 限制为标准体演示；准备 `manifold-3d` 作为备选并在文档说明取舍 |
| 大模型（100 万面）在低端设备卡死 | 中 | 演示翻车 | 超阈值时提示并自动降低像素比；提供"轻量样本"入口 |
| Worker 与主线程数据不一致（如减面后 BVH 未重建） | 中 | 交互错误 | `dataVersion` 贯穿几何/BVH/统计，版本不一致即抛错并重建 |
| 功能范围失控（想同时做 DICOM + CSG + WASM + WebGPU） | 高 | 核心版半成品 | 严格执行 M1→M5 出口，M6/M7 不作为发布前置 |

---

## 10. 开发排期

排期以"每个里程碑可独立演示"为原则，不做纵向半成品。

### M1 工程与渲染基线（已完成）

- [x] Vite + Vue3 + TS 工程、分层目录、样式 tokens
- [x] `Viewer` / `CameraRig` / `RenderLoop` 资源生命周期与 `dispose` 链路
- [x] STL / OBJ / PLY 官方 Loader 接入 + 程序化示例（立方体/球/圆柱/植入物/带缺陷网格）
- [x] 导入时焊接重复顶点（STL 三角形汤 → 共享拓扑），并记录合并数量
- [x] 模型统计（顶点/面/包围盒/尺寸/面积/体积/闭合性/开放边/非流形/退化/重复点）
- [x] 模型树：显隐、选中、透明度、位移/旋转、删除
- [x] 性能面板：FPS、1% low、draw calls、三角面、几何体/纹理计数、帧间隔
- [x] 单元测试（M1 时 28 例，现共 113 例：几何/网格 53 + 影像 26 + 减面 9 + 布尔/干涉 25 + 色带 14 + 曲率/厚度 11）
- [x] 无头浏览器验收脚本 `scripts/verify.mjs`（M1 时 15 项，现共 60 项，覆盖影像、减面、干涉/布尔与着色器/曲率）

**出口达成情况**：三类格式可加载；删除模型后几何体计数回落（13 → 4，剩余为网格辅助与注释几何）。

### M2 核心医疗交互（已完成，Worker 化待做）

- [x] 剖切平面（任意法向、偏移、启停、复位）
- [x] 截面线段提取 + 闭环串联 + 周长/面积
- [x] 剖面封口（轮廓三角化方案，见 5.2 方案 B）
- [x] BVH 加速拾取 + 两点测距 / 三点测角
- [x] 标记：新增、命名、删除、标签跟随
- [x] 视角复位 / fitToBox / 快捷轴对齐
- [ ] 截面计算迁入 Worker（百万面模型下主线程会掉帧）
- [ ] 截面封口改用耳切法，支持带孔/非凸截面

**出口**：100 mm 立方体测距误差 ≤ 0.1 mm；球体截面面积误差 ≤ 1%。

### M3 几何与网格算法（完成，Worker 化待做）

- [x] 干涉检测（bvhcast 精确判定 + 包含关系 + 干涉体积）——**高亮层未做**
- [x] 基础布尔（并集/差集/交集）+ 输入门禁 + 三步后处理（焊接 / T-junction / 退化清理）
- [x] 网格检查面板（开放边/非流形/退化/重复点/孤立点）
- [x] 焊接、退化清理、法线重算（面积/角度加权）——接入导入路径，未单独暴露面板
- [ ] Laplacian 平滑（Worker、边界锁定、增量计算）——算法已有，UI 未接线
- [x] QEM 减面（Worker、特征保护、进度、前后对比）
- [ ] 派生版本链 + 恢复原始（当前简化为原地替换，不可回退）

**出口**：所有处理非破坏式；失败不改变原模型。——**部分达成**：布尔运算是非破坏式的（新模型 + 输入隐藏），但减面仍直接替换几何且无撤销；干涉与布尔均已实现并接入 UI。

### M4 Shader 与性能（完成）

- [x] 医用着色器注入（伪彩 ColorRamp LUT + Fresnel 轮廓 + 双 pass 半透明）
- [x] 屏幕空间边缘提取（深度 + 法线 Sobel）
- [x] 截面填充 stencil 双 pass，与几何封口可切换
- [x] 曲率 / 厚度标量场 → 伪彩闭环（见 5.10）
- [x] 性能面板扩展（1% low、帧时间、draw call）
- [x] 按需渲染（`engine/render/RenderScheduler`）
- [x] LOD 档位（`core/mesh/lod.ts` + `ModelManager` 显示/拾取几何分离）
- [x] 性能基准脚本 + JSON 导出（`scripts/benchmark.mjs` → `benchmark/results.json`）
- [x] 对照实验四组：按需渲染 vs 每帧重画、LOD 关 vs 开、暴力拾取 vs BVH、主线程 vs Worker
- [x] 暴力拾取 vs BVH 拾取耗时对照（`core/geometry/bruteForceRaycast.ts` + `engine/picking/PickBenchmark.ts`）
- [x] 主线程 vs Worker 的 UI 阻塞时长对照（`core/perf/frameJank.ts` + `engine/perf/BlockingBenchmark.ts`，阈值相对基线、测量前固定渲染状态）
- [x] STL / OBJ / PLY 导出（位姿烘焙 + 全分辨率 + PLY 带标量场）
- [x] 10 次加载/卸载泄漏回归（`scripts/leak.mjs`：10 轮 × 6 万面，三层计数逐轮回到基线；回归过程中修掉 2 处真实泄漏，见 3.4）

**出口**：已达成——基准可复现（固定脚本 + 三轮中位数 + 环境信息），四组对照都有实测数字，泄漏回归有独立脚本与原始数据（`benchmark/leak-results.json`）。

### M5 发布

- [x] 在线 Demo（GitHub Pages 静态部署：`https://hesetiema.github.io/med3d-lab/`）
- [x] README（问题→方案→架构→算法→性能→限制）
- [x] 三篇算法说明（已沉淀在 `README.md` 第 5 节）
- [ ] 45–60 秒演示视频
- [x] 示例数据来源与许可说明（`public/data/SOURCES.md`）
- [x] 非临床声明固定展示

**出口**：PRD 第 15 章脚本可一次性走通。

### M6 医学影像（已完成）

- [x] DICOM 序列解析（Implicit/Explicit VR、Deflated LE、8/16 bit、Rescale、多帧、按 IPP 排序）
- [x] NIfTI-1/2（含 `.nii.gz`）与 MetaImage（含 zlib 压缩）解析，RAS→LPS 统一
- [x] `VolumeGeometry` + `assertOrthonormal`：拒绝剪切体数据，坐标系单点换算
- [x] MPR 三视图（轴位/冠状/矢状）+ 方位字母 + 十字联动 + 滚轮翻层
- [x] 窗宽窗位（DICOM 线性 VOI LUT）+ 5 组 CT 预设 + 自动窗（分位带）
- [x] Marching Cubes（索引化、角点退化修复、`step` 降采样、异步进度）
- [x] 自动阈值（Otsu / P99.4），真实数据一键出网格
- [x] 重建结果接入模型树（`source: 'imaging'`），复用剖切/测量/统计
- [x] 单元测试 26 例 + `verify.mjs` 第 8、9 步（真实 CTA 端到端）
- [x] 体渲染 / 传输函数（`engine/volume/VolumeRenderer.ts` + `core/imaging/transferFunction.ts`，四象限视图支持 DVR 梯度光照与 MIP）
- [ ] 任意斜面 MPR（oblique reslice）
- [ ] 有损压缩传输语法（JPEG / JPEG-LS / J2K，需 WASM 解码器）

**出口达成情况**：真实 CTA（250×250×113）解析后 MPR 解剖朝向正确；组织表面阈值重建 step=2 得 112 104 面、端到端 < 5 s，进模型树后可剖切出周长/面积，并可继续 QEM 减面到 56 052 面（1.1 s）。**注意**：等值面被体数据边界截断，结果不是闭合网格（开放边 1072），体积显示为"—"，这是数据边界效应而非算法缺陷。

### M7（不阻塞发布）

- [x] WebGPU / WGSL Compute Shader 加速实验（`gpu/webgpuSmooth.ts` + `core/mesh/adjacency.ts`，支持主线程 TS / Worker / WebGPU 三方耗时与顶点误差对照）
- [ ] 选 Laplacian 或布尔运算做 WASM（Manifold / libigl）对照，输出同输入 benchmark

---

## 11. 第三方依赖记录（PRD 7.4 要求）

| 库 | 版本 | 用途 | 限制 / 风险 |
| --- | --- | --- | --- |
| three | 0.187.x | 渲染基础 | 每 3 个月大版本，API 有破坏性变更，升级需回归 |
| three-mesh-bvh | 0.10.x | 拾取与空间查询加速 | 顶点变更后必须 `refit` 或重建 |
| three-bvh-csg | 0.0.19 | 布尔运算 | 0.x 版本 API 不稳定；要求闭合流形输入 |
| vue / pinia | 3.5 / 4.1 | UI 与状态 | - |
| vitest | 5.x | 单测 | - |

影像管线（M6）**没有新增运行时依赖**，几处刻意的替代：

| 常见选择 | 本项目做法 | 原因 |
| --- | --- | --- |
| `dicom-parser` / `dicomjs` | 自研 `io/medical/dicom.ts` | 需要 LPS 与 `VolumeGeometry` 的精确对接；第三方库只给 Dataset，坐标与排序仍要自己写，省下的代码不到一半 |
| `pako` / `fflate` | 浏览器原生 `DecompressionStream` | gzip/deflate 已是浏览器能力，省 ~50 KB |
| `nifti-reader-js` | 自研 `io/medical/nifti.ts` | 348/540 字节头解析不到 200 行，且能顺手统一 RAS→LPS |
| `itk-wasm` / vtk.js | 未采用 | 体积与主线程开销大（WASM 初始化 + 独立渲染管线），与"`core` 零渲染依赖"的分层冲突 |

所有库的使用原因、限制与替代方案必须在 README 中说明，禁止出现"调库完成"式描述。

---

## 12. 交付物清单

| 交付物 | 状态 | 位置 |
| --- | --- | --- |
| PRD | 完成 | `docs/prd.md` |
| 技术方案 | 完成 | `docs/tech-design.md` |
| 可运行工程 | 完成（M1 / M2 / M3 / M6） | 根目录 |
| 单元测试 | 完成（181 例） | `tests/` |
| 浏览器验收脚本 | 完成（94 项断言） | `scripts/verify.mjs` |
| 性能基准脚本 | 完成 | `scripts/benchmark.mjs` |
| 影像样本 | 完成（真实匿名 CTA） | `public/data/` + `public/data/SOURCES.md` |
| 在线 Demo | 待 M5 | - |
| 性能报告 | 完成（实测） | `benchmark/results.json` |
| 算法说明 | 待 M5 | `docs/algorithms/`（后补） |
