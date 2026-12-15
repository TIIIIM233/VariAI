# 版本化共享子图（组合模块）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 普通子图可“保存为组合模块”进入本机用户级图库；实例钉住版本，发布 v2 不改 v1 与已有实例，只有逐实例预览差异、手工重绑并确认后才升级。
**Architecture:** 纯逻辑 `subgraph_ports.py` + `subgraph_expand.py`；存储 `subgraph_store.py` + `subgraph_index.py`；`app/subgraph_service.py` 编排、`server.py` 路由与 `AppState`；前端 `subgraph.mjs` + `layout.mjs` 可选端口 hint + `app.mjs/index.html/style.css`。v2 文档、`document.py`、`graph.py`、快照格式不变。
**Tech Stack:** Python `>=3.11`（`pyproject.toml`；当前 3.14；仅标准库 `json/hashlib/msvcrt/fcntl/http.server/unittest`）；原生 HTML/CSS/SVG/ES modules（无构建/无 npm/无新依赖）；`node --test` 测前端纯函数；浏览器验收用临时 Playwright+Edge（不入库）。
**Spec:** `docs/superpowers/specs/2026-12-15-versioned-subgraphs-design.md`（下称 Spec；编号即 Spec“可验证验收”1–9）。

**路径约定：** 文中 `static/…` 均指 `src/vari_ai/app/static/…`（如 `static/app.mjs` 即 `src/vari_ai/app/static/app.mjs`）；其余路径相对仓库根。

## Global Constraints

- 唯一工作树 `<repo>` 的 `feat/graph-flow`；不合并/推送/新工作树/转委派、不碰 `undefined/`、不动 8010、不请求 sandbox 提权；每任务只改所列文件，旧测试原样通过（唯一被取代旧断言：`layoutScope` 加可选 `portHints = {}`，同步改 `tests/test_app_static.py` 该行）。
- 不改 `document.py/graph.py/module.py/examples/model.json/pyproject.toml`；模型与快照无图库字段/端口新字段；不存绝对模型路径、不复制或执行 Python 源码、不自动注册算子；自定义算子仍只由 `--import` 或 `.ops.json` 提供。
- 图库默认 Windows `%LOCALAPPDATA%\VariAI\subgraphs`、macOS `~/Library/Application Support/VariAI/subgraphs`、其他 `${XDG_DATA_HOME:-~/.local/share}/vari-ai/subgraphs`；`VARI_AI_LIBRARY_DIR`/`create_server(..., library_dir=None)`/`AppState(path, library_dir=None)` 覆盖（测试一律临时目录；启动只算路径，不读不建图库）。
  - 索引 `<model>.subgraphs.json`。
  - 写入用同目录临时文件+`os.replace`；图库持 `library.lock`（`msvcrt.locking`/`fcntl.flock`，等 `LOCK_TIMEOUT_SECONDS=5.0`，超时 `io`）。
- 前端不猜绑定/版本，只按 `subgraphs.bindings` 与 `/api/library` 显示；`#save` 仍是唯一强调实心主按钮；不改既有 DOM id/`data-*`/布局/路由/缓存与旧交互；HTML 无 `id="…port…"`；`app.mjs` 无 `closest("input`；保留 `"scope_shapes": self.scope_shapes` 行与旧 `function_body` 断言；`static/` 按扩展名服务无白名单（`subgraph.mjs` 自动可经 `/subgraph.mjs` 取到）；测试从工作树带 `$env:PYTHONPATH='src';`（否则 `vari_ai` 不可导入）；JS 用 `node --test`；脚本/截图只在 `%TEMP%`。

## Review Focus

1. **两实例隔离与副本多写者**：同模板私有/嵌套名互不串、不俘获外层或绑定名；`edit-copy` 深拷贝原输出必多写者，故输出在父作用域分配全新变量（沿用原 dtype/声明 shape）、按作用域改写副本真实引用与嵌套绑定，原实例/读者不动，整图 `Document.load` 通过（T2 私有名/不俘获；T3 克隆绑定；T4 输出隔离）。
2. **结构相同升级只提交索引 + pending**：仅显示名/次序或版本变化→快照字节不变、只写索引；索引失败（含模型已写后或绑定未变）置 pending，重试必补写；无变化且无 pending 不写（T2/T4 测试）。
3. **图库缺失但索引有效**：仍可加载/编辑/保存，钉版、名称与有序端口显示名来自 `portOrder`，升级禁用；仅按 `moduleId+version+definitionDigest` 找回才恢复；缺算子仍单独报 `op-missing`（T4/T5 测试）。
4. **移除/改绑仍被外部读取的输出**：旧输出不再被实例写入而仍被外部（含兄弟子图叶子；私有同名遮蔽不算）读取时阻止并点名变量/读者；新输出绑回原变量或先断开读者再预览才通过（T2/T4 测试）。
5. **越权与半途失败**：另一实例令牌、改绑定/名称/路径后重放、陈旧基线均 409 无变更；副本/解除用 `instanceId+version`；锁定祖先内部写入全拒；模型写失败两者不变、模型已写索引失败可重试、并发发布一胜一冲突、重复发布幂等（T3/T4/T6 测试）。

---

## 共享契约（先读；任务 Interfaces 只列新增签名）

**A. 数据（未知字段报错）**

- **Port**: `{"portId":"p_<12hex>","name":"显示名","placeholder":"in0","dtype":"float32","shape":["B","N"]|null,"uses":["modules.m1.inputs[0]",…]}`；`interface={"inputs":[…],"outputs":[…]}`（次序=数组序、方向=所在数组）；`uses` 相对快照 `body`，覆盖全部真实边界使用且不含被私有声明遮蔽的位置；`name` 全版本唯一 ≤80、`dtype` 非空、`shape` 只记来源显式声明。
- **Snapshot**（完整展开 v2）: `{"version":2,"variables":{占位名:{dtype,显式shape?}},"modules":{"body":<子图作用域>}}`；根变量恰为占位名、无图库字段；占位名 `in0…`/`out0…`，冲突 `_2…`。
- **Version**: `{version(1..N),definitionDigest,semanticDigest,snapshot,interface,dependencies:[{moduleId,version,definitionDigest}],ops:[{name,fingerprint}]}`；deps 按 `(moduleId,version)` 排序去重 ≤64、ops 按 name 排序且=叶子 op 集合、无时间戳。
- **Module**: `{moduleId:"mod_<12hex>",name,category,versions}`；name ≤80 全库唯一、category ≤40；库文件 `{version:1,modules:[…]}` 按 `(category,name,moduleId)` 排序规范 JSON+换行；名称/分类可变不增版；无删/停用/合并。
- **Binding**: `{instanceId:"inst_<12hex>",moduleId,version,definitionDigest,snapshotDigest,path,name,ports,portOrder,moduleName,category}`；`path`=父作用域相对路径（根 `[]`，实例节点 `path.modules[name]`）；`ports` 全覆盖→父作用域可见变量；`portOrder` 为输入再输出的有序缓存 `[{portId,direction,name,dtype,shape}]`；`snapshotDigest=digest_json(实例节点 JSON)`；`instanceId`/`(path,name)` 唯一。
  - 索引 `{version:1,modelDigest,bindings:[…]}`（按 `(path,name)` 排序），`modelDigest=model_digest(Document.dump() 文本)`。
- **摘要**: `digest_json(v)=sha256(canonical_json(v).encode())`（`sort_keys=True,ensure_ascii=False,separators=(",",":")`）；`model_digest(text)=sha256(text.encode())`；`content_digest=digest({snapshot,dependencies,ops})`；`definition_digest=digest({snapshot,interface,dependencies,ops})`；`semantic_digest` 同上但端口为 `{portId:继承旧 id|null,direction,name,placeholder,dtype,shape,uses}`（新 id 忽略）。
- **portId**: 旧 id 仅同向继承时原样保留（同一 ID，可与历史相同）；新 id=`"p_"+sha256(f"{seed}:{direction}:{key}")[:12]`，`seed=f"{content_digest}:v{next_version}"`（新模块 1/已有 latest+1）；新 id 不与其历史/本版冲突；改向=删旧建新、旧 id 不复用。
- **候选** `{key,direction,placeholder,dtype,shape,uses,defaultName}`（key=来源变量名；inputs 后 outputs，首次使用序）。
- **常量**: `MAX_PORTS=64`/方向、`MAX_PORT_NAME=80`、`MAX_VARIABLE_NAME=64`、`MAX_DEPTH=32`（body 计 1）、`MAX_NODES=2000`、`MAX_SNAPSHOT_BYTES=512*1024`、`MAX_DEPENDENCIES=64`、`MAX_DEPENDENCY_DEPTH=32`、`SNAPSHOT_BODY="body"`、`_MAX_SUBGRAPH_BODY=64*1024`、`LIBRARY_VERSION=1`、`INDEX_VERSION=1`、`LOCK_FILE="library.lock"`；指纹 `sha256:<64hex>`（源码 CRLF→LF）或 `module:<module>.<qualname>`，未登记 `None`。

**B. 事务、保存与 pending**

- `AppState` 新字段：`library_dir/bindings/saved_bindings/saved_model_digest/index_present/index_pending/index_warning`。`saved_model_digest`：加载文件字节==规范 dump 时为 `model_digest(text)`，否则 `None`（保留“非规范文本保存时重写规范格式”）；`index_pending` 初值 False。**预览**只读；**应用**（insert/upgrade/detach/edit-copy）先算候选并过整份 `Document.load`（或索引不变量），通过后一次性替换 `document/text/shapes/scope_shapes` 与 `bindings`，失败不改内存/磁盘；发布独立只写图库。
- **保存** `save() -> {"model":bool,"bindings":bool,"errors":[…]}`：
  - `model_changed = saved_model_digest is None or model_digest(text)!=saved_model_digest`；`bindings_changed = digest_json(bindings)!=digest_json(saved_bindings)`；`needs_index = index_pending or bindings_changed or (model_changed and (bool(bindings) or index_present))`；`not model_changed and not needs_index`→不写任何文件。
  - `model_changed` 先原子写模型（`OSError` 原样抛出→500 `io` 路径=模型；不写索引、不改 saved 状态），成功后立即更新 `saved_model_digest`。
  - `needs_index` 时写索引（`modelDigest=model_digest(text)`）；失败置 `index_pending=True`、不改 `saved_bindings/index_present`，返回 `errors=[{path:<索引文件名>,code:"index-io",message:…}]`（模型已写：“模型已保存，绑定未保存：…”；仅索引：“绑定未保存，仍使用上次成功绑定：…”），`model` 如实。
  - 成功才更新 `saved_bindings`、`index_present=True`、`index_pending=False`、`index_warning=None`。
  - 重试时即使两 changed 皆 False，仍因 pending 写索引（绑定未变或为空亦然）。
- **PUT 协调**（`Document.load` 成功后、替换前）：`reconcile_on_put(old_doc,new_doc,bindings)`。
  - 节点消失→删绑定；相同→保留；变化→只接受合法外层改名（按旧节点边界使用位置比对：同端口全部使用位置新名一致、旧名在父作用域不再可见而新名可见、按映射改写的旧节点与新节点完全相等、端口变量两两不同）→更新 `ports` 与 `snapshotDigest`；其余对仍存在绑定实例内容的改动→400 `binding-locked`（整次 PUT 不生效）。
  - PUT 不产生新绑定；无实例改名/移动假设：旧路径消失即丢绑定、新节点为普通子图；实例删除时其内嵌绑定也因节点消失而删除。
- **加载索引** `read_index(path,text)`：缺失→`bindings=[],warning=None`；任何不可读/JSON/版本/字段/`modelDigest` 不符/路径不存在或非子图/端口变量不在父作用域可见/`snapshotDigest` 不符/`portOrder` 与 `ports` 键集或方向不符/同绑定端口变量重复/instanceId 或 `(path,name)` 重复/id 非法 → **整份忽略**：`bindings=[]`+`warning={path:<索引文件名>,code:"index-…",message}`；模型照常加载。旧模型无索引不创建；保存成功或绑定变更成功清 warning。
- **图库读取**：`GET /api/library` 不使页面失败：可读→`available:true,warning:null,modules`；缺失→`available:true,modules:[]`；损坏/不可读→`available:false,modules:[],warning:{path:"library.json",code:"library-unavailable",message}`；publish/insert/upgrade 需库却读不了→503。模型/索引加载不读图库。

**C. 预览令牌与无预览操作**

- 预览返回 `preview.token`，应用体带 `"expected": token`。字段：`{"kind":"publish"|"insert"|"upgrade","requestDigest":digest_json(请求体去掉 expected),"baseModelDigest":model_digest(state.text),"baseBindingsDigest":digest_json(state.bindings),…}`；publish 另含 `expectedLatest,definitionDigest,semanticDigest`；insert 另含 `definitionDigest`；upgrade 另含 `instanceId,targetVersion,definitionDigest`。
  - 应用时：`expected.kind`=路由；重算 `requestDigest`（改绑定/名称/路径/ports/portMap 任一入参即失配）；比对两基线；upgrade 要求当前绑定 `instanceId/version/definitionDigest` 均匹配；insert 要求库中目标版本摘要匹配；publish 锁内要求最新版=`expectedLatest` 且候选摘要匹配（语义重复先放行）。任一不符→409 `stale-preview`，无变更。另一实例令牌因 `instanceId`/`requestDigest` 不符必拒。
- **detach / edit-copy 无预览**：体带 `instanceId`+`version`（当前绑定值），不符→409 `stale-binding`，无变更。
- **锁定祖先**：某绑定实例作用域是目标节点/作用域的严格祖先即目标在锁定实例内。写入路由全拒：insert 的 `path` 不得在任何绑定实例作用域内（含相等）；upgrade/detach/edit-copy 的绑定实例节点不得在另一绑定实例内；publish 目标不得是绑定实例或在其内（`locked-ancestor`，409）；PUT 由 `binding-locked` 兜底。嵌套绑定在锁定视图只显示不可操作。
- **edit-copy（输出隔离）**：校验 `instanceId/version`；`copyName` 默认 `<name>_copy`（冲突 `_copy2…`，合法标识符未占用）。深拷贝实例节点为父作用域普通子图：
  - **输入沿用原外部变量名**；
  - **每个旧输出变量在父作用域分配全新变量**（基名 `f"{copyName}__{oldVar}"`，避开父作用域可见名与副本子树全部名字，冲突 `_2…`；声明沿用原输出变量可见声明的 dtype 与显式 shape）。
  - 按作用域改写副本内全部真实引用：旧输出名（未被私有声明遮蔽）→新输出名、输入不变、私有名不变；
  - 子树内原绑定克隆到新路径（新 `instanceId`，`ports` 旧输出→新名，`snapshotDigest` 按改写后节点重算）；副本节点不绑定。
  - `Document.load` 通过后才采纳；不得多写者（原实例写原输出、副本写新输出），原实例、原输出与外部读者不变。返回 `copy:{path,name,origin}`。

**D. 端口显示名/次序生效**

- `layoutScope(doc, path, shapes = {}, portHints = {})`：`portHints={<子图名>:{"inputs":[{"variable","label"}…],"outputs":[…]}}`。仅当 hint 变量集合与 `subgraphBoundary(doc,path,name)` 分方向完全一致且每变量恰一次时，用 hint 次序作布局 `inputs/outputs` 并给模块项加 `inputLabels/outputLabels`；否则整条忽略、回退原推导与无标签（不猜）。不传 hint 与旧版逐字段相等；`subgraphBoundary` 不变。
- `subgraph.mjs` `boundaryHints(bindings, path)` 由当前绑定按 `portOrder`+`ports` 生成；`app.mjs` 传给 `layoutScope`；端口 hotspot 加 `<title>`/`aria-label`/`data-port-label`；版本面板按 `portOrder` 列显示名←变量；`layout.modules` 含标签，绑定变化经 `markerSignature` 使缓存失效。

**E. HTTP 端点、信封与状态**

- 新 POST 统一：`Content-Type: application/json` + `X-VariAI-Request: 1`（缺 403）、≤64 KiB（超出 413 并断开）、JSON 对象否则 400；过既有回环守卫。查看/解析/回包都按本文件契约。
- **信封**：
  - `modelPayload={"ok":true,"doc","shapes","scope_shapes","errors":[],"subgraphs":{"bindings":[…],"warnings":[…]}}`；GET/PUT `/api/model`→modelPayload；POST `/api/model/save`→`{...modelPayload,"saved":{"model","bindings"}}`。
  - 预览→`{ok:true,"preview":{…,"errors":[…],"canApply":bool,"token":{…}}}`（无 doc/bindings）。
  - insert/upgrade 应用→`{...modelPayload,"applied":{kind,path,name,instanceId,moduleId,fromVersion?,toVersion?,definitionDigest,modelChanged}}`。
  - detach→`{...modelPayload,"detached":{"origin":{…}}}`；edit-copy→`{...modelPayload,"copy":{"path","name","origin":{…}}}`。
  - publish→`{ok:true,"module","version","created","duplicate","definitionDigest","library"}`（无模型 payload）；GET `/api/library`→`{ok:true,"available","warning","modules"}`。
  - 失败一律 `{ok:false,"errors":[{path,code,message}]}`。
- 路由与状态：`GET /api/library`；`POST /api/subgraphs/{publish/preview,publish,insert/preview,insert,upgrade/preview,upgrade,detach,edit-copy}`。400 请求/校验；404 `module-not-found/version-not-found/instance-not-found`；409 `stale-preview/stale-binding/publish-conflict/module-exists/definition-mismatch/source-missing/upgrade-target/locked-ancestor/bound-instance/binding-locked`；503 `library-unavailable`；500 `io/index-io`。
- 请求体：
  - **publish** `{path,name,moduleName,category,target:{moduleId|null},ports?,portMap?}`（`ports` 省略=默认；`portMap` 省略=全不继承）。
  - **insert** `{path,moduleId,version,name?,bindings?}`。
  - **upgrade** `{path,name,version?,bindings?}`。
  - **detach** `{path,name,instanceId,version}`；**edit-copy** `{path,name,instanceId,version,copyName?}`。
  - 应用加 `"expected": preview.token`。
  - preview 必含 `errors,canApply,token` 及：publish `target{moduleId,expectedLatest},candidates,previousPorts,ports,definitionDigest,semanticDigest,nextVersion,duplicate,existingVersion`；insert `module,name,ports[{portId,direction,name,dtype,shape,binding,needsBinding}]`；upgrade `from/toVersion,from/toDefinitionDigest,module,ports[{portId,direction,name,oldName,oldPortId,status,binding,needsBinding,keptBinding}],diff{added,removed,renamed,reordered},outputImpacts`（status∈kept/new/removed，移除旧端口在末尾；`<=current`→`upgrade-target`；钉版不符→`source-missing`）。

**F. 发布与去重（`publish_version`+服务闭包）**

- `publish_version(root, *, module_id, expected_latest, expected_digest, expected_semantic, build)`：取锁→重读库→目标模块最新版（不存在→404）、`next_version=latest.version+1`（新模块 1，同名先判重复）→锁内 `build(library)` 返回 `{moduleName,category,definition,semanticDigest}`（服务以锁内最新版接口为 previous 重建候选；失败抛 `SubgraphError`）。
  - ① 最新版（新模块=同名模块最新）`semanticDigest`=候选→仅更新元数据并返回该版（`duplicate:true,created:false`；不因 `expected_latest` 陈旧拒绝，重试幂等）。
  - ② 否则 `expected_latest` 必须=当前最新（新模块 0）否则 409 `publish-conflict`；`definitionDigest==expected_digest` 且 `semanticDigest==expected_semantic` 否则 409 `stale-preview`。
  - ③ 新模块重名→409 `module-exists`。
  - ④ 校验定义、依赖存在/摘要/无环/深度、新 portId 不与本模块历史冲突（同向继承除外）。
  - ⑤ 追加版本、原子写库。
- 依赖=发布子图子树内全部绑定（含嵌套实例内绑定）去重排序；快照完全展开；ops 取叶子指纹，缺/不符在插入升级预览报 `op-missing`/`op-mismatch`（含模块、版本、算子、期望/实际）。`validate_definition` 是**结构校验，不要求算子注册**；插入/升级候选再用 `Document.load` 整份验证算子、接线、推导、成环。

---

### Task 1: 端口推导、占位名、接口继承与定义校验（纯函数）

**Files:** Create `src/vari_ai/subgraph_ports.py`, `tests/test_subgraph_ports.py`（Test 先行）。

**Interfaces:**
- Consumes: 标准库 + `vari_ai.errors.VariError`（同包相对导入 **`.errors`**，不是 `..errors`）+ `vari_ai.shape.resolve_dim`；不导入 `Document`/注册表；入参不改。
- Produces:
  - `SubgraphError(VariError)`（`code="subgraph"`, `issues`）、`issue/fail`；`canonical_json/digest_json/model_digest`。
  - `build_snapshot(doc, path, name)->{"snapshot","candidates"}`（既读又写→`boundary-ambiguous` 点名；父链不可见→`boundary-undeclared`）。
  - `build_interface(candidates, *, seed, inputs=None, outputs=None, previous_ports=None, port_map=None)->{"interface","port_origins"}`（覆盖/方向/显示名唯一/一对一且同向；id 按 A 节）。
  - `diff_interfaces(old,new)->{"kept","renamed","added","removed","reordered"}`。
  - `validate_definition(definition)->None`（`{snapshot,interface,dependencies,ops}` 的 A 节全部结构/上限/uses 一致的校验；**不要求算子注册**）。
  - `content_digest/definition_digest/semantic_digest`。

- [ ] **Step 1: 写红测试** `tests/test_subgraph_ports.py`：
  - `test_canonical_json_and_digests_are_deterministic`
  - `test_infer_candidates_order_uses_and_ambiguity`
  - `test_snapshot_placeholders_replace_only_resolved_boundary_uses`（仅真实边界改名、`Document.load` 可推导、无图库字段、占位冲突 `_2`）
  - `test_validate_definition_rejects_tampering_and_limits`（篡改/超限带 path/code）
  - `test_interface_inheritance_mapping_and_diff`（同向继承旧 id、新/改向 id≠旧、错向/重复映射拒绝、diff 分类）
- [ ] **Step 2: 跑红** `$env:PYTHONPATH='src'; python -m unittest tests.test_subgraph_ports -v` → `ModuleNotFoundError`。
- [ ] **Step 3: 实现**：边界推导与 uses 解析共用 helper；先收全部名字再生成占位名；`build_snapshot` 先查上限；错误路径 `modules.<name>…`/`interface.inputs[0]`。
- [ ] **Step 4: 跑绿** 同 Step 2 → PASS。
- [ ] **Step 5: 提交** `git add src/vari_ai/subgraph_ports.py tests/test_subgraph_ports.py && git commit -m "feat: add versioned subgraph ports, snapshots and definition validation"`。

### Task 2: 实例化、升级差异、输出保护与算子指纹（纯函数）

**Files:** Create `src/vari_ai/subgraph_expand.py`, `tests/test_subgraph_expand.py`。

**Interfaces:**
- Consumes T1 全部、`Document.load`、`shape_ops.installed_shape_ops()`、`module.registered()`、`inspect.getsource`。
- Produces:
  - `op_fingerprint(name)->str|None`；`collect_ops(snapshot)`（缺→`unknown-op`）；`collect_dependencies(bindings, instance_scope_path)`。
  - `check_ops(version_record, module_name, module_id)->[issue]`（`op-missing`/`op-mismatch`）；`default_instance_name(doc, scope_path, module_name)`。
  - `external_readers(doc, scope_path, instance_name, variable)->[{"path","module"}]`（词法遮蔽解析叶子输入，排除实例子树）。
  - `plan_insert(doc, scope_path, name, version_record, bindings, *, module_name=None)`、`plan_upgrade(doc, scope_path, name, current_binding, current_version_record, target_version_record, bindings, *, module_name=None)`。
  - Plan=`{"ok","issues","doc":dict|None,"ports","binding_ports":{portId:var},"new_variables","changes":{"added","removed","renamed","reordered","outputImpacts"}}`；`ports` 项（目标接口顺序，升级后追 `removed`）=`{"portId","direction","name","oldName","oldPortId","status":"kept"|"new"|"removed","binding":{…}|None,"needsBinding","keptBinding"}`。

- **绑定规则**：插入须覆盖全部端口（缺→`binding-missing`，未知→`binding-invalid`），`name` 须 `isidentifier()` 且未占用；升级同 ID 同向默认沿用旧变量、`bindings` 出现即覆盖，新/改向端口缺绑定→`rebind-required`；端口变量两两不同（`duplicate-variable`）；输入不可见→`binding-target`；`declareShape` 需端口 shape 非空。
- **输出保护**：输出 `create:false` 须可见、不在 `writers_outside`（实例外节点输出）且未被其它端口占用（`output-not-free`），`create:true` 须不可见（`output-name-exists`）；旧输出 `V` 无任何新输出端口绑定它且 `external_readers` 非空→`output-still-read`（点名端口/变量/读者）并记 `outputImpacts`，新输出绑回 `V` 即兼容替代。
- **重写**：按作用域 `effective`（根占位→绑定变量；其它声明→`<instance>__<旧名>`）；保留集=待替换实例子树外声明/叶子端口名 ∪ 绑定名 ∪ 占位名 ∪ 已分配名（冲突 `_2…`）；升级排除旧实例子树自身名字，使结构相同升级得到逐字节相同候选。
- **候选构建**：仅 issue 为空才构建候选：深拷贝→替换/新增实例→父作用域声明 `create:true` 输出→`Document.load`（失败转 issues 且 `doc=None`）。

- [ ] **Step 1: 写红测试** `tests/test_subgraph_expand.py`（T1 helper；自定义 ShapeOp 用 `parse_shape_op`+`install_shape_op`）：
  - `test_plan_insert_two_instances_isolate_private_names_and_round_trip`
  - `test_private_names_never_capture_visible_or_bound_names`
  - `test_insert_binding_rules_and_output_declarations`（错误码、`declareShape`/不覆写、推导冲突拒绝）
  - `test_same_structure_upgrade_keeps_document_bytes`
  - `test_upgrade_adds_port_requires_manual_rebind_and_preserves_old_bindings`（`rebind-required`、旧按 id 保留、他实例不变）
  - `test_output_removal_or_rebind_requires_compatible_replacement`（阻止、绑回替代、先断读者）
  - `test_direction_change_is_remove_plus_new_port_with_new_id`
  - `test_op_fingerprint_dependencies_and_publish_content`
  - `test_limits_and_cycle_fail_whole_candidate`
- [ ] **Step 2: 跑红** `$env:PYTHONPATH='src'; python -m unittest tests.test_subgraph_expand -v` → 失败。
- [ ] **Step 3: 实现**：先绑定/输出保护/ops/依赖/读者，再重写与 `Document.load`；`plan_insert` 复用升级构建 helper；issue path `bindings.<portId>`/`modules.<instance>…`，中文消息含模块/版本/端口/变量/读者。
- [ ] **Step 4: 跑绿** 同 Step 2 → PASS。
- [ ] **Step 5: 提交** `git add src/vari_ai/subgraph_expand.py tests/test_subgraph_expand.py && git commit -m "feat: plan subgraph insertion and upgrades with output protection"`。

### Task 3: 跨进程原子图库与模型侧索引

**Files:** Create `src/vari_ai/subgraph_store.py`, `src/vari_ai/subgraph_index.py`, `tests/test_subgraph_store.py`, `tests/test_subgraph_index.py`。

**Interfaces:**
- `subgraph_store.py`:
  - `default_library_dir()`；`library_lock(root)`（建根与锁文件，独占阻塞至超时→`SubgraphError("io")`）；`load_library(root)`（缺失→空库；损坏→`SubgraphError` 首 issue `library-unavailable`）；`write_library(root,library)`（`.tmp`+replace，失败清理抛 `OSError`）。
  - `validate_library(library)`（A/F 节 schema、连续版本、摘要重算、`validate_definition`、依赖；同向继承合法、新 id 不与历史冲突且改向不得沿用旧 id）；`check_dependencies(library, dependencies, *, module_id=None)->[issue]`。
  - `publish_version(root, *, module_id, expected_latest, expected_digest, expected_semantic, build)`（F 节）；`update_module_meta(root, module_id, name=None, category=None)`。
- `subgraph_index.py`:
  - `index_path`、`binding_digest`、`binding_for`；`make_binding(version_record, *, module_id, module_name, category, path, name, ports, doc, instance_id=None)`（写 `portOrder` 与 `snapshotDigest`）。
  - `read_index(model_path, model_text)->{"bindings","warning"}`（B 节，绝不抛）；`write_index(model_path, model_text, bindings)`；`reconcile_on_put(old_doc,new_doc,bindings)->{"bindings","issues"}`（B 节）。
  - `clone_bindings_under(bindings, new_doc, old_prefix, new_prefix, *, rename_ports=None)->[Binding]`（严格子树：`path` 重定位、新 `instanceId`、`ports` 按 `rename_ports` 映射、`snapshotDigest` 重算）。

- [ ] **Step 1: 写红测试** `tests/test_subgraph_store.py`：
  - `test_default_library_dir_uses_env_or_user_data`
  - `test_roundtrip_atomic_write_and_strict_validation`（同向继承合法；**新 portId 与历史冲突**、改向沿用旧 id 非法；写失败无 `.tmp`）
  - `test_publish_v1_v2_metadata_and_cas_conflict_and_idempotent_duplicate`（继承+改名/次序保留 id；陈旧 expected 语义不同→`publish-conflict` 不改库；同语义重试→`duplicate`；仅元数据不增版）
  - `test_dependencies_must_exist_match_and_be_acyclic`
  - `test_lock_blocks_other_process_and_concurrent_publish_has_one_winner`（跨进程阻塞；两进程同 expected 恰一胜一冲突）
  - `test_update_module_meta_and_name_collision`
  - `tests/test_subgraph_index.py`：
    - `test_make_binding_and_roundtrip_and_model_move`（`portOrder`/`snapshotDigest`；model+索引一起搬仍有效；只搬 model 无绑定）
    - `test_corrupt_or_mismatched_index_is_ignored_as_a_whole`（坏 JSON/modelDigest/路径/`snapshotDigest`/`portOrder`/端口重复→全空+warning）
    - `test_reconcile_rename_updates_all_instances`（合法改同步 `ports`+`snapshotDigest`；只改一边/私有名/接线/输出/缩结构→`binding-locked`；搬移改名→删旧绑定；删实例→含内嵌绑定删除；改名致端口同变量拒绝）
    - `test_reconcile_ignores_shadowed_and_accepts_output_and_input_renames`
    - `test_clone_bindings_under_rebases_and_renames_port_vars`
- [ ] **Step 2: 跑红** `$env:PYTHONPATH='src'; python -m unittest tests.test_subgraph_store tests.test_subgraph_index -v` → 失败。
- [ ] **Step 3: 实现**：原生文件锁；`publish_version` 锁内 `load_library`→`build`→判定→写盘；`read_index` 捕获全部异常转 warning；`reconcile_on_put` 复用边界使用遍历且不改入参。
- [ ] **Step 4: 跑绿** 同 Step 2 → PASS。
- [ ] **Step 5: 提交** `git add src/vari_ai/subgraph_store.py src/vari_ai/subgraph_index.py tests/test_subgraph_store.py tests/test_subgraph_index.py && git commit -m "feat: add cross-process subgraph library and model binding index"`。

### Task 4: 服务接入 —— 端点、令牌、锁定祖先、edit-copy 与保存/pending

**Files:** Create `src/vari_ai/app/subgraph_service.py`, `tests/test_app_subgraphs.py`；Modify `src/vari_ai/app/server.py`。

**Interfaces:**
- `server.py`: `create_server(model_path, host="127.0.0.1", port=0, library_dir=None)`、`AppState(path, library_dir=None)`（B 节字段与 `saved_model_digest`；`payload()` 加 `subgraphs`；启动不读写图库）；`replace` 先 `Document.load` 再 `reconcile_on_put` 后整体替换；`save()` 委托 service；抽出 `_write_model()`；`_MAX_SUBGRAPH_BODY=64*1024`；`GET /api/library`、`POST /api/subgraphs/*`（E 节）；PUT 捕获 `SubgraphError`→400；save 有 errors→500 否则 `{...modelPayload,"saved"}`。
- `subgraph_service.py`（`(state, body)->dict`，请求问题抛 `SubgraphError`）：
  - `library_payload`、`publish_preview/publish`、`insert_preview/insert`、`upgrade_preview/upgrade`、`detach`、`edit_copy`、`reconcile_after_put`、`save`；字段/信封/事务按 C/E/F。
  - insert 后 `make_binding(...doc=candidate)` 排序追加；upgrade 保留 `instanceId`、原位替换绑定（version/definitionDigest/snapshotDigest/ports/portOrder/moduleName/category）并算 `modelChanged`。
  - `edit_copy` 按 C 节构建并 `Document.load` 后采纳；`publish` 不碰模型/绑定；`save` 实现 B 节 pending（`index-io` 返回 errors 不抛，模型 `OSError` 原样抛）。
- **绑定规则**：`name` 省略按 `default_instance_name`（非 `[A-Za-z0-9_]`→`_`、去首尾 `_`、空→`module`、数字开头加 `m_`、冲突 `_2…`）；输入 `{name}` 须可见；输出 `{name,create:bool,declareShape?:bool}`（`create:true` 不可见、`declareShape` 需端口 shape 非空→`{dtype,shape}`；`create:false` 可见且无外部写者/未被占用）；端口变量两两不同；upgrade 同 ID 同向默认沿用旧变量、`bindings` 出现即覆盖、新/改向缺绑定→`rebind-required`。

- [ ] **Step 1: 写红测试** `tests/test_app_subgraphs.py`（临时 model+`library_dir`；helper 带 JSON+`X-VariAI-Request`）：
  - `test_library_publish_preview_and_v1_commit`
  - `test_publish_next_version_ids_inheritance_and_conflicts`
  - `test_insert_preview_apply_binding_and_dirty_separation`（apply 得 `portOrder`+`snapshotDigest` 而模型/索引未写；保存重启）
  - `test_preview_token_binds_request_instance_and_bindings`（A 令牌对 B/改入参/改 doc 均 409 无变更）
  - `test_upgrade_preview_rebind_apply_only_one_instance`（`rebind-required`；A v2/B v1 重启保持）
  - `test_upgrade_output_protection_and_explicit_replacement`
  - `test_detach_copy_and_origin_hints`（`stale-binding`；输出新变量/无多写者/声明沿用/嵌套重映射/`Document.load`）
  - `test_edit_copy_outputs_get_distinct_variables_and_keep_readers`
  - `test_put_rename_sync_and_binding_locked`
  - `test_locked_ancestor_writes_rejected`（写路由 409 `locked-ancestor`；PUT 内部 400 `binding-locked`）
  - `test_http_guards_and_status_mapping`
  - `test_library_missing_keeps_bindings_and_blocks_upgrade`
  - `test_save_model_failure_leaves_both_unchanged`
  - `test_save_model_then_index_failure_reports_and_retry_is_idempotent`（`index-io`/“模型已保存”/重启 warning/重试只补索引）
  - `test_metadata_only_upgrade_and_index_failure_pending_retry`（`modelChanged=false` 只写索引；索引失败 pending；绑定未变/模型改动后失败也可重试）
  - `test_old_model_save_never_creates_index_and_cold_start_ignores_library`
- [ ] **Step 2: 跑红** `$env:PYTHONPATH='src'; python -m unittest tests.test_app_subgraphs -v` → 失败。
- [ ] **Step 3: 实现** 先状态/`payload`/`replace`/`save`，再路由与 helper；`server.py` 只做守卫/解析/分派/映射；apply 先算候选再一次性替换；保持旧 save 错误文案/路径与 `scope_shapes` 行。
- [ ] **Step 4: 跑绿+旧回归** `$env:PYTHONPATH='src'; python -m unittest tests.test_app_subgraphs tests.test_app_server tests.test_app_e2e tests.test_app_static -v` → PASS。
- [ ] **Step 5: 提交** `git add src/vari_ai/app/subgraph_service.py src/vari_ai/app/server.py tests/test_app_subgraphs.py && git commit -m "feat: expose versioned subgraph operations and save orchestration"`。

### Task 5: 前端图库、发布与插入（纯函数 + 图库面板 + 两对话框）

**Files:** Create `static/subgraph.mjs`, `tests/js/subgraph.test.mjs`；Modify `static/{app.mjs,index.html,style.css}`, `tests/test_app_static.py`, `tests/test_app_server.py`（仅加 `/subgraph.mjs` 200）。

**Interfaces:**
- `subgraph.mjs`（纯）：
  - `bindingAt`、`enclosingBinding`、`isSubgraphLocked`；`bindingBadge`、`nextInstanceName`、`categoriesOf`、`originKey`、`defaultPortRows`/`portsRequest`、`boundaryHints(bindings, path)`。
  - `resolveBinding(binding, modules)->{status:"source-missing"|"up-to-date"|"outdated",displayName,category,version,latestVersion,pinned,latest,dependencies}`（同 `moduleId+version+definitionDigest` 才算有来源；缺失用缓存名、`latestVersion=null`；有来源且 `latestVersion>version`→outdated）。
- `app.mjs`：
  - `state.bindings`、`state.library`、`state.originHints=new Map()`；`adoptShapes` 内 `adoptSubgraphs`；有草稿时拒绝绑定操作/发布。
  - `postAction(url, body, kind)` 与 `putModel` 共用 `putChain/putInFlight/putKind`（JSON+`X-VariAI-Request`）；`adoptApplied`=`adoptShapes`→`withDrafts`→`docVersion++`→`markServerChanged`→`render`。
  - `load()` 并行加 `/api/library`（失败不阻断，`subgraphs.warnings` 进错误列表、库问题进面板）；`renderLibrary()` 填分类/模块/版本并控 `#library-insert`/`#library-status`。
- **DOM（新 id 不含 `port`）**：
  - 右栏 scope 组后 `#library-panel`（含状态、分类、模块、版本、插入与帮助，id 以 `library-` 开头）；scope 组 `#publish-subgraph`（默认 disabled）。
  - 原生对话框 `#publish-dialog`/`#insert-dialog`（名称、分类/目标、行区、map、preview、diff、errors、提交与取消/关闭；id 以 `publish-`/`insert-` 开头并由静态测试固定）。
- **交互**：
  - `#publish-subgraph` 仅选中普通未绑定子图且库可用/非 busy/无草稿时启用。
  - 发布由 `originHints` 决定是否可选“下一版”，先 preview，改动置 dirty 禁提交，`canApply&&!dirty` 才可提交同体+`expected`；成功用响应 `library` 刷新、清 hint、关闭，**不改 doc/dirty/bindings**。
  - 插入按版本接口生成行（输入同名可见变量才预选；输出新名默认显示名、冲突 `_2`），改动清 token 重 preview（序号防过期），成功 `adoptApplied`、关闭、选中新实例，失败只显示错误。
  - Escape/取消不发请求；对话框 `aria-labelledby`、忙时禁关；不抢 `#save` 主按钮、浅/深/840px 不溢。

- [ ] **Step 1: 写红测试** `tests/js/subgraph.test.mjs`：
  - `test_binding_lookup_and_enclosing_lock_depth`
  - `test_badge_and_resolve_binding_states`
  - `test_next_instance_name_sanitizes_and_avoids_collisions`
  - `test_categories_origin_keys_and_port_rows`
  - `test_boundary_hints_follow_port_order`
  - `tests/test_app_static.py` 追加：新 id 存在且无 `id` 含 `port`；导入/符号、8 端点调用、`postAction` 带 `X-VariAI-Request`、`adoptSubgraphs`/`adoptApplied`/`renderLibrary`/`openInsertDialog`/`openPublishDialog`；`#publish-subgraph` 默认 disabled；旧断言保持。
  - `tests/test_app_server.py` 加静态模块断言。
- [ ] **Step 2: 跑红** `node --test tests/js/subgraph.test.mjs`、`$env:PYTHONPATH='src'; python -m unittest tests.test_app_static tests.test_app_server -v` → 红。
- [ ] **Step 3: 实现 `subgraph.mjs`/HTML/CSS**（JS 转绿、无 `id` 含 `port`、旧 `function_body` 未破）。
- [ ] **Step 4: 接入 `app.mjs` 并跑绿**：跑 Step 2 命令、旧 JS（`doc`/`layout`/`paths`/`routing`）与 `$env:PYTHONPATH='src'; python -m unittest tests.test_app_server tests.test_app_e2e tests.test_app_static tests.test_app_subgraphs -v` → PASS。
- [ ] **Step 5: 提交** `git add src/vari_ai/app/static/subgraph.mjs src/vari_ai/app/static/app.mjs src/vari_ai/app/static/index.html src/vari_ai/app/static/style.css tests/js/subgraph.test.mjs tests/test_app_static.py tests/test_app_server.py && git commit -m "feat: add library, publish and insert flows to the web editor"`。

### Task 6: 端口显示 hint、版本管理、锁定只读、升级差异、副本/解除、帮助与端到端

**Files:** Modify `static/{app.mjs,index.html,style.css,layout.mjs}`, `README.md`, `tests/test_app_static.py`, `tests/js/layout.test.mjs`, `tests/js/subgraph.test.mjs`；Create `tests/test_app_e2e_subgraphs.py`。

**Interfaces:**
- `layout.mjs`：`layoutScope(doc, path, shapes = {}, portHints = {})` 按 D 节；同步改 `tests/test_app_static.py` 原签名断言（唯一被取代旧断言）。
- `app.mjs` 锁定与入口：
  - `isLockedView()`；`editBlocked()=documentBusy()||isLockedView()`；**所有编辑入口与控件**的 `documentBusy()` 改 `editBlocked()`（静态测试逐一断言现有 `documentBusy()` 的调用点，至少含 `renderBusy`、`renderVariableControls`、`renderModuleControls`、`renderGroupControls`、`renderSolveToggle`、`toggleSolve`、`deleteSelected`、`startWireDrag`、`startMarquee`、`createNode`、`addSubgraphFromForm`、`groupSelection`、`deleteSelectedModule`、`deleteSelectedVariable`、`applyVariableEdit`、`wireVariable`、`removePortAt`、`addVariableFromForm`、`renameSelectedVariable`、`promoteDraft`、`portAppend`、`pushFieldEdit`；其余入口同改）。
  - Escape/Ctrl+S/选择保留；版本按钮与 `#save` 只看 `documentBusy()`，锁定视图仅 `enclosingBinding` 可操作；`openInsertDialog`/`openPublishDialog`/`#library-insert` 用 `editBlocked()`。
- **画布**：`redrawGraph` 传 `boundaryHints`；绑定子图眉题=`bindingBadge`（保留 `"子图"`、`node-eyebrow`、`bound`/`data-bound`、`<title>`）；`outdated` 时 `node-upgrade-hint`（`data-upgrade`、`↑ vN`，不进 layout、不弹模态）；`subgraphPort` 用 `inputLabels/outputLabels` 作 `<title>`/`aria-label`/`data-port-label`；`currentGraphSignature` 追加 `markerSignature`。
- **版本面板** `#version-panel`（隐藏）：
  - `#version-name`（`ResidualBlock · v1`）、`#version-status`、`#version-source`、`#version-boundary`（按 `portOrder` 列显示名←变量）、`#version-deps`、`#version-upgrade`、`#version-copy`、`#version-detach`。
  - `enclosingBinding` 或选中的绑定子图存在即显示（锁定优先）；仅锁定视图显示 copy/detach；upgrade 仅 outdated 且 `!documentBusy()`；`render()` 调用。
  - `editCopy()`：`postAction(edit-copy,{path,name,instanceId,version},"copy")`→`adoptApplied`、记 `originHints[copy]`、进入副本、清选中；`detachBinding()`：带 `instanceId/version` 调 detach→`adoptApplied`、记 `originHints`、留原路径（变可编辑）；失败原视图+errors。
- **升级对话框** `#upgrade-dialog`（title/diff/impacts/bindings/errors/submit/cancel/close）：绑定行输入下拉、输出新名+可选 `declareShape` 或已有变量（可绑回旧输出变量）；打开 preview，绑定变化自动重 preview（序号防过期、期间禁提交），`canApply` 且未变才提交同体+`expected`；成功 `adoptApplied`、关闭、`render()`，`modelChanged===false` 仍标 dirty；失败/取消不改状态。
- **帮助**：`#library-help` + README 新节（图库位置/`VARI_AI_LIBRARY_DIR`、索引路径、语义、`portOrder`/显示名、限制、锁与保存重试、算子、测试命令）。

- [ ] **Step 1: 写红测试**（静态/JS）：
  - `tests/test_app_static.py`：`#version-panel`/对话与功能 id、`isLockedView`/`editBlocked`/`renderVersionPanel`/`node-upgrade-hint`/`markerSignature`、各编辑入口 `function_body` 含 `editBlocked()`、`moduleNode` 旧片段与 `bindingBadge`/`node-upgrade-hint`、`#version-copy`/`#version-detach` 默认 hidden、`subgraphPort` 含 `data-port-label`、`layoutScope` 新签名、帮助/README 关键词（旧断言保持，layoutScope 行除外）。
  - `tests/js/layout.test.mjs` 加 `bound subgraph uses portHints order and labels only when consistent`（重排→`module.inputs`/`inputLabels`/`portY`；缺/多/错向回退=无 hint；旧三参调用与旧测试一致）；`tests/js/subgraph.test.mjs` 加 hint 缺端口省略。
- [ ] **Step 2: 写红端到端** `tests/test_app_e2e_subgraphs.py`（真实 socket+临时目录+显式 `library_dir`）：
  - `test_old_model_behavior_and_no_empty_index`
  - `test_acceptance_publish_insert_two_models_move_copy_restart`（两模型+重启；model+索引搬目录仍钉版、只搬 model→普通子图；暂移图库仍可开/编辑/保存、`portOrder` 显示名/次序可用、升级 404，找回恢复）
  - `test_acceptance_upgrade_a_keeps_b_and_versions_coexist`
  - `test_acceptance_output_protection_and_explicit_rebind`
  - `test_acceptance_rename_tamper_copy_detach_index_safety`
  - `test_stale_preview_concurrent_duplicate_and_save_recovery`
- [ ] **Step 3: 跑红** `node --test tests/js/layout.test.mjs tests/js/subgraph.test.mjs`、`$env:PYTHONPATH='src'; python -m unittest tests.test_app_static -v`、`$env:PYTHONPATH='src'; python -m unittest tests.test_app_e2e_subgraphs -v` → 红。
- [ ] **Step 4: 实现 Task 6 前端 + README**。
- [ ] **Step 5: 跑绿 + 全量**：`node --test tests/js/doc.test.mjs tests/js/layout.test.mjs tests/js/paths.test.mjs tests/js/routing.test.mjs tests/js/subgraph.test.mjs`、`$env:PYTHONPATH='src'; python -m unittest discover -s tests -v` 全 PASS；核对 `closest("input` 禁令、旧断言（layoutScope 行除外）、id 无 `port`。
- [ ] **Step 6: 真实浏览器验收**（临时模型/图库/脚本，`VARI_AI_LIBRARY_DIR` 指 `%TEMP%`，避开 8010；浅/深 1280×820、840×740 截图存 `%TEMP%`）：发布 v1、分类选版本插入两次并绑输入/新输出、徽标与 `↑ v2`、双击锁定只读（编辑/删除/拖线无效、面板含来源/依赖/有序端口）、升级未绑阻止→绑后应用→A v2/B v1 重启保持、解除可编辑、副本输出不冲突且原实例/读者不变、改名重开仍绑定、坏索引警告且按普通子图、`#save` 唯一强调按钮；停服务。
- [ ] **Step 7: 提交** `git add src/vari_ai/app/static/app.mjs src/vari_ai/app/static/index.html src/vari_ai/app/static/style.css src/vari_ai/app/static/layout.mjs README.md tests/test_app_static.py tests/js/layout.test.mjs tests/js/subgraph.test.mjs tests/test_app_e2e_subgraphs.py && git commit -m "feat: add instance versions, locked view and upgrade flow to the editor"`。

## 验收对照（Spec 1–9）

- 1 旧 v2 一致/不建空索引/无图库字段→T4/T6 旧模型测试 + T1/T3 校验。
- 2 发布 v1/跨模型/重启/搬目录/只复制模型→T3 搬移、T4 发布、T6 `test_acceptance_publish_insert_two_models_move_copy_restart`。
- 3 图库暂移/找回/缺算子分离→T5 `test_badge_and_resolve_binding_states`、T4 缺库、T2 算子。
- 4 v1 存续/v2 不改 v1/只升 A/两版并存→T3 CAS、T4 升级、T6 `test_acceptance_upgrade_a_keeps_b_and_versions_coexist`。
- 5 端口继承/重绑/改向/新输出/共用变量/算子/环与上限→T1 继承、T2 端口/算子/上限、T4 令牌。
- 6 移除/改绑被读输出→T2/T4 输出保护、T6 `test_acceptance_output_protection_and_explicit_rebind`。
- 7 两实例隔离/不俘获/遮蔽/无图库字段→T2 隔离、T1 快照、T4 edit-copy 输出。
- 8 索引安全/改名同步/无移动假设/锁定只读/副本解除不改源→T3 索引协调、T4 PUT/锁定/副本、T6 `test_acceptance_rename_tamper_copy_detach_index_safety`。
- 9 并发/幂等/陈旧预览/保存失败/只索引升级→T3 并发 CAS、T4 令牌/保存/pending、T6 `test_stale_preview_concurrent_duplicate_and_save_recovery`。
