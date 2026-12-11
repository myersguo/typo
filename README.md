# Typo

[简体中文](README.zh-CN.md)

Typo is a local Markdown editor for Apple Silicon Macs. Write beside a live preview, or work with several files in the same window.

## Features

- Markdown source, live preview, and split views with synchronized scrolling.
- Syntax highlighting, Mermaid diagrams, and KaTeX equations.
- Tabs, side-by-side file panes, and a file tree with create and rename actions.
- Local draft recovery, external-change detection, and preservation of UTF-8 BOMs and mixed line endings.
- English and Simplified Chinese, light and dark themes, and relative links within authorized folders.

## Install

On an Apple Silicon Mac with the Xcode Command Line Tools, install with Homebrew. Homebrew builds Typo locally.

```sh
xcode-select --install # If the tools are not already installed
brew install myersguo/tap/typo
typo
```

Run `typo path/to/file.md` to open a document. [GitHub Releases](https://github.com/myersguo/typo/releases) provides source archives and a `SHA256SUMS` file. Signed and notarized DMGs will be listed on their release pages.

The app bundle declares macOS 13 as its minimum. Native tests have run on macOS 26.5.2. The editor supports UTF-8 text files up to 32 MiB and can hand supported binary documents off to their macOS default viewers.

## Develop locally

You'll need an Apple Silicon Mac, Xcode Command Line Tools, Node.js 22.12 or later, and Rust 1.92 or later.

```sh
npm ci
npm run tauri dev
```

## Run checks

```sh
npm test
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --lib -- -D warnings
python3 scripts/third-party-notices.py --check
```

See the [release guide](RELEASING.md) for native UI tests, packaging, signing, and publishing.

## License

Typo is available under the [MIT License](LICENSE). See [Third-party notices](THIRD_PARTY_NOTICES.txt) for dependency and font licenses.
