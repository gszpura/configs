#!/usr/bin/env python3
"""Upload an XPI to Mozilla Add-ons and download the signed unlisted copy.

This talks directly to the AMO API using Python's standard library, so no
Node, npm or web-ext installation is needed. Credentials come from the
environment and are never written to disk by this script:

    AMO_API_KEY=user:12345:67 AMO_API_SECRET=... python3 scripts/sign_amo.py dist/site-scheduler-0.1.0.xpi

The older WEB_EXT_API_KEY / WEB_EXT_API_SECRET names are also accepted.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

API_BASE = os.environ.get("AMO_BASE_URL", "https://addons.mozilla.org/api/v5").rstrip("/")
USER_AGENT = "scheduled-site-blocker-installer/0.1 (+local signing script)"


class SigningError(Exception):
    pass


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def credentials() -> tuple[str, str]:
    key = os.environ.get("AMO_API_KEY") or os.environ.get("WEB_EXT_API_KEY") or ""
    secret = os.environ.get("AMO_API_SECRET") or os.environ.get("WEB_EXT_API_SECRET") or ""
    if not key or not secret:
        raise SigningError(
            "AMO credentials are missing. Set AMO_API_KEY and AMO_API_SECRET.\n"
            "Create them at https://addons.mozilla.org/developers/addon/api/key/ and retry."
        )
    return key, secret


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def make_jwt(key: str, secret: str) -> str:
    now = int(time.time())
    header = b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    payload = b64url(
        json.dumps({"iss": key, "iat": now, "exp": now + 300}, separators=(",", ":")).encode("utf-8")
    )
    signing_input = f"{header}.{payload}".encode("ascii")
    signature = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    return f"{header}.{payload}.{b64url(signature)}"


def error_detail(body: bytes) -> str:
    text = body.decode("utf-8", "replace")
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return text[:2500]
    return json.dumps(data, indent=2, ensure_ascii=False)[:2500]


def api_request(
    method: str,
    path: str,
    *,
    key: str,
    secret: str,
    body: bytes | None = None,
    content_type: str | None = None,
    timeout: int = 180,
) -> dict:
    url = path if path.startswith("https://") else f"{API_BASE}/{path.lstrip('/')}"
    headers = {
        "Authorization": f"JWT {make_jwt(key, secret)}",
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
    }
    if content_type:
        headers["Content-Type"] = content_type
    request = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            data = response.read()
    except urllib.error.HTTPError as error:
        raise SigningError(
            f"AMO {method} {path} failed with HTTP {error.code}:\n{error_detail(error.read())}"
        ) from error
    except urllib.error.URLError as error:
        raise SigningError(f"Could not reach AMO at {url}: {error.reason}") from error

    if not data:
        return {}
    try:
        return json.loads(data.decode("utf-8"))
    except json.JSONDecodeError as error:
        raise SigningError(f"AMO returned a non-JSON response for {method} {path}") from error


def multipart_upload(xpi_path: Path) -> tuple[bytes, str]:
    boundary = f"----ScheduledSiteBlocker{secrets.token_hex(12)}"
    filename = xpi_path.name.replace('"', "")
    chunks: list[bytes] = []

    def add_line(value: str = "") -> None:
        chunks.append(value.encode("utf-8") + b"\r\n")

    add_line(f"--{boundary}")
    add_line('Content-Disposition: form-data; name="channel"')
    add_line()
    add_line("unlisted")
    add_line(f"--{boundary}")
    add_line(f'Content-Disposition: form-data; name="upload"; filename="{filename}"')
    add_line("Content-Type: application/x-xpinstall")
    add_line()
    chunks.append(xpi_path.read_bytes())
    add_line()
    add_line(f"--{boundary}--")
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def validation_lines(upload: dict) -> list[str]:
    messages = ((upload.get("validation") or {}).get("messages")) or []
    lines = []
    for message in messages[:25]:
        kind = message.get("type") or "message"
        text = message.get("message") or "(no message)"
        location = message.get("file") or ""
        if message.get("line"):
            location += f":{message.get('line')}"
        if message.get("column"):
            location += f":{message.get('column')}"
        suffix = f" [{location}]" if location else ""
        lines.append(f"  - {kind}: {text}{suffix}")
    if len(messages) > 25:
        lines.append(f"  … and {len(messages) - 25} more")
    return lines


def xpi_metadata(xpi_path: Path) -> tuple[str, str]:
    if not zipfile.is_zipfile(xpi_path):
        raise SigningError(f"{xpi_path} is not a ZIP/XPI file")
    with zipfile.ZipFile(xpi_path) as archive:
        try:
            manifest = json.loads(archive.read("manifest.json").decode("utf-8"))
        except KeyError as error:
            raise SigningError("manifest.json is missing from the XPI") from error
    guid = (manifest.get("browser_specific_settings") or {}).get("gecko", {}).get("id")
    if not guid:
        raise SigningError("The manifest has no browser_specific_settings.gecko.id")
    return guid, str(manifest.get("version") or "")


def sign(xpi_path: Path, output_path: Path, key: str, secret: str, approval_timeout: int) -> None:
    guid, version = xpi_metadata(xpi_path)
    log(f"Add-on: {guid} {version}")
    log("Uploading to Mozilla Add-ons (unlisted channel)…")

    body, content_type = multipart_upload(xpi_path)
    upload = api_request(
        "POST",
        "/addons/upload/",
        key=key,
        secret=secret,
        body=body,
        content_type=content_type,
    )
    upload_uuid = upload.get("uuid")
    if not upload_uuid:
        raise SigningError(f"AMO did not return an upload UUID: {upload}")

    log("Waiting for AMO validation…")
    validation_deadline = time.monotonic() + 300
    while True:
        detail = api_request("GET", f"/addons/upload/{upload_uuid}/", key=key, secret=secret)
        if detail.get("processed"):
            if not detail.get("valid"):
                lines = validation_lines(detail)
                raise SigningError(
                    "AMO validation failed:\n" + ("\n".join(lines) if lines else "  (no details returned)")
                )
            break
        if time.monotonic() >= validation_deadline:
            raise SigningError("Timed out waiting for AMO validation (5 minutes)")
        time.sleep(2)

    log("Submitting version for signing…")
    encoded_guid = urllib.parse.quote(guid, safe="@")
    submitted = api_request(
        "PUT",
        f"/addons/addon/{encoded_guid}/",
        key=key,
        secret=secret,
        body=json.dumps({"version": {"upload": upload_uuid}}).encode("utf-8"),
        content_type="application/json",
    )
    submitted_version = submitted.get("version") or {}
    version_id = submitted_version.get("id")
    if not version_id:
        raise SigningError(
            "AMO did not return the submitted version id. If this version already exists, "
            "bump the version in extension/manifest.json and rebuild."
        )

    log(f"Waiting for signed approval (version id {version_id}); unlisted approval can take a few minutes…")
    approval_deadline = time.monotonic() + approval_timeout
    next_status_log = 0.0
    while True:
        detail = api_request(
            "GET",
            f"/addons/addon/{encoded_guid}/versions/{urllib.parse.quote(str(version_id), safe='')}/",
            key=key,
            secret=secret,
        )
        file_info = detail.get("file") or {}
        status = file_info.get("status")
        file_url = file_info.get("url")
        if status == "public" and file_url:
            break
        if status in {"disabled", "rejected"}:
            raise SigningError(
                f"AMO did not sign the version (file status: {status}). "
                "Open the add-on's developer hub on addons.mozilla.org for details."
            )
        if time.monotonic() >= approval_deadline:
            raise SigningError(
                f"Timed out after {approval_timeout}s waiting for signing (last status: {status or 'unknown'}).\n"
                "The submission still exists on AMO. Re-running would submit the same version again, so "
                "check the add-on's developer hub before retrying."
            )
        if time.monotonic() >= next_status_log:
            log(f"  still waiting; status: {status or 'pending'}")
            next_status_log = time.monotonic() + 15
        time.sleep(2)

    log("Downloading the signed XPI…")
    request = urllib.request.Request(
        file_url,
        headers={
            "Authorization": f"JWT {make_jwt(key, secret)}",
            "User-Agent": USER_AGENT,
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=180) as response:
            signed_bytes = response.read()
    except urllib.error.HTTPError as error:
        raise SigningError(f"Downloading the signed XPI failed with HTTP {error.code}") from error
    except urllib.error.URLError as error:
        raise SigningError(f"Downloading the signed XPI failed: {error.reason}") from error

    output_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = output_path.with_suffix(output_path.suffix + ".part")
    temporary.write_bytes(signed_bytes)

    if not zipfile.is_zipfile(temporary):
        temporary.unlink(missing_ok=True)
        raise SigningError("AMO returned a file that is not a ZIP/XPI")
    with zipfile.ZipFile(temporary) as archive:
        names = set(archive.namelist())
        # AMO-signed packages carry their signature material under META-INF
        # (PKCS#7 .rsa/.sf and/or COSE .sig files). The archive we uploaded
        # has no META-INF directory at all.
        signatures = [name for name in names if name.startswith("META-INF/") and not name.endswith("/")]
    if not signatures:
        temporary.unlink(missing_ok=True)
        raise SigningError("Downloaded XPI has no Mozilla signature files; refusing to treat it as signed")
    temporary.replace(output_path)
    log(f"Signed XPI written to {output_path}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("xpi", type=Path, help="unsigned .xpi produced by scripts/build.py")
    parser.add_argument("--output", type=Path, help="where to write the signed XPI (default: <name>-signed.xpi)")
    parser.add_argument(
        "--approval-timeout",
        type=int,
        default=int(os.environ.get("AMO_APPROVAL_TIMEOUT", "900")),
        help="seconds to wait for AMO signing (default: 900, or $AMO_APPROVAL_TIMEOUT)",
    )
    args = parser.parse_args()

    xpi_path = args.xpi.resolve()
    if not xpi_path.is_file():
        print(f"error: XPI not found: {xpi_path}", file=sys.stderr)
        return 2
    output_path = (args.output or xpi_path.with_name(f"{xpi_path.stem}-signed.xpi")).resolve()

    try:
        key, secret = credentials()
        sign(xpi_path, output_path, key, secret, args.approval_timeout)
    except SigningError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nCancelled. The upload may still be processing on addons.mozilla.org.", file=sys.stderr)
        return 130

    print(output_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
