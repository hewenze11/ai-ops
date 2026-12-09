"""Release regressions: validate the installed UI entry point, not just HTTP 200.

The console is a prebuilt SPA now, so the release contract is shorter but
sharper: the shell that ships must point at bundles that also ship, those
bundles must be cacheable forever, and the shell itself must never be cached or
a new deploy would keep serving the old asset names.
"""
import hashlib
import re

from fastapi.testclient import TestClient

from ai_ops.app import create_app
from ai_ops.console import console_dir

ADMIN = "console-release-test-only-1234567890"


def test_ui_release_matches_installed_files_and_revalidates(tmp_path):
    client = TestClient(create_app(str(tmp_path / "control.db"), ADMIN))
    page = client.get("/")
    assert page.status_code == 200
    assert page.headers["cache-control"] == "no-store"
    expected = hashlib.sha256((console_dir() / "index.html").read_bytes()).hexdigest()[:16]
    assert page.headers["x-ai-ops-ui-revision"] == expected
    assert ADMIN not in page.text

    urls = re.findall(r'(?:href|src)="(/assets/[^"]+)"', page.text)
    assert urls, "the shell must reference its bundles"
    for url in dict.fromkeys(urls):
        response = client.get(url)
        assert response.status_code == 200, url
        assert response.headers["cache-control"] == "public, max-age=31536000, immutable"
        assert response.content == (console_dir() / "assets" / url.rsplit("/", 1)[-1]).read_bytes()


def test_the_shell_only_references_bundles_that_shipped():
    """Catches a half-copied build: the shell names a file the image lacks."""
    shell = (console_dir() / "index.html").read_text(encoding="utf-8")
    urls = re.findall(r'(?:href|src)="(/assets/[^"]+)"', shell)
    missing = [u for u in dict.fromkeys(urls)
               if not (console_dir() / "assets" / u.rsplit("/", 1)[-1]).is_file()]
    assert not missing, missing


def test_the_bundle_carries_no_credential_and_no_legacy_console():
    bundle = b"".join(p.read_bytes() for p in (console_dir() / "assets").iterdir())
    assert ADMIN.encode() not in bundle
    assert b"__AI_OPS_UI_REVISION__" not in bundle


def test_unknown_behavior_endpoints_still_require_admin(tmp_path):
    client = TestClient(create_app(str(tmp_path / "control.db"), ADMIN))
    for path in ("/api/v1/roles", "/api/v1/console/tasks", "/api/v1/console/overview"):
        assert client.get(path).status_code in (401, 403)
    assert client.get("/").status_code == 200
