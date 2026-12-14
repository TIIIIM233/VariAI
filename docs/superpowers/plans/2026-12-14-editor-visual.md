# 编辑器外观整理 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不改模型、服务端与既有交互的前提下，把本地网页编辑器整理成紧凑、专业的界面：保存突出、右栏分组、画布留白与网格、连线不压字、示例图视觉居中。

**Architecture:** 只动 `src/vari_ai/app/static/`：`layout.mjs` 调整留白与半列落点（保持纯函数与返回结构）；`index.html` 重组工具栏与属性分组；`style.css` 负责网格、居中、层级、面板与状态；`app.mjs` 调整标签/连线渲染与居中留白。拖线与端口命中继续使用 `getScreenCTM`，不改坐标口径。新增几何断言进入 `tests/js/layout.test.mjs`；渲染后的几何与交互用一次浏览器整体验收核对。

**Tech Stack:** 原生 HTML/CSS/SVG/ES modules（无构建、无 npm）；Node `node:test`；Python 标准库 `unittest`；浏览器验收用本机 Playwright + 系统 Edge（一次性脚本，不入库）。

**Spec:** `docs/superpowers/specs/2026-12-14-editor-visual-design.md`

## Global Constraints

- 只改 `src/vari_ai/app/static/{index.html,style.css,app.mjs,layout.mjs}` 与 `tests/js/layout.test.mjs`；不改 `doc.mjs`、`paths.mjs`、服务端、`examples/model.json`、`README.md`。
- 保留中文、原生离线、无构建、无新依赖；不引入网络字体、图标库，不把 Playwright 或验收脚本入库。
- 保留全部现有元素 id、快捷键（Esc / Delete / Ctrl/Cmd+S）、事件与操作（点击/拖线/右键移除端口/双击子图）；保留浅/深配色与现有 token 值；可新增从现有中性色派生的 token（如 `--grid`）。
- 保留图元尺寸与选择器：变量 24×24/r12、模块 160×64、子图 180×96、端口 r6、追加 `+` r7、行距 120；`.node`、`.variable`、`.port`、`.edge`、`.node-label`、`.variable-name`、`.variable-shape`、`.drag-edge` 及现有 `data-*` 可新增不可替换；`.drag-edge` 保持 `line` 的 `x2`/`y2` 用户坐标语义。
- 既有测试不修改断言、不删除；示例布局不超过 840×640，能放入 1280×820 下 `#canvas` 的可用区。
- 下列数值是验收下限，不是视觉配方：具体间距、标签方位、直连/曲线/折线、颜色层次由实现者定，但须同时通过 JS 几何测试与浏览器整体验收。

## Review Focus

1. **居中后的拖线与端口命中**：SVG 被居中/加留白后，拖动预览仍精确跟随指针，落点在端口热点上能完成连线，点击变量再点端口也能连线；偏移会让线接错端口或拖不动。
2. **图大于画布**：图或节点增多超过可用区时，居中不能变成负偏移或裁切；左、上内容仍可达，`#canvas` 能滚动。
3. **深色模式**：网格、面板、输入、保存主按钮、选中/悬停/焦点在 `prefers-color-scheme: dark` 下仍清楚；不得出现硬编码浅底深字或看不见的网格。
4. **保存与忙碌状态**：连线的未保存修改出现时 `#dirty` 紧邻保存且可见；保存中 `#save` 禁用并显示保存态；完成后显示 `Saved at HH:MM`；错误条目在右栏内换行、不溢出。
5. **空状态与隐藏表单**：未选中变量时 `#variable-form` 隐藏且不留下空卡片；无模块字段时 `#field-list` 不占位；空错误列表不占位；选中/取消选中时右栏不抖动。

---

## File Structure

```
src/vari_ai/app/static/
├── index.html   # 工具栏：breadcrumb | 编辑控件 | .toolbar-primary；属性面板：3 个 .inspector-group
├── style.css    # 网格、居中、紧凑工具栏/面板、文字层级、交互状态、浅深色
├── app.mjs      # 变量标签/连线渲染、SVG 居中留白；交互逻辑不动
└── layout.mjs   # 留白常量与半列居中；返回结构与尺寸不变
tests/js/layout.test.mjs  # 追加留白/适配几何断言（旧断言不动）
```

---

### Task 1: 编辑器视觉整理（单任务整体交付）

**Files:**
- Modify: `src/vari_ai/app/static/index.html`、`src/vari_ai/app/static/style.css`、`src/vari_ai/app/static/app.mjs`、`src/vari_ai/app/static/layout.mjs`
- Test: `tests/js/layout.test.mjs`（只追加）

**Interfaces:**
- Consumes: `layoutScope(doc, path) -> {width, height, modules, variables, edges}`（签名与字段不变）；现有 DOM id、事件与快捷键；`#canvas` 与 `getScreenCTM` 坐标口径。
- Produces: 布局断言——示例 `scaled` 盒距 `scale`/`join` ≥40px、所有盒对空隙 ≥24px、示例布局 ≤840×640；DOM 钩子——`.toolbar-primary`（含 `#busy`、`#dirty`、`#save`）、三个 `.inspector-group[data-group="variables|nodes|scope"]`；`#canvas` 只用 CSS 背景做网格。

- [ ] **Step 1: 写失败的几何回归测试**

在 `tests/js/layout.test.mjs` 顶部补 `import { readFileSync } from "node:fs";`，文件末尾追加：

```js
const EXAMPLE = JSON.parse(
  readFileSync(new URL("../../examples/model.json", import.meta.url), "utf8"),
);
const SCALED_SIZE = 24;
const MIN_CLEARANCE = 24;

function clearance(a, b) {
  const dx = Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w));
  const dy = Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h));
  return Math.max(dx, dy);
}

function boxesOf(layout) {
  return [
    ...layout.modules,
    ...layout.variables.map((v) => ({
      name: v.name, x: v.x, y: v.y, w: SCALED_SIZE, h: SCALED_SIZE,
    })),
  ];
}

function assertClearance(layout, min) {
  const boxes = boxesOf(layout);
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const gap = clearance(boxes[i], boxes[j]);
      assert.ok(gap >= min, `${boxes[i].name} 与 ${boxes[j].name} 间距 ${gap} < ${min}`);
    }
  }
}

test("示例图给 scaled 与 join 留出标签空间", () => {
  const layout = layoutScope(EXAMPLE, []);
  const scale = layout.modules.find((m) => m.name === "scale");
  const join = layout.modules.find((m) => m.name === "join");
  const scaled = layout.variables.find((v) => v.name === "scaled");
  assert.ok(scaled.x - (scale.x + scale.w) >= 40, "scaled 离写入模块太近");
  assert.ok(join.x - (scaled.x + SCALED_SIZE) >= 40, "scaled 离读取模块太近");
  assertClearance(layout, MIN_CLEARANCE);
  // 示例布局要放进 1280×820 下 #canvas 的可用区（约 960×773）。
  assert.ok(layout.width <= 840 && layout.height <= 640, "示例图超出画布可用区");
});

test("嵌套与环状布局也保持盒间空隙", () => {
  const nested = emptyDoc();
  addVariable(nested, [], "x", { dtype: "float32" });
  addVariable(nested, [], "y", { dtype: "float32" });
  addSubgraph(nested, [], "block");
  addVariable(nested, ["block"], "inner", { dtype: "float32" });
  addModule(nested, [], "scale", "scale", ["x", "x"], ["y"], {});
  addModule(nested, ["block"], "inner_sum", "add", ["inner", "x"], ["y"], {});
  assertClearance(layoutScope(nested, []), MIN_CLEARANCE);
  assertClearance(layoutScope(nested, ["block"]), MIN_CLEARANCE);

  const cyclic = emptyDoc();
  addVariable(cyclic, [], "p", { dtype: "float32" });
  addVariable(cyclic, [], "q", { dtype: "float32" });
  addModule(cyclic, [], "m1", "op", ["q"], ["p"], {});
  addModule(cyclic, [], "m2", "op", ["p"], ["q"], {});
  assertClearance(layoutScope(cyclic, []), MIN_CLEARANCE);
});
```

- [ ] **Step 2: 跑 JS 测试确认新断言失败**

Run: `node --test tests/js/doc.test.mjs tests/js/layout.test.mjs tests/js/paths.test.mjs`
Expected: 原有 25 项通过；新增 2 项失败，报 `scaled 离写入模块太近`（当前 28 < 40）。

- [ ] **Step 3: 调整 `layout.mjs` 留白**

保持 `layoutScope` 签名、返回结构、列/行语义（同列按名排序、写者深度决定列）与尺寸常量不变；把半列变量放在写入列右侧与下一列之间并居中，使其两侧都给标签留空间。建议从 `COLUMN_GAP = 300`、`ORIGIN = 32` 起步，并更新文件头与 `laneX` 注释（不再写“固定 inset 8”）。注意宽 180 的子图也要留位；`ROW_GAP` 保持 120。若旧断言 `block.y == y.y` 被破坏，说明行位被改动，应回到只调列距/落点。

Run: `node --test tests/js/doc.test.mjs tests/js/layout.test.mjs tests/js/paths.test.mjs`
Expected: 27 项全部通过（原 25 + 新 2）。

- [ ] **Step 4: 重组 `index.html`（工具栏与属性分组）**

保持所有现有 id、文案含义与禁用/隐藏初始状态；只新增下列包装与类名（字段、按钮、legend 内容除注明外不变）：

```html
<header id="toolbar">
  <nav id="breadcrumb" aria-label="作用域">top</nav>
  <div class="toolbar-controls">…op-picker / add-node / remove-node / solve-toggle…</div>
  <div class="toolbar-primary">
    <span id="busy" class="busy" aria-live="polite" hidden></span>
    <span id="dirty" class="dirty" aria-live="polite" hidden></span>
    <button id="save" type="button" title="保存到模型文件 (Ctrl+S)" disabled>保存</button>
  </div>
</header>
...
<aside id="inspector" aria-label="属性面板">
  <div id="error-list" class="error-list">…</div>
  <section class="inspector-group" data-group="variables">
    <h2 class="group-title">变量</h2>
    <form id="variable-create" class="panel">…legend 保留「新建变量」…</form>
    <form id="variable-form" class="panel" hidden>…legend 改为「选中变量」…</form>
  </section>
  <section class="inspector-group" data-group="nodes">
    <h2 class="group-title">节点</h2>
    <form id="module-form" class="panel">…legend 保留「模块」…</form>
  </section>
  <section class="inspector-group" data-group="scope">
    <h2 class="group-title">作用域</h2>
    <form id="subgraph-form" class="panel">…legend 保留「子图」…</form>
  </section>
</aside>
```

`app.mjs` 的 `getElementById` 取元素与事件绑定保持原样；`#variable-form` 的 `hidden` 初始属性与切换逻辑不动。

- [ ] **Step 5: 重写 `style.css` 的布局与外观**

以设计文档为目标，至少落实：
- 保留 `:root` 与深色 media query 现有 token 值；可新增 `--grid`（低对比中性色，浅/深各一），不改已有色值。
- 工具栏：单行紧凑（约 45–52px，≤56px）；`.toolbar-primary` 靠右（如 `margin-left:auto`），`#save` 用 `--accent` 实心主按钮（悬停/聚焦/禁用态），头部其它按钮不用 accent 实心；删除节点用 `--error-border`/`--error-text` 类危险色描边或文字；`#dirty` 紧邻 `#save`，三种状态颜色沿用 `--warning`/`--ok`/`--muted`。
- 画布：`#canvas` 加 CSS 网格背景（`background-image`，低对比，不加 DOM）；用 `display:flex`/grid + `svg { margin:auto; flex:none }` 或等价方式让 SVG 居中且内容超出时可滚动（不能用负偏移把左上裁掉）。
- 属性面板：宽 320px（300–340 内）；`.inspector-group` 统一面板外观、标题与间距（8px 节奏），组内表单不再各自成为浮起卡片；浅色输入用 `--bg` 白底、面板用 `--canvas-bg`，深色保持现有输入/面板层次；字段标签 12px/600，组标题 13–14px/600；变量选中面板用左侧强调条或标题色；`#variable-form[hidden]`/`#field-list:empty`/`.errors:empty` 不占位；长错误保留 `overflow-wrap:anywhere`，右栏不横向溢出。
- 图元与状态：保留系统字体栈；节点框/变量圆/端口/连线/拖线/选中/悬停/聚焦/禁用样式清楚克制；选中仍用 `--accent`；端口热点绘制在标签之上（`pointer-events` 不被标签挡住）；不加重阴影/渐变/装饰图标。

- [ ] **Step 6: 调整 `app.mjs` 的渲染几何（标签、连线、居中留白）**

只动渲染函数与常量，不动 `saveModel`/`wireVariable`/端口事件/快捷键/布局调用逻辑：
- `variableNode`：按设计留出标签与圆的间距；若选择侧放/上放标签，仍保留 `.variable-name`/`.variable-shape` 类名与文字；标签不挡端口。
- `edgeLines`/`edgeEl`：端点继续落在端口中心与变量圆周（可复用 `pointOnCircle` 等现有几何）；需要时把 `<line>` 改为 `<path>`（保留 `class="edge"` 与 CSS）；为避开文字外接框和非端点节点/变量，使用带水平切线的三次贝塞尔或折线绕行；拖线预览 `startWireDrag`/`onWireDragMove` 仍用 `.drag-edge` 的 `x2`/`y2`，不改 `svgPoint`。
- 居中留白：按实际图元与文字外接框对称留白（例如渲染完成后用 `svg.getBBox()` 设 `viewBox` 与宽高，或等价计算），不要依赖旧的不对称 `LABEL_PAD_RIGHT = 72`；保证图小居中、图大不裁切。
- `moduleNode` 可微调标签字号/颜色，但保留 `data-kind`/`data-name`、点击/双击与 `.node-label` 文本；端口与追加 `+` 的大小/位置/类名保持不变。
- 更新 `app.mjs` 文件头注释中关于标签位置/连线的描述。

- [ ] **Step 7: 跑全量既有测试**

Run:
```powershell
node --test tests/js/doc.test.mjs tests/js/layout.test.mjs tests/js/paths.test.mjs
$env:PYTHONPATH='src'; python -m unittest discover -s tests -q
```
Expected: JS 27 项通过；Python 167 项通过（`test_app_static.py` 对 id/行为的契约全部保持，不需修改）。

- [ ] **Step 8: 一次浏览器整体验收（浅色 + 深色 + 截图）**

环境：本机 `C:/ProgramData/miniconda3/python.exe` 的 Playwright 驱动系统 Edge（`chromium.launch(channel="msedge")`）；一次性脚本，不入库、不加依赖。用 `examples/model.json` 的临时副本起 `create_server(temp, port=0)`，不开主工作树服务。截图存 `%TEMP%/variai-visual-accept-light.png` 与 `-dark.png`，与 `%TEMP%/variai-default.png` 对照。同一轮脚本核对下表（第 1–8、10 项在 1280×820 浅色下；第 9 项含深色；第 10 项缩视口）：

| # | 检查 | 通过标准 |
| --- | --- | --- |
| 1 | 基础 | 无 `pageerror`/console error；`.node`=2、`.variable`=4、`.edge`=6、`.port`=10；`#errors` 为空且高度 0；`#save` 可用；初始 `#variable-form` 隐藏 |
| 2 | 居中 | 节点框+变量圆+全部文字的外接框中心与 `#canvas` 内容区（去 padding）中心偏差：x、y 均 ≤12px |
| 3 | 标签留白 | 每个 `.node-label` 在自身 rect 内、四边 ≥6px；变量文字（name/shape）与任何节点框、端口圆、变量圆、其它变量文字不重叠且间距 ≥4px；`scaled` 的 name+shape 对 `join` rect 及 `join` 两个 input 端口 ≥8px；不同变量/节点文字互不重叠 |
| 4 | 连线 | 每条 `.edge` 按 `getTotalLength()` 每 2px 采样并换算到 client（`getScreenCTM`）：不落入任何文字外接框；不落入非端点节点 rect（端点模块由该端所接端口判定）与非端点变量圆（端点变量由端点在圆周上判定）；一端在端口圆心 ≤1.5px，另一端在变量圆周（`|dist-12| ≤1.5px`） |
| 5 | 端口命中 | 每个 `.port` 圆心 `elementFromPoint` 命中该 port（或其 `<title>`/`+` 子元素）；变量圆心命中变量；网格/连线/标签不抢事件 |
| 6 | 拖线坐标 | 从 `x` 圆心拖到画布内任一点：`.drag-edge` 的 `x2/y2` 经 `getScreenCTM` 换算后与指针偏差 ≤2px；Esc 后无 `.drag-edge` 且无 PUT |
| 7 | 连线与保存 | 点击变量 `x` 再点 `scale` 第 2 个输入端口（`data-port-module="scale" data-port-kind="inputs" data-port-index="1"`）：PUT 200/ok，端口 title 含 `x`；再从 `x` 圆心拖到 `join` 追加输入（`data-port-module="join" data-port-kind="inputs" data-port-index="2" data-port-append="true"`）：PUT 200/ok，`.port` 变为 11、新端口 title 含 `x`；`#dirty` 可见且 `data-state="unsaved"`，与 `#save` 间距 ≤24px；点 `#save`：POST 200，`#dirty` 为 `saved` 且文本以 `Saved at` 开头，`#errors` 为空 |
| 8 | 空/错误态 | 新开页面（或在行 7 前）无选变量：`#variable-form` 隐藏；无选中时点任一端口出现短错误并换行、`#inspector.scrollWidth <= clientWidth+1`；点变量 `x` 后 `#variable-form` 可见且 `#var-name` 为 `x`；再把 `gain` 拖到 `join` 第 1 个输入端口：PUT 400、错误条目带路径并换行、右栏仍无横向溢出、`.edge` 仍为 6 |
| 9 | 工具栏/面板/主题 | 头部高 40–56px 且不换行；`#save` 是头部最右控件、背景等于当前主题 `--accent`、是头部唯一实心强调按钮；右栏宽 300–340px；存在 `data-group` 为 `variables`/`nodes`/`scope` 的三个 `.inspector-group` 且分别含 `variable-create`+`variable-form`、`module-form`、`subgraph-form`；右栏无横向溢出；浅/深两套下输入框背景 ≠ 所在组面板背景，且画布/面板/保存按钮颜色随主题变化；`#canvas` 计算样式 `background-image` 非 `none` |
| 10 | 图大于画布 | 视口缩到 640×480：SVG 左/上不被负偏移裁切（内容左/上 ≥ 画布内容区左/上）；`#canvas` 出现可滚动溢出，滚到底能看到右下图元 |
| 11 | 截图 | 浅色、深色各一张 1280×820 截图保存；对照原图：保存突出、右栏分组紧凑、示例图居中、`scaled`/`join` 有留白、无连线压字、网格克制、无无用装饰 |

任一几何项不达标：调布局/标签/走线/留白后重跑同一脚本；最终只保留这一轮截图与结论。长名称/子图等额外场景可在临时模型上抽查，但不改 `examples/model.json`、不把验收扩展为通用路由。

- [ ] **Step 9: 提交**

```powershell
git add src/vari_ai/app/static/index.html src/vari_ai/app/static/style.css src/vari_ai/app/static/app.mjs src/vari_ai/app/static/layout.mjs tests/js/layout.test.mjs
git commit -m "feat: polish the local editor layout and visual hierarchy"
```

Run: `git status --short`
Expected: 无未提交改动（截图与验收脚本不在仓库内）。
