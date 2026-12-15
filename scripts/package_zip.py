from __future__ import annotations

import json
from pathlib import Path
import zipfile

ROOT_DIR = Path(__file__).resolve().parent.parent
EXCLUDED_DIR_NAMES = {"__pycache__"}
EXCLUDED_SUFFIXES = {".pyc", ".pyo"}
EXCLUDED_FILE_NAMES = {".DS_Store", "Thumbs.db"}


def collect_extension_files(root_dir: Path) -> list[tuple[Path, str]]:
    files: list[tuple[Path, str]] = []
    manifest_file = root_dir / "manifest.json"
    if not manifest_file.is_file():
        raise FileNotFoundError(f"manifest.json not found at {manifest_file}")
    files.append((manifest_file, "manifest.json"))

    for folder_name in ("icons", "src"):
        folder = root_dir / folder_name
        if not folder.is_dir():
            raise FileNotFoundError(f"Required extension directory not found: {folder}")
        for path in sorted(folder.rglob("*")):
            if not path.is_file():
                continue
            rel = path.relative_to(root_dir)
            if any(part in EXCLUDED_DIR_NAMES for part in rel.parts):
                continue
            if path.suffix.lower() in EXCLUDED_SUFFIXES or path.name in EXCLUDED_FILE_NAMES:
                continue
            files.append((path, rel.as_posix()))

    return files


def main() -> int:
    manifest = json.loads((ROOT_DIR / "manifest.json").read_text(encoding="utf-8"))
    version = str(manifest.get("version") or "0.0.0").strip()

    dist_dir = ROOT_DIR / "dist"
    dist_dir.mkdir(parents=True, exist_ok=True)
    zip_path = dist_dir / f"x-profile-media-saver-v{version}.zip"

    entries = collect_extension_files(ROOT_DIR)
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for src_path, arcname in entries:
            zf.write(src_path, arcname)

    size_bytes = zip_path.stat().st_size
    print(f"Created: {zip_path}")
    print(f"Files: {len(entries)}, Size: {size_bytes} bytes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
