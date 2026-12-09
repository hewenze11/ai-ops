"""Console static assets and the small read endpoints it depends on.

These tests pin the two properties that matter most for an admin surface:

* the static assets are served without any credential (they contain no secret),
* every data endpoint the console calls still requires the admin credential and
  rejects an anonymous caller.
"""
import re
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

from ai_ops.app import create_app

ADMIN = "console-test-admin-not-real-1234567890"


def make_client():
    return TestClient(create_app(str(Path(tempfile.mkdtemp()) / "control.db"), ADMIN, "test-model"))


def setup(client, headers):
    client.post("/api/v1/roles", headers=headers, json={"id": "ops", "name": "Ops"})
    asset = client.post("/api/v1/assets", headers=headers, json={
        "id": "test-linux", "name": "Test Linux", "allowed_users": ["ops_read", "ops_admin"]})
    return asset.json()


def test_index_and_assets_are_public_and_nonempty():
    client = make_client()
    page = client.get("/")
    assert page.status_code == 200
    assert "text/html" in page.headers["content-type"]
    assert page.headers["cache-control"] == "no-store"

    # The shell names its own hashed bundles; those are the ones the browser
    # will ask for, so they are what has to be reachable without a token.
    assets = re.findall(r'(?:href|src)="(/assets/[^"]+)"', page.text)
    assert assets, "shell must reference built assets"
    for url in assets:
        response = client.get(url)
        assert response.status_code == 200, url
        assert "immutable" in response.headers["cache-control"]
        assert ADMIN.encode() not in response.content


def test_client_routes_are_answered_by_the_shell():
    """A deep link has to work on reload, not only after in-app navigation."""
    client = make_client()
    shell = client.get("/").text
    for path in ("/machines", "/machines/bb1", "/runs/42", "/logs"):
        response = client.get(path)
        assert response.status_code == 200, path
        assert response.text == shell


def test_the_spa_fallback_never_masks_a_missing_api_route():
    client = make_client()
    response = client.get("/api/v1/does-not-exist")
    assert response.status_code == 404
    assert "text/html" not in response.headers["content-type"]
    assert client.get("/healthz").status_code == 200


def test_asset_paths_cannot_escape_the_bundle():
    """Traversal is answered like any other miss, never with a source file."""
    client = make_client()
    for path in ("/assets/%2e%2e/%2e%2e/console.py", "/assets/..%2f..%2fconsole.py",
                 "/assets/../../console.py"):
        response = client.get(path)
        assert "def install_console" not in response.text
        assert "import hashlib" not in response.text


def test_console_data_endpoints_require_admin():
    client = make_client()
    for path in ("/api/v1/roles", "/api/v1/console/tasks", "/api/v1/console/overview"):
        assert client.get(path).status_code in (401, 403)
    assert client.get("/").status_code == 200


def test_roles_listing_and_console_tasks():
    client = make_client()
    headers = {"Authorization": "Bearer " + ADMIN}
    setup(client, headers)
    roles = client.get("/api/v1/roles", headers=headers)
    assert roles.status_code == 200
    assert any(r["id"] == "ops" for r in roles.json())

    created = client.post("/api/v1/tasks", headers=headers, json={
        "role_id": "ops", "asset_id": "test-linux", "execution_users": ["ops_read"],
        "run_as": "ops_read", "command": "id -un", "timeout_seconds": 30,
        "mode": "direct", "idempotency_key": "console-task-0001"})
    assert created.status_code == 201

    tasks = client.get("/api/v1/console/tasks?limit=10", headers=headers)
    assert tasks.status_code == 200
    assert any(t["payload"]["command"] == "id -un" for t in tasks.json())


def test_console_overview_counts_and_notices():
    client = make_client()
    headers = {"Authorization": "Bearer " + ADMIN}
    setup(client, headers)
    data = client.get("/api/v1/console/overview", headers=headers)
    assert data.status_code == 200
    body = data.json()
    assert body["counts"]["roles"] >= 1
    assert body["counts"]["assets"] >= 1
    assert isinstance(body["notices"], list) and body["notices"]
