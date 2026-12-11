#!/usr/bin/env python3
"""Collect licenses from the locked macOS arm64 release dependency graph."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
import re
import struct
import subprocess


ROOT = Path(__file__).resolve().parents[1]
TARGET = "aarch64-apple-darwin"
OUT = ROOT / "THIRD_PARTY_NOTICES.txt"
LICENSES = ROOT / "licenses"
LICENSE_NAME = re.compile(
    r"^(license|licence|copying|notice|copyright|unlicense|ofl)(?:[. _-]|$)", re.I
)
CRATE = re.compile(r"^([^ ]+) v([^ \n]+)", re.M)
OBJC2_MISSING = {
    ("block2", "0.6.2"),
    ("dispatch2", "0.3.1"),
    ("objc2", "0.6.5"),
    ("objc2-app-kit", "0.3.2"),
    ("objc2-core-foundation", "0.3.2"),
    ("objc2-core-services", "0.3.2"),
    ("objc2-encode", "4.1.0"),
    ("objc2-exception-helper", "0.1.1"),
    ("objc2-foundation", "0.3.2"),
    ("objc2-web-kit", "0.3.2"),
}


def command(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True)


def license_paths(directory):
    return sorted(
        path for path in directory.iterdir()
        if path.is_file() and LICENSE_NAME.match(path.name)
    )


def license_text(path):
    text = path.read_text(encoding="utf-8-sig").strip()
    if not text:
        raise ValueError(f"Empty license file: {path}")
    return text


def npm_components():
    directories = command("npm", "ls", "--omit=dev", "--parseable", "--all").splitlines()
    for line in directories:
        directory = Path(line)
        if directory.resolve() == ROOT:
            continue
        pkg = json.loads((directory / "package.json").read_text(encoding="utf-8"))
        name, version = pkg["name"], pkg["version"]
        paths = license_paths(directory)
        if (name, version) == ("remark-math", "6.0.0") and not paths:
            paths = [LICENSES / "remark-math-6.0.0.txt"]
        texts = [license_text(path) for path in paths]
        if not texts:
            raise ValueError(f"Add upstream notices for npm:{name}@{version}")
        yield f"npm:{name}@{version}", pkg.get("license", "See included notice"), texts
        if name == "katex":
            metadata = font_notices(directory / "dist" / "fonts")
            yield f"KaTeX fonts bundled with npm:{name}@{version}", "OFL-1.1", [
                metadata + "\n\n" + license_text(LICENSES / "OFL-1.1.txt"),
                license_text(LICENSES / "katex-fonts-MIT.txt"),
            ]


def font_notices(directory):
    notices = set()
    for path in sorted(directory.glob("*.ttf")):
        raw = path.read_bytes()
        table_count = struct.unpack_from(">H", raw, 4)[0]
        name_offset = next(
            struct.unpack_from(">I", raw, offset + 8)[0]
            for offset in range(12, 12 + 16 * table_count, 16)
            if raw[offset:offset + 4] == b"name"
        )
        _, names, strings = struct.unpack_from(">HHH", raw, name_offset)
        for i in range(names):
            platform, _, _, key, length, offset = struct.unpack_from(
                ">HHHHHH", raw, name_offset + 6 + 12 * i
            )
            if key != 13 or platform not in (0, 3):
                continue
            start = name_offset + strings + offset
            notice = raw[start:start + length].decode("utf-16be").strip()
            if "SIL Open Font License, Version 1.1" not in notice:
                raise ValueError(f"Unexpected font license at {path}")
            notices.add(notice)
    if not notices:
        raise ValueError(f"Missing font notices at {directory}")
    return "\n\n".join(sorted(notices))


def rust_components():
    flags = ("--locked", "--manifest-path", "src-tauri/Cargo.toml")
    tree = command("cargo", "tree", *flags, "--target", TARGET, "--no-default-features",
                   "-e", "normal", "--prefix", "none")
    dependencies = set(CRATE.findall(tree))
    metadata = json.loads(command("cargo", "metadata", *flags, "--no-default-features",
                                  "--filter-platform", TARGET, "--format-version", "1"))
    for pkg in metadata["packages"]:
        name, version = pkg["name"], pkg["version"]
        key = (name, version)
        if pkg["source"] is None or key not in dependencies:
            continue
        directory = Path(pkg["manifest_path"]).parent
        paths = set(license_paths(directory))
        if pkg["license_file"]:
            paths.add(directory / pkg["license_file"])
        if not paths:
            if key == ("alloc-stdlib", "0.3.0"):
                paths.add(LICENSES / "alloc-stdlib-0.3.0.txt")
            elif key in OBJC2_MISSING:
                paths.update([LICENSES / "objc2-LICENSE.md", LICENSES / "MIT-template.txt"])
            elif key == ("selectors", "0.41.0"):
                paths.add(LICENSES / "MPL-2.0.txt")
            else:
                raise ValueError(f"Add upstream notices for crate:{name}@{version}")
        texts = [license_text(path) for path in sorted(paths)]
        if pkg["license"] and "MPL-2.0" in pkg["license"]:
            texts.append(
                f"The source code for {name} {version} is available under the MPL 2.0 at:\n"
                f"https://crates.io/api/v1/crates/{name}/{version}/download"
            )
        yield f"crate:{name}@{version}", pkg["license"] or f"See {pkg['license_file']}", texts


def generate():
    inventory = {}
    used_by = defaultdict(set)
    for label, license_id, texts in [*npm_components(), *rust_components()]:
        inventory[label] = license_id
        for text in texts:
            used_by[text].add(label)
    lines = [
        "Typo — Third-party license notices",
        "",
        f"Dependency inventory for {TARGET}.",
        "Includes installed production npm dependencies, bundled KaTeX fonts and Rust",
        "normal dependency notices. Build, test and optional native-test dependencies are excluded.",
        "Dependencies with a choice of licenses retain their upstream license expressions below.",
        "See licenses/SOURCES.md in the repository for supplemental notices.",
        "",
        "Dependency inventory",
    ]
    for label, license_id in sorted(inventory.items()):
        lines.append(f"{label} — {license_id}")
    for text, labels in sorted(used_by.items(), key=lambda item: (min(item[1]), item[0])):
        lines += ["", "=" * 72, "Included for: " + ", ".join(sorted(labels)), "", text]
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Fail if the committed notices are stale")
    options = parser.parse_args()
    generated = generate()
    if options.check:
        if not OUT.exists() or OUT.read_text(encoding="utf-8") != generated:
            raise SystemExit("THIRD_PARTY_NOTICES.txt is stale. Run python3 scripts/third-party-notices.py.")
    else:
        OUT.write_text(generated, encoding="utf-8")
    print(f"{OUT.name}: {len(generated.encode('utf-8'))} bytes")


if __name__ == "__main__":
    main()
