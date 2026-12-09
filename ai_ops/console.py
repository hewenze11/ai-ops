"""Read-mostly console surface: the built web UI plus the few list endpoints
the UI needs that were not otherwise exposed.

Three deliberate boundaries:

* The UI is served WITHOUT the admin credential. The HTML/JS carry no secret,
  and the page is useless without a token the operator supplies; that token is
  only ever sent in the ``Authorization`` header by the page itself.
* The console adds no new authority. Its endpoints either list data that an
  admin endpoint already governs (``/api/v1/roles``, ``/api/v1/console/tasks``)
  or aggregate existing admin reads. Nothing here can execute a command.
* The UI is a prebuilt single-page app committed under ``ai_ops/console_web``
  (source in ``console/``), so an installed wheel serves it with no Node
  toolchain. Assets carry a content hash in their file name and are therefore
  immutable; the shell names those hashes and is never cached.
"""
import hashlib
import json
from pathlib import Path

from fastapi import Depends, HTTPException
from fastapi.responses import FileResponse

SHELL = "index.html"
ASSET_DIR = "assets"
# The SPA fallback must not answer these with HTML: a missing endpoint has to
# look like a missing endpoint, not like a page that quietly rendered nothing.
RESERVED = {"api", "healthz", "docs", "redoc", "openapi.json", "governance"}


def console_dir():
    return Path(__file__).resolve().parent / "console_web"


def install_console(app, transaction, audit, admin):
    # Hash the shell that is actually installed, not a hand-bumped release
    # number: a fresh entry point must never advertise a stale UI revision.
    root = console_dir()
    shell = root / SHELL
    revision = hashlib.sha256(shell.read_bytes()).hexdigest()[:16]
    html_headers = {"Cache-Control": "no-store", "X-AI-Ops-UI-Revision": revision}
    immutable = {"Cache-Control": "public, max-age=31536000, immutable"}

    def page():
        return FileResponse(shell, media_type="text/html; charset=utf-8", headers=html_headers)

    @app.get("/", include_in_schema=False)
    def index():
        return page()

    @app.get("/assets/{filename:path}", include_in_schema=False)
    def asset(filename: str):
        base = (root / ASSET_DIR).resolve()
        path = (base / filename).resolve()
        # A traversal attempt resolves outside the asset directory and is treated
        # exactly like a file that does not exist.
        if base not in path.parents or not path.is_file():
            raise HTTPException(404)
        return FileResponse(path, headers=immutable)

    # Root-level files the shell or a crawler asks for by exact name.
    for _name, _media in (("favicon.ico", "image/x-icon"),
                          ("robots.txt", "text/plain; charset=utf-8")):
        if not (root / _name).is_file():
            continue

        def _root_file(name=_name, media=_media):
            return FileResponse(root / name, media_type=media,
                                headers={"Cache-Control": "public, max-age=3600"})

        app.get("/" + _name, include_in_schema=False)(_root_file)

    @app.middleware("http")
    async def single_page(request, call_next):
        # A middleware, not a `/{path:path}` route: a catch-all route would have
        # to be registered after every other route in the app, and any router
        # added later would silently be shadowed by it. Waiting for a 404 breaks
        # nothing that already matched.
        response = await call_next(request)
        path = request.url.path
        if (response.status_code == 404 and request.method in ("GET", "HEAD")
                and path.split("/", 2)[1] not in RESERVED
                and not path.startswith("/assets")):
            # Every client-side route (/machines/bb1, /runs/42, ...) is answered
            # by the same shell; the router decides what to draw from the URL.
            return page()
        return response

    @app.get("/api/v1/roles", dependencies=[Depends(admin)])
    def list_roles(include_retired: bool = False):
        # Instructions are part of a role's identity here, not an optional extra:
        # a console that cannot show them cannot tell the operator whether a role
        # runs on their instructions or on the platform default behaviour.
        from .role_lifecycle import view_rows
        with app.state.read_transaction() as db:
            return view_rows(db, include_retired)

    @app.get("/api/v1/console/tasks", dependencies=[Depends(admin)])
    def list_tasks(limit: int = 100):
        # Newest first for an operator scanning recent activity. Payload is
        # returned as stored (already scrubbed at the boundary for results; the
        # command text itself was never a secret in this preview).
        if not 1 <= limit <= 500:
            raise HTTPException(422, "Invalid limit")
        with transaction() as db:
            # One query for the whole page: whether a task carries a host-computed
            # diff. The diff itself stays in the detail view.
            previewed = {r["task_id"] for r in
                         db.execute("SELECT DISTINCT task_id FROM task_previews")}
            return [
                {"id": r["id"], "role_id": r["role_id"], "asset_id": r["asset_id"],
                 "state": r["state"], "payload": json.loads(r["payload"]),
                 "result": json.loads(r["result"]) if r["result"] else None,
                 "previewed": r["id"] in previewed,
                 "turn_id": r["turn_id"], "created_at": r["created_at"], "updated_at": r["updated_at"]}
                for r in db.execute("SELECT * FROM tasks ORDER BY seq DESC LIMIT ?", (limit,))
            ]

    @app.get("/api/v1/console/overview", dependencies=[Depends(admin)])
    def overview():
        with transaction() as db:
            def count(sql, *params):
                return int(db.execute(sql, params).fetchone()[0])
            counts = {
                "roles": count("SELECT COUNT(*) FROM roles"),
                "assets": count("SELECT COUNT(*) FROM assets"),
                "agent_assets": count("SELECT COUNT(*) FROM assets WHERE connection_type='agent'"),
                "ssh_assets": count("SELECT COUNT(*) FROM assets WHERE connection_type='ssh'"),
                "documents": count("SELECT COUNT(*) FROM documents WHERE deleted_at IS NULL"),
                "custom_tasks": count("SELECT COUNT(*) FROM custom_tasks WHERE deleted_at IS NULL"),
                "role_turns": count("SELECT COUNT(*) FROM role_turns"),
                "tasks": count("SELECT COUNT(*) FROM tasks"),
                "alarms": count("SELECT COUNT(*) FROM alarm_log"),
                "audit_events": count("SELECT COUNT(*) FROM audit"),
                "unknown_tasks": count("SELECT COUNT(*) FROM tasks WHERE state='unknown'"),
                "pending_alarms": count("SELECT COUNT(*) FROM alarm_log WHERE state='accepted'"),
            }
        return {
            "counts": counts,
            "notices": [
                "角色注册、资产注册仍是管理员 API（控制台可改名/备注/允许账号与文档/Skill 编辑）",
                "模型梗概当前为确定性占位，非模型生成的语义摘要",
                "渠道：飞书/企业微信/微信共用角色记忆已实现；真实对外发送与平台签名校验属部署侧，本仓库不内置",
            ],
        }

    return {"counts": overview}
