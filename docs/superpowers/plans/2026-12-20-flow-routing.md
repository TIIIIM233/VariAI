# 计算流与连线实施计划

基线 `5d541ee`。所有路径相对独立工作树。

1. 保存 `node tests/bench/native-routing.mjs` 基线。先用仅含合成数据的 JS 测试稳定复现局部绕远、长共线、交点和同层排序问题。
2. 在 `src/vari_ai/app/static/layout.mjs` 优化同列顺序；不改边界端口定义与位置存储。用 `tests/js/layout*.test.mjs` 检查端口、分支和排列稳定性。
3. 在 `routing.mjs` 增加邻近空隙候选、共线识别和有界冲突修复；不改 quick/worker 协议。用 `tests/js/routing*.test.mjs` 验证几何和工作量。
4. 在 `edge-bridges.mjs` 纯计算跨线桥，在 `edge-ui.mjs` 绘制时单独处理；覆盖曲线、端点、交点去重、手动编辑和命中。
5. 用同一合成图分开对照旧版、固定坐标新走线、重新排序后走线。运行前端全套、定向 Python 和多轮统一性能基准，检查并解决异常，再提交。
6. 仅向新目录交付已核验的便携包；离线核验资源、入口和技能，不执行打包产物。
