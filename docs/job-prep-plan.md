# 求职准备、社区对标与演进路线

> 依据：医疗器械行业「WebGL/Web3D 开发工程师」典型岗位 JD
> 对象：`Med3D Workbench` · 更新日期：2026-12-08
> 当前验证基线：**19 个测试文件 / 206 例单测**（纯算法层零 WebGL 依赖）+ **94 项无头浏览器断言** + **10 轮 GL 探针泄漏回归** + **生产构建通过**。

---

## 1. JD 逐条覆盖矩阵（代码与实测证据）

### 1.1 岗位职责 & 必备条件

| JD 要求 | 状态 | 核心实现（可指到的文件） | 验证 / 量化证据 |
| --- | --- | --- | --- |
| 医疗 3D 场景渲染与交互（CT/MRI 重建、器官/骨骼、植入物、手术器械） | ✅ | `core/imaging/`、`io/samples/procedural.ts`（含螺钉/克氏针/接骨板）、`Viewer.setTransformGizmo`（`TransformControls`） | 5 组真实 CT/CTA/MRI 样例 + 一键术前规划场景 |
| 动态剖切与剖切面计算 | ✅ | `ClippingController`、`core/geometry/section.ts`、`StencilCap` | 100 mm 立方体中心截面周长 400.00 mm / 面积 10000.00 mm²（解析解一致） |
| 空间测量与标记 | ✅ | `core/geometry/measure.ts`、`Picker`（SAH BVH）、`Annotations` | 测量存世界坐标不漂移；20 万面 BVH 拾取 8 µs vs 暴力 8263 µs（1001×） |
| 碰撞/干涉检测与网格布尔运算 | ✅ | `boolean/interference.ts`（`bvhcast` + 包含关系 + 干涉体积 + 穿透深度）、`boolean/csg.ts`（门禁 + 焊接 + T-junction 修复） | 两立方体交/差/并体积与解析解一致；20 mm 内嵌立方体 8 顶点穿透深度 = 40 mm |
| 曲率 / 厚度计算 | ✅ | `core/geometry/curvature.ts`（余切权 Laplacian + 角亏）、`thickness.ts`（中心优先 + 锥形兜底） | 球面 R50 曲率 H 误差 0.02%、K 误差 0.21%；空心球壁厚误差 < 3% |
| 实时拓扑修复、平滑、减面、格式转换 | ✅ | `repair.ts`（焊接/去退化/BFS 绕向统一/补洞）、`laplacian.ts`（Laplacian + Taubin 保体积）、`decimate.ts`（自写 QEM）、`io/loaders/` & `io/exporters/` | 缺陷立方体一键修复通过 CSG 校验；10 轮 Taubin 体积误差 < 2%；STL/OBJ/PLY 双向往返一致 |
| GLSL 自定义着色器（截面填充、伪彩、透明、边缘） | ✅ | `medicalShader.ts`（`onBeforeCompile` 伪彩 LUT + Fresnel）、`EdgePass.ts`（Sobel）、`StencilCap.ts`、`OitPass.ts`（Weighted Blended OIT） | 四类具名效果均支持独立开关与 draw call 对照 |
| 渲染性能、显存管理与大模型流畅交互 | ✅ | `RenderScheduler`（按需渲染）、`core/mesh/lod.ts`（显示/拾取分离）、4 个独立 Worker + 异步 BVH、`scripts/benchmark.mjs`、`scripts/leak.mjs` | 静止 5 s 少提交 89% 绘制；20 万面 Worker 减面 0 卡顿 vs 主线程冻结 2.16 s；10 轮三层计数回归基线 |

### 1.2 加分项覆盖

| JD 加分项 | 状态 | 说明 |
| --- | --- | --- |
| DICOM / MPR / 3D 体渲染 / 手术规划 | ✅ 强 | 自研 DICOM/NIfTI/MHA 解析统一 LPS 坐标；四象限工作区（三视图 MPR + **WebGL2 `sampler3D` 光线步进 3D 体渲染**，支持 DVR 梯度光照/MIP 与 4 组传输函数预设）+ Marching Cubes 重建 |
| WebGPU / Compute Shader 加速密集型几何计算 | ✅ 已落地 | `gpu/webgpuSmooth.ts`（纯 WGSL `@compute @workgroup_size(64)` ping-pong Taubin 平滑）+ `PerfPanel` 主线程 TS / Worker / WebGPU 三方耗时与顶点偏差对照 |
| WASM 与开源几何库（CGAL / libigl / Manifold / vtk.js） | ⚠️ 待补 | 影像管线参考 `vtk.js` 模块划分并做过选型对照；WASM 精确布尔/几何实验排在 P3 |

---

## 2. 社区成熟库横向对标与剩余演进路线

对标对象：**OHIF Viewer、Cornerstone3D、vtk.js / VolView、NiiVue、ami.js、Surf Ice、volumesh、SuboptimalEng/volume-rendering**。

### 2.1 与社区标杆库的核心差距
1. **临床 DICOM 协议与流式体数据**（vs OHIF / Cornerstone3D）：缺 JPEG / JPEG-LS / JPEG2000 / HTJ2K 压缩传输语法（需 OpenJPEG/CharLS WASM 解码器）、DICOMweb 流式加载与 DICOM-SEG 3D Labelmap 分割掩膜叠加。
2. **高级 MPR 与 2D 测量**（vs 3D Slicer / Cornerstone3D）：缺沿 3D 剖切面联动的任意斜面重采样（Oblique Reslice）、曲面重建（CPR）及 MPR 切片上的 2D ROI 面积/HU 统计。
3. **表面可视化与工程闭环**（vs Surf Ice / NiiVue / volumesh）：单模型同时仅激活 1 个标量场、缺 SSAO/曲率 AO；复杂大孔洞补洞仍为质心扇形（进阶需 Advancing Front）；几何修改尚无 Undo/Redo 栈。

### 2.2 2026 年 WebGPU / WGSL 渐进增强策略
- **原则**：Compute 优先 + 双后端渐进增强（WebGPU 优先、WebGL2 兜底），不盲目删除成熟 GLSL 渲染链路。
- **已落地**：WGSL Compute Shader 版 Taubin/Laplacian 平滑（`src/gpu/webgpuSmooth.ts` + CSR 邻接表 `src/core/mesh/adjacency.ts`）。
- **后续方向**：GPU Marching Cubes（实时拖动阈值 60 FPS 重建）、Three.js TSL 统一材质（一份节点代码同时编译 WGSL 与 GLSL）。

### 2.3 剩余待办清单（按优先级）

| 优先级 | 任务 | 说明 |
| --- | --- | --- |
| **P0（交付收口）** | 录制 45–60 秒端到端演示视频 | 按 `docs/prd.md` 第 15 节脚本录制（首页一键术前规划 → 剖切与干涉 → 真实 CTA 四象限 MPR/3D 体渲染 → 重建与导出），附在 README 与简历旁 |
| **P1（基准与验证）** | 真实独显基准 + `verify.mjs` 断言补全 | 在独立显卡桌面端补跑 `benchmark.mjs` 与 `leak.mjs` 对照 SwiftShader 数据；为拓扑自动修复、Taubin、Gizmo、OIT、3D 体渲染补齐端到端断言 |
| **P2（能力补齐）** | 斜面 MPR（Oblique Reslice）+ 撤销栈 + `InstancedMesh` | 3D 剖切面联动斜切 MPR；几何操作 Undo/Redo 栈；多螺钉/多器械 `InstancedMesh` 批处理 |
| **P3（底层实验）** | Manifold WASM 布尔对照 + TSL 双后端迁移 | 引入精确谓词 WASM 解决极端共面布尔；`medicalShader` 迁至 TSL 兼容 `WebGPURenderer` |

---

## 3. 简历核心条目（问题—方法—验证—数字）

- **Med3D Workbench · Web 端医疗三维交互与手术规划平台**｜Vue 3 + TypeScript + Three.js + WebGPU（WGSL）
  - **医学影像管线**：自研 DICOM / NIfTI / MetaImage 解析器，将 LPS / RAS / TransformMatrix 统一收敛到单点换算；实现四象限影像工作区（三视图 MPR 十字联动 + WebGL2 `sampler3D` 光线步进 3D 体渲染/MIP）与 Worker 异步 Marching Cubes 重建，内置 5 组真实 CT/CTA/MRI 公开样例。
  - **三维几何内核**：实现 QEM 边折叠减面（三重流形守卫 + 惰性删除堆）、余切权曲率与锥形测厚、闭合截面提取与几何/Stencil 双封口、基于 `bvhcast` + CSG + T-junction 修复的实时干涉/穿透深度分析与实体切割，以及 BFS 绕向统一 + 补洞 + Taubin 保体积平滑；206 例纯 Node 单测对着解析解验证。
  - **渲染与异构计算优化**：实现按需渲染（静止 5 s 少提交 89% 绘制）、显示/拾取分离的 LOD、Weighted Blended OIT 多透明体混合、全链路 Worker 化 + 异步 SAH BVH，以及纯 WGSL Compute Shader 版 Taubin 平滑（附主线程/Worker/WebGPU 三方耗时与误差对照）；建立三层计数 10 轮加载/卸载泄漏回归，定位并修复 2 处真实 WebGL 资源泄漏。

---

## 4. 面试高频追问骨架

| 追问 | 回答要点（对应项目实证） |
| --- | --- |
| **50 万面模型卡顿怎么优化？** | 先基准定位瓶颈（解析 / BVH / 渲染 / 拾取）→ 全链路 Worker + 异步 BVH 消阻塞 + 按需渲染 + 显示/拾取分离 LOD + WGSL Compute 加速密集迭代；实测数据见 `benchmark/results.json`。 |
| **怎么证明没有显存泄漏？** | 仅看 `renderer.info.memory` 不够，增加 WebGL `create*/delete*` 驱动探针 + 场景/DOM 计数三层回归（`npm run leak` → `benchmark/leak-results.json`），每轮断言「峰值高于基线且卸载回基线」，抓出 stencil 计数网格"删了又活"与旧属性缓冲未释放两处真泄漏。 |
| **布尔切割与干涉检测的坑？** | ① 非闭合输入（如 MC 边界截断）需闭合性门禁拦截，不能静默算错；② CSG 输出必须做「焊接 + T-junction 修复 + 去退化」才水密；③ 表面不相交不等于无干涉，必须补齐奇偶法包含判定与穿透深度。 |
| **LOD 与按需渲染有什么细节坑？** | ① LOD 只能减显示几何，拾取/测量/截面/导出必须走全分辨率；② 伪彩标量激活时自动暂停 LOD；③ 按需渲染 `invalidate` 给 2 帧预算，空闲发 `idle` 快照不把 FPS 清零。 |
| **主动可讲的 4 个真实踩坑** | ① MPR 方向写死导致上下颠倒而方位字母自洽 → 改为 `signTowards` 由数据推导；② Marching Cubes 整数 HU 恰等于阈值导致极点撕裂 → 角点收敛；③ OBJLoader 产出非索引几何导致跳过焊接、拓扑全废 → 强制焊接；④ 射线穿共享边导致奇偶法重复计数 → 按距离去重。 |
