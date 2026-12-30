#!/usr/bin/env python3
"""Package the extension as an XPI and sanity-check its manifest.

Only Python's standard library is used. The archive is deterministic: the
same extension files always produce the same bytes.
"""

from __future__ import annotations

import argparse
import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXTENSION = ROOT / "extension"


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def check_manifest(manifest: dict) -> list[str]:
    errors: list[str] = []

    def require_file(relative: str, context: str) -> None:
        if not (EXTENSION / relative).is_file():
            errors.append(f"{context}: missing extension/{relative}")

    if manifest.get("manifest_version") != 3:
        errors.append("manifest_version must be 3")
    if not manifest.get("name"):
        errors.append("name is required")
    version = manifest.get("version")
    if not isinstance(version, str) or not version or not all(part.isdigit() for part in version.split(".")):
        errors.append("version must look like 1.2.3")

    gecko = manifest.get("browser_specific_settings", {}).get("gecko", {})
    if not gecko.get("id"):
        errors.append("browser_specific_settings.gecko.id is required")
    if not gecko.get("strict_min_version"):
        errors.append("browser_specific_settings.gecko.strict_min_version is required")
    if "data_collection_permissions" not in gecko:
        errors.append("data_collection_permissions disclosure is required for new AMO submissions")

    background = manifest.get("background", {})
    for script in background.get("scripts", []):
        require_file(script, "background.scripts")
    if background.get("service_worker"):
        errors.append("Firefox uses background.scripts, not background.service_worker")

    for index, content_script in enumerate(manifest.get("content_scripts", [])):
        for script in content_script.get("js", []):
            require_file(script, f"content_scripts[{index}].js")
        for style in content_script.get("css", []):
            require_file(style, f"content_scripts[{index}].css")
        if not content_script.get("matches"):
            errors.append(f"content_scripts[{index}].matches is required")

    action = manifest.get("action", {})
    if action.get("default_popup"):
        require_file(action["default_popup"], "action.default_popup")
    for size, icon in action.get("default_icon", {}).items():
        require_file(icon, f"action.default_icon.{size}")
    if action.get("default_icon") is None:
        errors.append("action.default_icon is required")

    options_page = manifest.get("options_ui", {}).get("page")
    if options_page:
        require_file(options_page, "options_ui.page")
    else:
        errors.append("options_ui.page is required")

    icons = manifest.get("icons", {})
    if not icons:
        errors.append("icons are required")
    for size, icon in icons.items():
        require_file(icon, f"icons.{size}")

    for entry in manifest.get("web_accessible_resources", []):
        for resource in entry.get("resources", []):
            require_file(resource, "web_accessible_resources")

    required_permissions = {"alarms", "declarativeNetRequest", "storage"}
    missing_permissions = required_permissions - set(manifest.get("permissions", []))
    if missing_permissions:
        errors.append(f"missing required permissions: {sorted(missing_permissions)}")
    if "tabs" in manifest.get("permissions", []):
        errors.append("the 'tabs' permission is not needed and should not be requested")

    return errors


def build(output: Path | None = None) -> Path:
    manifest_path = EXTENSION / "manifest.json"
    manifest = read_json(manifest_path)
    errors = check_manifest(manifest)
    if errors:
        raise SystemExit("Manifest validation failed:\n" + "\n".join(f"  - {error}" for error in errors))

    version = manifest["version"]
    if output is None:
        output = ROOT / "dist" / f"site-scheduler-{version}.xpi"
    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)

    files = sorted(path for path in EXTENSION.rglob("*") if path.is_file())
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path in files:
            arcname = path.relative_to(EXTENSION).as_posix()
            if arcname.startswith(".") or "/." in arcname or "__pycache__" in path.parts:
                continue
            info = zipfile.ZipInfo(arcname, date_time=(2020, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, path.read_bytes(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)

    return output


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="write the XPI to this path instead of dist/")
    args = parser.parse_args()
    path = build(args.output)
    print(path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
