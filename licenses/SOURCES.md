# Supplemental license sources

`scripts/third-party-notices.py` uses the installed production npm graph and locked macOS arm64 Cargo normal-dependency graph. The result is a conservative inventory. It retains notices for production dependencies even when the bundler may remove some of their code.

Some published packages omit a standalone license document. These snapshots record the upstream text or governing license:

| Local entry | Source |
| --- | --- |
| `alloc-stdlib-0.3.0.txt` | [Dropbox rust-alloc-no-stdlib license at the crate's published source revision](https://github.com/dropbox/rust-alloc-no-stdlib/blob/0a81fd6928ea3b33c8cd484aa4575d50ffb98012/LICENSE) |
| `remark-math-6.0.0.txt` | [remark-math license at the npm package's published Git revision](https://github.com/remarkjs/remark-math/blob/d5d0660b150810a535bbb07eac6cc96a4510aa24/license) |
| `objc2-LICENSE.md` | [objc2 upstream licensing note](https://github.com/madsmtm/objc2/blob/7b1abfd750a2cacaea71d6a56ecfb83cb7de560b/LICENSE.md). The generator includes this note and standard MIT terms for locked objc2-family crates that omit a standalone text. |
| `MIT-template.txt` | [SPDX standard MIT license text](https://github.com/spdx/license-list-data/blob/v3.28.0/text/MIT.txt) |
| `MPL-2.0.txt` | [SPDX MPL 2.0 text](https://github.com/spdx/license-list-data/blob/v3.28.0/text/MPL-2.0.txt). The bundled dependency inventory includes the [unmodified source for selectors 0.41.0](https://crates.io/api/v1/crates/selectors/0.41.0/download). |
| `OFL-1.1.txt` | [SIL Open Font License official text](https://openfontlicense.org/documents/OFL.txt), from the license heading onward. The generator precedes it with copyright and Reserved Font Names extracted from the actual KaTeX TTF metadata. |
| `katex-fonts-MIT.txt` | [KaTeX font repository MIT notice](https://github.com/KaTeX/katex-fonts/blob/56e79c93c88c9054b017cc92e496b383e0bf82d7/LICENSE) |

After changing the dependencies or bundled fonts, run `npm ci`, then `python3 scripts/third-party-notices.py` from an Apple Silicon Mac with Rust installed. Inspect new license sources when the generator reports a dependency without a notice. Commit the generated `THIRD_PARTY_NOTICES.txt` with the dependency changes. CI checks that the file can be regenerated.
