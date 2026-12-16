"""User help contract for read-only subgraph expansion and one-level release."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
README = ROOT / "README.md"
STATIC = ROOT / "src" / "vari_ai" / "app" / "static"
HEADING = "## 展开子图与释放到上一级"


class SubgraphHelpContractTests(unittest.TestCase):
    """README help must match the real UI labels and the real safety rules."""

    @classmethod
    def setUpClass(cls):
        cls.readme = README.read_text(encoding="utf-8")
        match = re.search(
            r"^" + re.escape(HEADING) + r"\s*$.*?(?=^## |\Z)",
            cls.readme,
            re.S | re.M,
        )
        if match is None:
            raise AssertionError("README 缺少独立的展开/释放说明小节")
        cls.section = match.group(0).strip()
        cls.lines = cls.section.splitlines()

    def test_section_is_standalone_concise_and_old_canvas_section_is_intact(self):
        self.assertLessEqual(len(self.lines), 24, "新增小节应保持简洁")
        direct = re.search(r"^## 直接操作画布\s*$.*?(?=^## |\Z)", self.readme, re.S | re.M)
        self.assertIsNotNone(direct, "README 直接操作画布章节缺失")
        old = direct.group(0)
        self.assertLessEqual(len(old.strip().splitlines()), 30)
        # 旧的「只读与防打扰」条目必须原样保留，并在新小节之前留一个空行。
        self.assertIn("- **只读与防打扰**：", old)
        self.assertIn("已选对象被面板挡住时会尽量滚回可见。\n\n" + HEADING, self.readme)

    def test_four_actions_are_real_ui_labels_and_documented(self):
        ui = (STATIC / "index.html").read_text(encoding="utf-8")
        ui += (STATIC / "canvas-menu.mjs").read_text(encoding="utf-8")
        for label in ("展开子图", "收起子图", "递归展开", "释放到上一级"):
            self.assertIn(label, ui, f"界面缺少按钮「{label}」")
            self.assertIn(label, self.section, f"README 未说明按钮「{label}」")

    def test_read_only_preview_differs_from_enter_edit_and_detach(self):
        for word in ("只读", "层级", "连线", "双击", "进入", "编辑",
                     "解除关联", "普通子图", "只解一层", "嵌套子图", "保留"):
            self.assertIn(word, self.section, word)
        self.assertNotIn("面包屑", self.section)  # 面包屑只返回祖先，不能用来进入子图。

    def test_example_automatic_rename_and_guards(self):
        for word in ("例如", "重名", "自动改名", "_2",):
            self.assertIn(word, self.section, word)

    def test_confirmation_cancel_and_protection(self):
        for word in ("确认", "取消", "Esc", "不改模型、布局或历史",
                     "锁定", "绑定", "草稿", "拒绝", "原因"):
            self.assertIn(word, self.section, word)
        confirm = next(line for line in self.lines if "取消" in line)
        self.assertIn("详情", confirm)  # 选中子图后的详情按钮
        self.assertIn("右键", confirm)  # 右键子图菜单也可触发

    def test_undo_redo_save_and_preview_is_not_persisted_or_editable(self):
        for word in ("Ctrl+Z", "Ctrl+Y", "Ctrl+Shift+Z", "撤销", "重做",
                     "保存", "Ctrl+S", "不改模型、布局或历史", "刷新", "不写盘"):
            self.assertIn(word, self.section, word)
        preview = next(line for line in self.lines if "临时展开" in line)
        self.assertIn("只读", preview)
        # 明确防止把临时展开说成可编辑或可保存。
        for overclaim in ("展开后可编辑", "展开后直接编辑", "临时展开会保存"):
            self.assertNotIn(overclaim, self.section)


if __name__ == "__main__":
    unittest.main()
