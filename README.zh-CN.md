# Typo

[English](README.md)

Typo 是一个 Apple Silicon macOS 的本地 Markdown 编辑器。可以边写边预览，也可以在同一窗口打开多个文件。

## 功能

- Markdown 源码、预览和双栏模式，支持同步滚动、语法高亮、Mermaid 图表和 KaTeX 公式。
- 多标签页、文件分屏和目录树，支持新建与重命名文件和文件夹。
- 保留 UTF-8 文件的 BOM 和混合行尾，支持本地草稿恢复和外部修改冲突提示。
- 支持中英文界面、浅色和深色主题，以及当前目录或已授权工作区内的相对文件链接。
- 文件和草稿保存在本机。

## 安装与兼容性

在 Apple Silicon Mac 上安装 Xcode Command Line Tools，然后通过 Homebrew 从源码构建：

```sh
xcode-select --install # 如果尚未安装
brew install myersguo/tap/typo
typo
```

也可以运行 `typo 文件.md` 打开文件。[GitHub Releases](https://github.com/myersguo/typo/releases) 提供源码压缩包和 `SHA256SUMS`。签名并公证的 DMG 将在对应发布中提供。

目前发布目标是 Apple Silicon。安装包声明的最低系统版本为 macOS 13，原生验证目前在 macOS 26.5.2 完成。文档编辑以 UTF-8 文本为主，单文件上限为 32 MiB。支持由 macOS 已关联的查看器打开部分二进制文件。

## 本地开发

需要 Apple Silicon Mac、Xcode Command Line Tools、Node.js 22.12 或更新版本，以及 Rust 1.92 或更新版本。

```sh
npm ci
npm run tauri dev
```

## 本地验证

```sh
npm test
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --lib -- -D warnings
python3 scripts/third-party-notices.py --check
```

原生界面测试、安装包构建和发布步骤见 [发布说明](RELEASING.md)。

## 许可

Typo 使用 [MIT 许可证](LICENSE)。第三方依赖和字体适用各自的许可，详见 [第三方许可声明](THIRD_PARTY_NOTICES.txt)。
