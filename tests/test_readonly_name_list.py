"""The read name list is a runtime boundary, not just a record on the turn.

Before this suite existed, ``role_turns.readonly_list`` and ``deny_list`` were
snapshotted and audited but never consulted when the model called a read tool:
the closed code table was the only limit. An operator could narrow the read
list to ``disk_usage`` or deny ``read_file`` and the AI could still read any
readable file by name. These tests pin the three parts of the fix:

* the advertised read menu follows the turn's frozen read list;
* a disallowed (or deny-listed) tool call never becomes a queued task;
* a host-scoped rule permits the tool only on hosts carrying that tag.
"""
import json
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

from ai_ops.app import create_app

ADMIN = "a" * 40
HEADERS = {"Authorization": "Bearer " + ADMIN}


def call_tool(name, arguments, call_id="call_1"):
    return {"message": {"role": "assistant", "content": None, "tool_calls": [
        {"id": call_id, "type": "function",
         "function": {"name": name, "arguments": json.dumps(arguments)}}]},
        "usage": {}, "model": "test"}


def final(text):
    return {"message": {"role": "assistant", "content": text}, "usage": {}, "model": "test"}


class FakeModel:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []

    def complete(self, body):
        self.requests.append(json.loads(json.dumps(body)))
        return self.responses.pop(0)


def make_client():
    path = str(Path(tempfile.mkdtemp()) / "control.db")
    return TestClient(create_app(path, ADMIN, "test-model"))


def setup(client):
    client.post("/api/v1/roles", headers=HEADERS, json={"id": "ops", "name": "Ops"})
    client.post("/api/v1/assets", headers=HEADERS,
                json={"id": "web1", "name": "Web", "allowed_users": ["ops_read"]})
    client.put("/api/v1/roles/ops/model", headers=HEADERS,
               json={"enabled": True, "model": "", "max_model_steps": 4})
    return client


def make_list(client, kind, rules):
    response = client.post("/api/v1/name-lists", headers=HEADERS,
                           json={"kind": kind, "name": kind + "-test", "rules": rules})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def bind(client, mode, **slots):
    response = client.put("/api/v1/name-list-bindings/" + mode, headers=HEADERS, json=slots)
    assert response.status_code == 200, response.text


def send(client, mode="readonly"):
    response = client.post("/api/v1/roles/ops/messages", headers=HEADERS,
                           json={"text": "look", "execution_users": ["ops_read"],
                                 "mode": mode, "idempotency_key": "key-" + mode + "-0001"})
    assert response.status_code in (200, 201, 202), response.text
    return response.json()["turn_id"]


def run(client, turn_id, responses):
    model = FakeModel(responses)
    client.app.state.role_engine.advance(model)
    turn = client.get("/api/v1/turns/" + turn_id, headers=HEADERS).json()
    return model, turn


def test_a_tool_outside_the_read_list_never_becomes_a_task():
    client = setup(make_client())
    narrow = make_list(client, "readonly", [
        {"rule_id": "r-df", "action": "disk_usage"},
    ])
    bind(client, "readonly", readonly_list=narrow)
    turn_id = send(client)
    model, turn = run(client, turn_id, [
        call_tool("read_file", {"asset_id": "web1", "run_as": "ops_read", "path": "/etc/hostname"}),
        final("should not get here")])
    # The menu itself no longer offers the tool, and the call is refused.
    offered = [t["function"]["name"] for t in model.requests[-1]["tools"]]
    assert "read_file" not in offered and "disk_usage" in offered
    read_many = next(t for t in model.requests[-1]["tools"] if t["function"]["name"] == "read_many")
    assert read_many["function"]["parameters"]["properties"]["tool"]["enum"] == ["disk_usage"]
    assert turn["state"] == "failed"
    assert turn.get("pending_task_id") is None


def test_a_tool_in_the_read_list_still_runs():
    client = setup(make_client())
    narrow = make_list(client, "readonly", [
        {"rule_id": "r-df", "action": "disk_usage"},
    ])
    bind(client, "readonly", readonly_list=narrow)
    turn_id = send(client)
    _model, turn = run(client, turn_id, [
        call_tool("disk_usage", {"asset_id": "web1", "run_as": "ops_read", "path": "/"}),
        final("done")])
    assert turn["state"] == "waiting_tool"
    task = client.get("/api/v1/tasks/" + turn["pending_task_id"], headers=HEADERS).json()
    assert task["payload"]["tool"] == "disk_usage"


def test_the_deny_list_overrides_the_read_list():
    client = setup(make_client())
    deny = make_list(client, "deny", [{"rule_id": "d-read", "action": "read_file"}])
    bind(client, "readonly", deny_list=deny)
    turn_id = send(client)
    _model, turn = run(client, turn_id, [
        call_tool("read_file", {"asset_id": "web1", "run_as": "ops_read", "path": "/etc/hostname"}),
        final("should not get here")])
    assert turn["state"] == "failed"
    assert turn.get("pending_task_id") is None


def test_a_host_scoped_read_rule_only_applies_on_tagged_hosts():
    client = setup(make_client())
    scoped = make_list(client, "readonly", [
        {"rule_id": "r-prod-read", "action": "read_file", "hosts": ["prod"]},
    ])
    bind(client, "readonly", readonly_list=scoped)

    turn_id = send(client)
    _model, turn = run(client, turn_id, [
        call_tool("read_file", {"asset_id": "web1", "run_as": "ops_read", "path": "/etc/hostname"}),
        final("should not get here")])
    assert turn["state"] == "failed", "an untagged host must not match a prod-scoped rule"

    client.put("/api/v1/assets/web1/tags", headers=HEADERS, json={"tags": ["prod"]})
    turn_id = send_second(client)
    _model, turn = run(client, turn_id, [
        call_tool("read_file", {"asset_id": "web1", "run_as": "ops_read", "path": "/etc/hostname"}),
        final("done")])
    assert turn["state"] == "waiting_tool"


def send_second(client):
    response = client.post("/api/v1/roles/ops/messages", headers=HEADERS,
                           json={"text": "look again", "execution_users": ["ops_read"],
                                 "mode": "readonly", "idempotency_key": "key-readonly-0002"})
    assert response.status_code in (200, 201, 202), response.text
    return response.json()["turn_id"]


def test_read_many_checks_the_list_per_host():
    client = setup(make_client())
    scoped = make_list(client, "readonly", [
        {"rule_id": "r-prod-read", "action": "read_file", "hosts": ["prod"]},
    ])
    bind(client, "readonly", readonly_list=scoped)
    turn_id = send(client)
    _model, turn = run(client, turn_id, [
        call_tool("read_many", {"tool": "read_file", "params": {"path": "/etc/hostname"},
                                "asset_ids": ["web1"], "run_as": "ops_read"}),
        final("should not get here")])
    assert turn["state"] == "failed", "fan-out must not bypass the per-host scope check"


def test_view_round_trip_through_role_engine():
    client = setup(make_client())
    turn_id = send(client)
    model, turn = run(client, turn_id, [call_tool('read_file', {
        'asset_id': 'web1', 'run_as': 'ops_read', 'path': '/var/log/app.log',
        'view': {'contains': 'timeout', 'limit': 1}}), final('done')])
    assert turn['state'] == 'waiting_tool'
    engine = client.app.state.role_engine
    with engine.transaction() as db:
        task = db.execute('SELECT * FROM tasks WHERE turn_id=?', (turn_id,)).fetchone()
        assert json.loads(task['payload'])['args'] == ['--number', '--', '/var/log/app.log']
        result = {'status': 'succeeded', 'output_truncated': False,
                  'stdout': 'normal\ntimeout first\ntimeout second\n', 'stderr': ''}
        db.execute("UPDATE tasks SET state='succeeded',result=? WHERE id=?",
                   (json.dumps(result), task['id']))
    engine.advance(model)
    tools = [m for m in model.requests[-1]['messages'] if m['role'] == 'tool']
    response = json.loads(tools[-1]['content'])
    assert response['stdout'] == 'timeout first'
    assert response['view']['more'] and response['view']['matches'] == 2


def test_view_does_not_expand_host_scope():
    for many in (False, True):
        client = setup(make_client())
        scoped = make_list(client, 'readonly', [
            {'rule_id': 'r-prod', 'action': 'read_file', 'hosts': ['prod']}])
        bind(client, 'readonly', readonly_list=scoped)
        params = {'path': '/var/log/app.log', 'view': {'contains': 'timeout'}}
        call = (call_tool('read_many', {'tool': 'read_file', 'params': params,
                                       'asset_ids': ['web1'], 'run_as': 'ops_read'}) if many else
                call_tool('read_file', dict(params, asset_id='web1', run_as='ops_read')))
        _, turn = run(client, send(client), [call])
        assert turn['state'] == 'failed'
        with client.app.state.role_engine.transaction() as db:
            assert not db.execute('SELECT 1 FROM tasks').fetchone()

