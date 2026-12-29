"""Refresh local code dependencies and report documents that still need AI review."""

import argparse
import os
from pathlib import Path
import subprocess
import sys

from graphify.detect import classify_manifest_files, detect_incremental, load_manifest


def pending(root):
    # A Git hook can stamp the AST of a document without updating its meaning.
    scan = detect_incremental(root, kind="ast")
    code = (scan["new_files"].get("code", []) or scan.get("deleted_files")
            or scan.get("excluded_files") or scan.get("resolution_inputs_changed"))
    docs = {k: v for k, v in scan["files"].items() if k != "code" and v}
    changed, _ = classify_manifest_files(docs, load_manifest(root=root), kind="semantic")
    return bool(code), sorted(
        Path(f).relative_to(root).as_posix() for files in changed.values() for f in files
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Only check for changes")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    os.chdir(root)
    out = root / "graphify-out"
    if not (out / "graph.json").is_file() or not load_manifest(root=root):
        sys.exit("Missing Graphify index or manifest. In Codex run $graphify . --directed --no-viz")

    code, docs = pending(root)
    if code and not args.check:
        subprocess.run(
            [sys.executable, "-I", "-m", "graphify", "update", "."],
            env=dict(os.environ, GRAPHIFY_VIZ_NODE_LIMIT="0", GRAPHIFY_NO_TIPS="1"),
            check=True,
        )
        code, docs = pending(root)

    print(f"Graphify: code={'pending' if code else 'current'}, semantic_pending={len(docs)}")
    if docs:
        print(*docs, sep="\n")
        print("In Codex run $graphify . --update --directed --no-viz")
    if code and not args.check:
        sys.exit("Code changes remain after refresh. Check the Graphify log and working tree.")


if __name__ == "__main__":
    main()
