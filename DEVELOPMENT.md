# Eidos 本地开发

本文说明开发环境、安装、启动、常用检查与构建入口。过去的专题配置、人工验收与打包细节保存在 [开发参考存档](docs/development/README.md)，内容已冻结，可能与当前实现不一致。

## 环境要求

- 开发者需要 Node.js 22.12.0 或更高版本、pnpm 11 和 uv。macOS 开发使用 Python 3.11 或 3.12。Windows 预览使用 Windows 11 x64、本地 NTFS 和 Python 3.12.4 或更高的 3.12 修订版。
- 原生 Sandbox 验证需要 `/usr/bin/sandbox-exec`。
- Runtime Bundle 与 DMG 构建需要 Apple Silicon macOS。

## 安装与启动

开发者在仓库根目录运行：

```bash
pnpm install
uv sync --locked
pnpm start
```

`uv sync --locked` 创建仓库 `.venv`。`pnpm start` 先构建 Preload、Main 和 Renderer，再启动 Electron。源码 Runtime 在 macOS 使用 `.venv/bin/python`，在 Windows 使用 `.venv\Scripts\python.exe`。开发者在 Windows 可用 `uv sync --locked --python 3.12` 选择解释器。

开发者调试文档 Skill 脚本时，可以运行 `uv sync --locked --group document-skills` 安装对应的开发依赖。正式 App 保留核心解释器，文档扩展依赖由 Eidos 准备到 `~/Eidos/Resource/`。开发者在 Eidos 内验收这四个 Skill 前，需要先运行 `pnpm build:runtime:mac`，以生成依赖清单与资源索引；开发依赖 group 本身不提供发布绑定。

## 隔离开发数据

开发者可以同时指定独立的数据目录与 Projectless 工作空间，避免测试写入日常使用目录：

```bash
EIDOS_DATA_DIR=/private/tmp/eidos-dev-data EIDOS_PROJECTLESS_ROOT=/private/tmp/eidos-dev-workspaces pnpm start
```

| 变量 | 用途 |
| --- | --- |
| `EIDOS_DATA_DIR` | 指定 Runtime 数据目录。 |
| `EIDOS_PROJECTLESS_ROOT` | 指定无项目工作空间根目录；它不受 `EIDOS_DATA_DIR` 控制。 |
| `EIDOS_PYTHON` | 用绝对路径覆盖源码开发使用的 Python。 |

## 常用检查

开发者优先选择与改动直接相关的测试文件。

| 命令 | 用途 |
| --- | --- |
| `pnpm check:python` | 执行 Python 静态检查、架构规则（`pnpm lint:architecture`）与依赖检查、审计。 |
| `pnpm test:contracts` | 检查 Python / TypeScript 协议契约，并确认生成的 TypeScript 契约与 Python DTO 一致。 |
| `pnpm build` | 构建 Desktop，并执行对应类型检查。 |
| `git diff --check` | 检查 Diff 中的空白错误。 |

开发者根据实际改动补充原生或生命周期检查：

```bash
pnpm test:seatbelt-native
pnpm test:electron-smoke
```

## 构建与打包

| 命令 | 用途 |
| --- | --- |
| `pnpm build` | 构建源码 Desktop。 |
| `pnpm build:runtime:mac` | 构建独立 macOS arm64 Runtime Bundle。 |
| `pnpm package:mac` | 生成本地未签名 DMG；流程包含完整回归与原生检查。 |
| `pnpm package:mac:release` | 生成签名发布包；流程需要 Apple 签名与公证凭据。 |
| `pnpm build:runtime:win` | 在 Windows x64 构建独立 Runtime 以及随包提供的浏览器和文档资源。 |
| `pnpm package:win` | 在 Windows x64 构建 NSIS 安装包。 |

构建 Windows Runtime 还需要 Rustup、MSVC C++ x64 工具和 Windows SDK。
