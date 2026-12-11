# 发布说明

## 本机验收

在 Apple Silicon Mac 上安装 Xcode Command Line Tools、Node.js 22.12 或更新版本、Rust 1.92 或更新版本及 Python 3。在干净检出中执行 [README 的验证命令](README.zh-CN.md#本地验证)。

用原生应用验证有未保存内容的文件、文件夹重命名、相对链接、退出和草稿恢复。下面的命令构建隔离的测试应用，然后运行原生界面用例。

```sh
npm run tauri build -- --debug --features native-test --bundles app \
  --config '{"identifier":"io.myersguo.typo.integration"}' -- --locked
TYPO_SKIP_IME_STEPS=1 npm run test:native
npm run test:workspace
npm run test:markdown-features
```

原生测试由 macOS 辅助功能驱动。部分用例会短暂使用 ANSI 键盘输入来操作系统文件选择器。测试以独立应用标识和临时目录运行，避免影响日常文件与草稿。复验真实拼音输入时，启用受支持的拼音输入法后运行 `npm run test:native`。

## 源码发布与 Homebrew

没有签名并公证的安装包时，GitHub Release 提供固定的源码归档。Homebrew tap 使用这个资产及其 SHA-256，在用户的 Mac 上构建应用。先提交源码并校验版本，再对同一个提交创建和推送标签。以下示例在临时目录生成归档，归档内容以 Git 已提交的文件为准。

```sh
version=$(node -p 'require("./package.json").version')
tag="v$version"
artifacts=$(mktemp -d)
git archive --format=tar --prefix="typo-$version/" "$tag" | gzip -n > "$artifacts/typo-$version-source.tar.gz"
(cd "$artifacts" && shasum -a 256 "typo-$version-source.tar.gz" > SHA256SUMS)
```

将源码归档和 `SHA256SUMS` 上传到对应 Release。同步更新 [Homebrew tap](https://github.com/myersguo/homebrew-tap) 的公式版本和校验和。签名 DMG 使用后续版本的正式发布流程。

## 打包

本机验证使用 ad-hoc 签名包。

```sh
bash scripts/package-macos.sh --local
```

脚本产生 `src-tauri/target/release-artifacts/typo_<version>_aarch64.dmg` 和 `SHA256SUMS`，并只读挂载 DMG 检查架构、版本、签名和许可声明。ad-hoc 包用于本机验证，GitHub 下载后的普通安装需要 Developer ID Application 签名和 Apple 公证。 [Tauri macOS 签名文档](https://v2.tauri.app/distribute/sign/macos/)

正式发布从 **Draft macOS release** 工作流手动开始。它要求选择 `main` 和指向同一个提交的既有版本标签。版本需与 `package.json`、`package-lock.json`、`src-tauri/Cargo.toml` 和 `src-tauri/tauri.conf.json` 一致。

在 GitHub 的 `macos-release` 环境中配置以下 secrets。开发证书与 App Store 分发证书适用的场景不同，此处使用 **Developer ID Application**。

| Secret | 用途 |
| --- | --- |
| `APPLE_CERTIFICATE` | 带私钥的 Developer ID Application `.p12` 文件的 Base64 |
| `APPLE_CERTIFICATE_PASSWORD` | 导出的 `.p12` 密码 |
| `APPLE_SIGNING_IDENTITY` | 证书的身份名称或签名标识 |
| `APPLE_API_KEY` | App Store Connect 团队 API Key ID |
| `APPLE_API_ISSUER` | 团队 API Issuer ID |
| `APPLE_NOTARY_PRIVATE_KEY` | 团队 API Key 的 `.p8` 私钥文件内容 |

工作流在临时钥匙串中导入证书，签名和公证应用及 DMG，随后只读挂载并复核 Gatekeeper、版本、架构和许可声明。构建任务权限为只读。后续任务验证文件的 SHA-256，再创建包含 DMG 和校验文件的 GitHub Release 草稿。审核者在草稿中审阅变更说明，下载 DMG，在受支持的 Mac 上完成从下载到首次启动的验证后发布。 [GitHub Actions 安装 Apple 证书](https://docs.github.com/en/actions/how-tos/deploy/deploy-to-third-party-platforms/sign-xcode-applications) · [Apple 公证文档](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)

如需在本机构建可分发包，先在本机钥匙串安装 Developer ID Application 证书，再设置 `APPLE_SIGNING_IDENTITY`、`APPLE_API_KEY`、`APPLE_API_ISSUER` 和指向受保护 `.p8` 文件的 `APPLE_API_KEY_PATH`，运行 `bash scripts/package-macos.sh --signed`。凭据通过钥匙串、环境和受保护文件管理。

## 第三方许可

依赖变更后用 `python3 scripts/third-party-notices.py` 更新清单，来源见 [许可源记录](licenses/SOURCES.md)。应用的 `Contents/Resources/` 与 DMG 顶层均随附项目许可证和第三方许可声明。
