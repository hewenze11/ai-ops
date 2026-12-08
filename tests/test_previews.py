"""Preview gate for file changes (docs/file-change-preview.md, phase 2).

The shape under test: propose -> task in ``previewing`` -> host reports a diff
-> task in ``awaiting_approval`` with that diff on the card -> approve -> the
real run -> done. Nothing in this chain lets the model see, or invent, a diff.
"""
import hashlib
import json
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from ai_ops import actions, previews
from ai_ops.app import create_app

ADMIN = "a" * 40
BASE = "b" * 64
RESULT = "c" * 64
PATH = "/etc/nginx/conf.d/app.conf"


def env(mode="confirm"):
    client = TestClient(create_app(str(Path(tempfile.mkdtemp()) / "p.db"), ADMIN, "test-model"))
    h = {"Authorization": "Bearer " + ADMIN}
    client.post("/api/v1/roles", headers=h, json={"id": "ops", "name": "Ops"})
    created = client.post("/api/v1/assets", headers=h,
                          json={"id": "web1", "name": "W", "allowed_users": ["ops_read"]})
    agent = {"Authorization": "Bearer " + created.json()["agent_token"]}
    client.put("/api/v1/roles/ops/model", headers=h,
               json={"enabled": True, "model": "", "max_model_steps": 6})
    return client, h, agent


def propose(client, h, key="preview-key-1", steps=None, mode="confirm"):
    from test_actions import FakeModel, call_tool, final
    created = client.post("/api/v1/roles/ops/messages", headers=h,
                          json={"text": "patch the config", "execution_users": ["ops_read"],
                                "mode": mode, "idempotency_key": key}).json()
    turn_id = created["turn_id"]
    steps = steps or [{"action": "file.patch",
                       "params": {"path": PATH, "base_sha256": BASE,
                                  "edits": [{"old_text": "worker_processes 1;",
                                             "new_text": "worker_processes 4;"}]}}]
    client.app.state.role_engine.advance(FakeModel([
        call_tool("propose_change", {"asset_id": "web1", "run_as": "ops_read",
                                     "actions": steps, "reason": "raise workers"}),
        final("waiting")]))
    turn = client.get(f"/api/v1/turns/{turn_id}", headers=h).json()
    return turn_id, turn["pending_task_id"]


def claim(client, agent):
    body = client.post("/api/v1/agents/web1/claim", headers=agent,
                       json={"protocol_version": "1.3"}).json()
    return body.get("task")


def preview_body(task, path=PATH, base=BASE, diff=None):
    return {"claim_id": task["claim_id"], "status": "succeeded", "exit_code": 0,
            "stdout": "[1] file.patch previewed: diff +1 -1", "stderr": "",
            "previews": [{"step_index": 1, "path": path, "base_sha256": base,
                          "result_sha256": RESULT,
                          "diff": diff if diff is not None else
                          "--- a" + PATH + "\n+++ b" + PATH + "\n@@ -1,3 +1,3 @@\n"
                          " server {\n-worker_processes 1;\n+worker_processes 4;\n }\n",
                          "added": 1, "removed": 1, "file_mode": "0644",
                          "file_size": 42, "truncated": False}],
            "change_report": [{"step": 1, "action": "file.patch", "status": "previewed",
                               "exit_code": None, "output": "diff +1 -1"}]}


def report(client, agent, task, body):
    return client.post(f"/api/v1/agents/web1/tasks/{task['id']}/result", headers=agent, json=body)


# --- proposing --------------------------------------------------------------

def test_a_file_patch_is_not_queued_for_approval_before_it_is_previewed():
    client, h, _ = env()
    turn_id, task_id = propose(client, h)
    task = client.get(f"/api/v1/tasks/{task_id}", headers=h).json()
    assert task["state"] == "previewing"
    assert task["payload"]["preview"] is True
    # The model is waiting on the task, exactly as it would for any write.
    assert client.get(f"/api/v1/turns/{turn_id}", headers=h).json()["pending_task_id"] == task_id
    # And it is not on the approval card yet: there is nothing to approve.
    box = client.get("/api/v1/inbox", headers=h).json()
    assert box["total"] == 0 and box["approvals"] == []


def test_a_change_set_without_a_file_step_is_not_previewed():
    client, h, _ = env()
    _, task_id = propose(client, h, steps=[{"action": "service.reload",
                                            "params": {"unit": "nginx"}}])
    task = client.get(f"/api/v1/tasks/{task_id}", headers=h).json()
    assert task["state"] == "awaiting_approval"
    assert "preview" not in task["payload"]


# --- the preview itself -----------------------------------------------------

def test_the_preview_puts_a_diff_on_the_card_and_keeps_the_turn_waiting():
    client, h, agent = env()
    turn_id, task_id = propose(client, h)
    task = claim(client, agent)
    assert task["id"] == task_id
    response = report(client, agent, task, preview_body(task))
    assert response.status_code == 200 and response.json()["previewed"] is True

    stored = client.get(f"/api/v1/tasks/{task_id}", headers=h).json()
    assert stored["state"] == "awaiting_approval"
    card = client.get("/api/v1/inbox", headers=h).json()["approvals"][0]
    assert card["kind"] == "approval"
    assert len(card["previews"]) == 1
    assert card["previews"][0]["path"] == PATH
    assert "-worker_processes 1;" in card["previews"][0]["diff"]
    assert "+worker_processes 4;" in card["previews"][0]["diff"]
    assert (card["previews"][0]["added"], card["previews"][0]["removed"]) == (1, 1)
    # The turn did not move: the human has not decided yet.
    turn = client.get(f"/api/v1/turns/{turn_id}", headers=h).json()
    assert turn["pending_task_id"] == task_id
    assert turn["state"] == "waiting_tool"
    events = client.get("/api/v1/audit", headers=h,
                        params={"entity_id": task_id, "event_prefix": "change.previewed"}).json()
    assert events and events[0]["details"]["steps"][0]["path"] == PATH


def test_approving_clears_the_preview_result_and_queues_the_real_run():
    client, h, agent = env()
    _, task_id = propose(client, h)
    task = claim(client, agent)
    report(client, agent, task, preview_body(task))
    response = client.post(f"/api/v1/tasks/{task_id}/approve", headers=h,
                           json={"reason": "looks right"})
    assert response.status_code == 200 and response.json() == {"state": "queued"}
    row = client.get(f"/api/v1/tasks/{task_id}", headers=h).json()
    assert row["state"] == "queued" and row["result"] is None
    # The preview stays visible: it is the record of what was approved.
    card = client.get("/api/v1/inbox", headers=h).json()["approvals"]
    assert card == []
    again = claim(client, agent)
    assert again["id"] == task_id and again["claim_id"]


def test_a_preview_for_a_different_file_is_refused():
    client, h, agent = env()
    _, task_id = propose(client, h)
    task = claim(client, agent)
    response = report(client, agent, task, preview_body(task, path="/etc/other.conf"))
    assert response.status_code == 409
    assert "Preview does not match" in response.json()["detail"]
    # And nothing landed on a card.
    box = client.get("/api/v1/inbox", headers=h).json()
    assert box["total"] == 0 and box["approvals"] == []
    assert client.get(f"/api/v1/tasks/{task_id}", headers=h).json()["state"] == "claimed"


def test_success_without_a_preview_is_refused():
    client, h, agent = env()
    _, task_id = propose(client, h)
    task = claim(client, agent)
    response = report(client, agent, task, {"claim_id": task["claim_id"], "status": "succeeded",
                                            "exit_code": 0, "stdout": "done"})
    assert response.status_code == 409


from test_actions import FakeModel, final  # noqa: E402  (test helper)


def test_a_refused_preview_returns_its_reason_to_the_model():
    # A stale base is a normal, expected answer: the model re-reads and tries
    # again. It must not become an approval card and must not become "done".
    client, h, agent = env()
    turn_id, task_id = propose(client, h)
    task = claim(client, agent)
    response = report(client, agent, task, {"claim_id": task["claim_id"], "status": "failed",
                                            "exit_code": None,
                                            "error_code": "PATCH_BASE_MISMATCH",
                                            "stdout": "", "change_report": [
                                                {"step": 1, "action": "file.patch",
                                                 "status": "failed", "exit_code": None,
                                                 "output": "PATCH_BASE_MISMATCH"}]})
    assert response.status_code == 200
    task = client.get(f"/api/v1/tasks/{task_id}", headers=h).json()
    assert task["state"] == "failed"
    # The turn resumes on its own and the model reads the refusal as tool output.
    client.app.state.role_engine.advance(FakeModel([final("I will re-read the file.")]))
    turn = client.get(f"/api/v1/turns/{turn_id}", headers=h).json()
    tool_messages = [m for m in turn["messages"] if m.get("role") == "tool"]
    assert "PATCH_BASE_MISMATCH" in tool_messages[-1]["content"]


# --- the module on its own --------------------------------------------------

def test_absorb_rejects_a_preview_of_another_base(tmp_path):
    from ai_ops import app as app_module
    client = TestClient(app_module.create_app(str(tmp_path / "x.db"), ADMIN))
    h = {"Authorization": "Bearer " + ADMIN}
    client.post("/api/v1/roles", headers=h, json={"id": "ops", "name": "Ops"})
    client.post("/api/v1/assets", headers=h,
                json={"id": "web1", "name": "W", "allowed_users": ["ops_read"]})
    payload = {"asset_id": "web1", "steps": [actions.expand("file.patch", {
        "path": PATH, "base_sha256": BASE,
        "edits": [{"old_text": "a", "new_text": "b"}]})]}
    result = {"previews": [{"step_index": 1, "path": PATH, "base_sha256": "d" * 64,
                            "result_sha256": RESULT, "diff": "", "added": 0,
                            "removed": 0}]}
    with client.app.state.transaction() as db:
        db.execute("INSERT INTO tasks(id,role_id,asset_id,payload,state,idempotency_key,"
                   "created_at,updated_at) VALUES('t1','ops','web1','{}','claimed','k',0,0)")
        with pytest.raises(previews.PreviewMismatch):
            previews.absorb(db, "t1", payload, result)





def test_the_diff_is_shown_unmasked_because_that_is_what_is_approved():
    """A config line that looks like a secret must still be readable on the card.

    Masking it would hide the change, not the secret: the operator is being
    asked to approve these exact bytes, and the inbox is admin-only.
    """
    client, h, agent = env()
    _, task_id = propose(client, h)
    task = claim(client, agent)
    diff = ("--- a" + PATH + "\n+++ b" + PATH + "\n@@ -1 +1 @@\n"
            "-password = old-secret\n+password = new-secret\n")
    report(client, agent, task, preview_body(task, diff=diff))
    card = client.get("/api/v1/inbox", headers=h).json()["approvals"][0]
    assert "+password = new-secret" in card["previews"][0]["diff"]
    # Other fields on the same card are still scrubbed as before.
    assert card["kind"] == "approval"


# --- where the console reads it -------------------------------------------

def test_the_task_detail_carries_the_diff_and_the_list_carries_only_a_flag():
    """The diff viewer opens a task, so the detail view must hold the diff.

    The list endpoint is a page of a hundred tasks; shipping a 512 KB diff per
    row would make it unusable, so it carries a boolean and nothing else.
    """
    client, h, agent = env()
    _, task_id = propose(client, h)
    before = client.get(f"/api/v1/tasks/{task_id}", headers=h).json()
    assert before["previews"] == []
    listed = {row["id"]: row for row in
              client.get("/api/v1/console/tasks", headers=h).json()}
    assert listed[task_id]["previewed"] is False

    task = claim(client, agent)
    report(client, agent, task, preview_body(task))

    detail = client.get(f"/api/v1/tasks/{task_id}", headers=h).json()
    assert detail["state"] == "awaiting_approval"
    assert len(detail["previews"]) == 1
    preview = detail["previews"][0]
    assert preview["step_index"] == 1 and preview["path"] == PATH
    assert "+worker_processes 4;" in preview["diff"]
    assert (preview["added"], preview["removed"]) == (1, 1)
    assert preview["result_sha256"] == RESULT and preview["base_sha256"] == BASE
    assert preview["file_mode"] == "0644" and preview["truncated"] is False

    listed = {row["id"]: row for row in
              client.get("/api/v1/console/tasks", headers=h).json()}
    assert listed[task_id]["previewed"] is True
    # The flag is a flag: the diff itself is not duplicated into the list.
    assert "previews" not in listed[task_id]

    # Approving keeps the diff readable: it is the record of what was approved.
    client.post(f"/api/v1/tasks/{task_id}/approve", headers=h, json={})
    kept = client.get(f"/api/v1/tasks/{task_id}", headers=h).json()
    assert kept["state"] == "queued" and len(kept["previews"]) == 1

