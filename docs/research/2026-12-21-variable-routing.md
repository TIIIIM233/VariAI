# VariAI 布线调研：不同变量分道，同一变量允许共线

2026-12-21 · Windows x64 交付版对应源码 `local-embedded-vars` / `93e7466` · 仅调研，未改布线行为。

**建议保留现有前端路由器，改为按变量分配线路。** 同一变量的分支可以重走自己的路径；其他变量不能占用这段路径，哪怕只占 1 像素。Python 有可借鉴的库，但查到的选项都需要另加这条业务规则。当前最值得借鉴的是多端布线中的“一张网一棵树”，而不是继续增大重叠罚分。

## 1. 先看实际问题

[合成注意力图](../../tests/bench/flow-scene.mjs#L30-L55)有 53 条连接。保持拓扑不变，分别用自动布局和固定坐标，调用[精算入口](../../src/vari_ai/app/static/routing.mjs#L603-L627)，不传额外文本框。结果如下（长度以画布坐标计）：

| 布局 | 异变量重合的连接对 | 异变量共线总长 | 最长单段 | 同变量共线的连接对 | 同变量共线总长（允许） |
|---|---:|---:|---:|---:|---:|
| 自动 | 5 | 57 px | 16 px | 17 | 164 px |
| 固定坐标 | 16 | 202.5 px | 23 px | 17 | 251 px |

例如自动布局中 `ego_init` 和 `ego_active_valid` 去往 `time_branch` 的不同输入，在 x=622、y=158…174 共线 16 px。固定布局的 `event_tokens` 与 `other_map` 在 x=820、y=407…430 共线 23 px。它们不是同一变量的分支，用户可能把两条信号看成一条。

**统计口径。** 取[两种布局](../../tests/bench/flow-scene.mjs#L281-L289)，对每对不同连接，按当前层变量名分组。先用[线段求交](../../tests/bench/flow-scene.mjs#L88-L106)逐段检查直线；再独立解析[生成的 SVG 路径](../../src/vari_ai/app/static/routing.mjs#L2217-L2229)，将水平、垂直段按方向和固定坐标分桶，累加 `max(0, min(endA,endB) - max(startA,startB))`。两次计数和总长一致。三条线重合按三对累计，不是去重后的画布长度。仅算正长度直段，不算单点交叉、线宽擦碰、曲线重合或手动样式，因而不能当作全部视觉冲突。未读取用户模型或运行桌面程序。

## 2. 为什么精算后仍会共线

- **有变量信息，却没有按变量分道。** [生成连接](../../src/vari_ai/app/static/routing.mjs#L224-L249)时已经带了变量；[逐边选路](../../src/vari_ai/app/static/routing.mjs#L1757-L1769)时，冲突评分只拿几何和已规划路线。[端点相距不足 0.5 px](../../src/vari_ai/app/static/routing.mjs#L1644-L1654)便触发[共享点附近 16 px 豁免](../../src/vari_ai/app/static/routing.mjs#L1514-L1520)。同变量在远端共线仍可能受罚，异变量端点恰好重合也可能获豁免。
- **冲突是代价，不是禁令。** [旧设计](../superpowers/specs/2026-12-20-flow-routing-design.md#L5-L8)要求尽量减少共线。部分候选受[两倍本地得分的绕行预算](../../src/vari_ai/app/static/routing.mjs#L1831-L1851)限制，[兜底选择](../../src/vari_ai/app/static/routing.mjs#L1938-L1963)仍允许带冲突的路径胜出。
- **短重合不进修复队列。** [分道参数](../../src/vari_ai/app/static/routing.mjs#L321-L336)限制 32 次移动、80 次尝试；[收集条件](../../src/vari_ai/app/static/routing.mjs#L394-L410)跳过长度 ≤26 px 的段。本次最终结果中的所有异变量重合直段都短于这个门槛。把阈值降到零仍有顺序、候选和预算问题。
- **现有测试没有要求零重合。** [稠密图测试](../../tests/js/routing-separated.test.mjs#L27-L51)检查最长重合低于 120 px；[旧指标](../../tests/bench/flow-scene.mjs#L219-L230)只豁免端点处的短重合，会把同变量长共线也算进去。不能直接把这个指标设为零。
- **不能只修精算入口。** [后台可用且达到 64 条边](../../src/vari_ai/app/static/routing.mjs#L768-L778)时可能先画[低成本预览](../../src/vari_ai/app/static/routing.mjs#L717-L724)，[Worker](../../src/vari_ai/app/static/route-worker.mjs#L9-L14)仍调用同一个精算器。另有[超过 12 条边的子图缩略路由](../../src/vari_ai/app/static/subgraph-preview.mjs#L21-L25)、[手工样式覆盖](../../src/vari_ai/app/static/edge-ui.mjs#L523-L540)。[跨线桥](../../src/vari_ai/app/static/edge-bridges.mjs#L267-L275)处理的是点交叉，不会分开共线。

## 3. Python 及其他开源项目能借鉴什么

| 候选 | 一手资料与能力 | 对 VariAI 的判断 |
|---|---|---|
| Python · pyorthogonalrouting | [作者实现](https://github.com/hasii2011/py-orthogonal-routing/blob/87f61a332dff0a7ca5b8375dc94bc997e3bd3349/src/pyorthogonalrouting/OrthogonalConnector.py#L46-L144)从 A、B 两端建网格，传入的障碍为两端膨胀矩形；[选项](https://github.com/hasii2011/py-orthogonal-routing/blob/87f61a332dff0a7ca5b8375dc94bc997e3bd3349/src/pyorthogonalrouting/OrthogonalConnectorOptions.py#L12-L18)含端点、边距和范围。 | 可参考单条直角线的生成，不适合直接处理整张图的变量独占。[PyPI 发布元数据](https://pypi.org/pypi/pyorthogonalrouting/json)的 2.0.2 标注 AGPL-1.0-or-later，引入或移植代码前应核对许可证。 |
| Python · NetworkX | [A* 文档](https://networkx.org/documentation/stable/reference/algorithms/generated/networkx.algorithms.shortest_paths.astar.astar_path.html)允许权重函数返回 `None` 隐藏一条边。 | 适合做小图对照实验。把异变量占用的通道设为不可走，同变量可重用。仍需自己建图、处理多端分支和重布，不是成品画布路由器。 |
| Python · gdsfactory | [成束路由文档](https://github.com/gdsfactory/gdsfactory/blob/main/docs/api_routing.md)描述两组端口间的布线与间距参数（由 Context7 文档片段核对）。 | 可借鉴同侧密集端口按序分道；两组端口配对与一个变量连接多个端口不是同一问题。 |
| C++ · libavoid，有 Python 绑定路径 | [项目说明](https://github.com/mjwybrow/adaptagrams)记录 SWIG 生成绑定和 Python 使用经验；[参数文档](https://www.adaptagrams.org/documentation/namespaceAvoid.html)提供正交避障、共享端点路径调整、超边改善、分道间距。`fixedSharedPathPenalty` 针对已有线路中不可移动部分的共线施加罚分。 | 最值得参考的交互式路由器。共享端点不等于共享变量，罚分不等于禁止。未验证 Windows 可直接安装的 Python 轮子。原库 LGPL 2.1 或更高版本。 |
| 浏览器 · libavoid-js | [移植项目](https://github.com/aksem/libavoid-js)把 libavoid 编译到 WebAssembly，并列出 Worker 集成案例。 | 若比较替代引擎，优先在现有 Worker 内做对照；须验证离线资源加载、API 覆盖和时延，不假定完整暴露 C++ 能力。 |
| ELK Layered / Graphviz | [ELK 分层布局](https://eclipse.dev/elk/reference/algorithms/org-eclipse-elk-layered.html)支持正交端口约束；[Merge Edges](https://eclipse.dev/elk/reference/options/org-eclipse-elk-layered-mergeEdges.html)针对无显式端口的边共享进出点。[Graphviz 正交模式](https://graphviz.org/docs/attrs/splines/)明确说明不处理端口。 | 前者可供自动排版参考，后者不适合当前精确端口要求；不能靠开关表达变量独占。 |

**最贴近需求的思路来自多端网络布线。** [VPR 的 RouteTree 文档](https://docs.verilogtorouting.org/en/latest/api/vpr/route_tree/)描述每个网络一棵路由树，并依据全局占用裁剪拥塞分支、保留合法部分。这里借用组织方式，不把物理芯片约束照搬到画布。

## 4. 建议的规则与取舍（尚未实现）

1. **按变量而非端口分组。** 一个画面内按变量名分网；缓存跨画面时加入视图路径，跨层解析同名变量要看实际声明作用域。[近层声明会遮蔽外层](../../src/vari_ai/app/static/doc.mjs#L34-L47)。同一模块的不同输入不算同网。保留[每条逻辑连接的键](../../src/vari_ai/app/static/edge-edit.mjs#L23-L26)以便选择、删除和撤销。
2. **同网允许共线，不强迫绕远合并。** 比如 `x → A、B、C` 可以共用一段主干，在分叉处画实点；共用段只画一次，选中时高亮各支路。不同变量在同一走廊用平行车道，不能共享任何正长度区间，方向相反也不行。把狭窄平行缝按线宽和可见留白另测，避免数学上不共线、视觉上仍粘连。
3. **先占道再寻路。** 在[已有网格 A*](../../src/vari_ai/app/static/routing.mjs#L1177-L1187)上按方向、固定坐标和投影区间登记占用，切分部分重合的长边；同网可复用，异网禁走。允许正交单点穿越时，两条线可共享交叉位置，但不能共享轨道；交点不画连接点，必要时画桥。若连交叉也禁止，单层固定布局不一定存在解。
4. **局部重布，不默默降级。** 先保留手动路径和固定端口，重排拥挤通道内的少量网络，必要时扩宽搜索范围。自动布局可申请增加列间距；固定布局不擅自移动节点。遇到手动路径互相冲突、强制引线重合或搜索预算耗尽时标明冲突变量和位置，区分“约束矛盾”与“本轮未找到路”，不藏线、不把重合结果当成功。
5. **在最终绘制前验收。** 对分道、圆角、手动折点和[绘制坐标取整](../../src/vari_ai/app/static/routing.mjs#L2568-L2570)后的几何再验；曲线不能只靠稀疏采样证明无重合。若预览也必须零重合，应复用仍然有效的已验路径或只显示待计算状态，避免短暂显示错误连接。

**验收建议：** 上述两组 53 线样本的异变量共线对数和长度都必须为 0；同变量长主干、不足 1 px 的局部重合、同模块不同端口、反向共线、交叉点、同名遮蔽、手动折点、密集窄缝和预览切换都要有单独样例。同时记录未布通数、端口准确性、穿节点、交叉数、绕行长度与拖动延迟，避免靠漏画或绕整张图达到零重合。

资料边界：以上是源码与文档调研，非第三方引擎性能实测。Context7 对部分项目请求失败，改查项目官网、发布元数据与作者源码；未验证第三方库在现有便携版中的安装和运行。
