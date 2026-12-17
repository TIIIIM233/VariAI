# VariAI Windows 每用户安装包构建（task-215）

仅用 Windows 自带工具把 `dist/VariAI` 成品目录打成真正的 per-user 单文件 x64 MSI：`WindowsInstaller.Installer` COM + `makecab.exe`。不依赖 WiX/NSIS/Inno，不安装第三方软件，不改系统。

## 一键构建命令

在工作树根目录（`.worktrees/variai-flow`）由打包任务先产出 `dist/VariAI/`（PyInstaller onefile `VariAI.exe`、两份中文 HTML、`AI编辑说明书.md`、`Starter.json`、`快速开始.txt`、`第三方许可/` 等，保留子目录与中文文件名），然后：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop/installer/build_msi.ps1 -DistDir dist/VariAI -OutMsi dist/VariAI-Setup-x64.msi -ProductVersion 0.1.0
```

- `-ProductVersion` 默认 `0.1.0`（与 pyproject 一致，不发 0.0.0 占位）；`-ProductName VariAI`、`-Manufacturer VariAI`、`-ProductLanguage 2052` 均有默认值。
- ProductCode 每次构建自动生成 GUID；需要固定产品码时传 `-ProductCode '{GUID}'`。Package Code（摘要流 Revision Number）始终重新生成。
- **不覆盖已有成品**：若 `-OutMsi` 已存在，脚本直接报错退出，不删除、不覆盖；需要重建请先手动移走旧 MSI。
- 产物为 `dist/VariAI-Setup-x64.msi`（单文件、内嵌 cab；中文文件名/目录名按代码页 936 存储）。

## 安装包行为（契约）

- **纯当前用户**：Property 表不写 `ALLUSERS=1/2`、不写 `MSIINSTALLPERUSER`；安装上下文为 per-user，安装器在 per-user 上下文把 `ALLUSERS` 重置为空字符串。不请求 UAC 提权，不写机器级目录或 HKLM 注册表。
- **安装目录**：`%LOCALAPPDATA%\Programs\VariAI`（Directory 链 `LocalAppDataFolder -> Programs(LOCALPROGRAMS) -> VariAI(INSTALLDIR)`）。`VariAI.exe` 与全部手册、示例、许可同目录。
- **快捷方式**：桌面 `DesktopFolder` 与开始菜单程序目录 `ProgramMenuFolder`（Windows Installer 标准属性，非自造名）各一个非播发快捷方式，目标为 `[#VariAI.exe 的 File 键]`，工作目录为 `INSTALLDIR`。**不夺取 `.json` 关联**：不写 Extension/ProgId/Class/MIME/Registry 任何行。
- **不自动启动程序**：无启动类自定义动作；InstallExecuteSequence 只做成本核算、文件/快捷方式、产品注册与标准卸载动作。
- **正常 Windows 卸载**：设置-应用或 `msiexec /x {ProductCode}` 卸载；RemoveShortcuts/RemoveFiles/RemoveFolders 与产品注册反注册由标准序列完成，只删除 MSI 安装清单内的文件、目录与快捷方式，并提供正常 ARP 卸载入口。
- **用户数据保留**：运行期数据目录 `%LOCALAPPDATA%\VariAI`（Welcome.json、Projects、图库等）与安装目录 `%LOCALAPPDATA%\Programs\VariAI` 是两个不同路径；MSI 数据包不包含、Directory/File 表不引用、也没有 RemoveFile/RemoveFolder 指向 `%LOCALAPPDATA%\VariAI` 或用户自选模型，因此卸载与升级都不删除模型、图库和用户数据。
- **x64 标记**：摘要流 Template 为 `x64;2052`、PageCount(PID 14)=200、WordCount(PID 15)=10（内嵌压缩 cab + 短 cab 名）；Component `Attributes=256`（64 位组件）。

## 只读校验

verify_msi.ps1 以只读方式打开 MSI（OpenDatabase mode 0），输出单个 JSON；checks 含 x64Template、purePerUser、installChainOk、userShortcuts、associationFree、dataDirNotManaged、embeddedCabinet、countsConsistent。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop/installer/verify_msi.ps1 -MsiPath dist/VariAI-Setup-x64.msi
```

## 隔离测试（stdlib unittest，不依赖 pytest）

tests/test_portable_installer.py 仅用标准库：TemporaryDirectory 造假成品（含中文文件名与子目录），构建 MSI，只读校验，再执行 msiexec /a /qn TARGETDIR=<临时空目录> 做无注册行政提取，断言中文相对路径与字节一致，并断言对已存在成品重复构建会拒绝覆盖。全程不 /i 安装、不注册、不卸载本机。

```powershell
python -m unittest discover -s tests -p test_portable_installer.py -v
# 或直接： python tests/test_portable_installer.py
```

## 离线验收方案（干净真机/VM，标准用户，无 UAC）

1. 干净 Windows 10/11 x64，标准用户双击 VariAI-Setup-x64.msi（或 msiexec /i VariAI-Setup-x64.msi /qn）。确认无提权；安装到 %LOCALAPPDATA%\Programs\VariAI；VariAI.exe、两份中文 HTML、AI编辑说明书.md、Starter.json、快速开始.txt、第三方许可 与子目录齐全。
2. 桌面与开始菜单（ProgramMenuFolder）出现 VariAI 快捷方式；双击打开 GUI；把已有模型 .json 拖到 EXE/快捷方式上可打开。
3. 默认应用中 .json 关联未被改动（安装包不声明 Extension/ProgId）。
4. 设置-应用卸载 VariAI：安装目录文件、快捷方式与 ARP 注册被清除；%LOCALAPPDATA%\VariAI 数据、图库与用户模型 .json 保留。
5. 覆盖安装/升级后用户数据仍在。

无注册行政提取（开发/CI 安全）：msiexec /a VariAI-Setup-x64.msi /qn TARGETDIR=C:\Temp\VariAIAdmin；查看 <TARGETDIR>\Programs\VariAI\... 即成品布局；该操作不写 ARP、不建快捷方式、不注册产品。自动化测试已在 TemporaryDirectory 内执行同一提取并校验中文路径与字节。

## 安全与边界

- 构建脚本本身不安装/注册/卸载产品，不运行 UAC，不改全局证书、签名或策略，不自动启动程序。
- makecab 的 setup.inf/setup.rpt 等副产物只生成在专用 GUID 临时工作目录；Push-Location 把 cwd 限定到该目录，DDF 使用相对 stage/cab 路径（规避非 ASCII Temp 路径变问号）；trap 仅在 $work 为本脚本创建、位于系统 Temp 且目录名匹配 variai-msi-* 时才清理，正常结束与失败路径都会移除；副产物不会落在仓库或 dist。
- 仅使用 Windows 内置 WindowsInstaller COM 与 makecab，无第三方运行时依赖。应用自身的第三方许可由打包任务放入 payload 的 第三方许可/ 目录，不由本脚本生成。
- 不在开发机真实安装/卸载；实物构建与 VM 验收由打包/验收任务执行。实物构建命令即上方 dist/VariAI 到 dist/VariAI-Setup-x64.msi。