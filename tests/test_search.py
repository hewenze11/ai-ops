"""Search provider abstraction + inline web_search/fetch_page tool loop."""
import json
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from ai_ops import search
from ai_ops.app import create_app

ADMIN = "a" * 40


class FakeProvider:
    name = "fake"

    def __init__(self, results=None, error=None):
        self.results = results if results is not None else [
            {"title": "Docs", "url": "https://example.test/doc", "snippet": "hello"}]
        self.error = error
        self.queries = []

    def search(self, query, count):
        self.queries.append((query, count))
        if self.error:
            raise search.SearchFailure(self.error)
        return self.results[:count]


class FakeModel:
    """Returns queued responses; records each request body it receives."""

    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []

    def complete(self, body):
        self.requests.append(json.loads(json.dumps(body)))
        if not self.responses:
            raise AssertionError("model called more times than scripted")
        nxt = self.responses.pop(0)
        if isinstance(nxt, Exception):
            raise nxt
        return nxt


def tool_call(name, arguments, call_id="call_1"):
    return {"message": {"role": "assistant", "content": None, "tool_calls": [
        {"id": call_id, "type": "function",
         "function": {"name": name, "arguments": json.dumps(arguments)}}]},
        "usage": {}, "model": "test"}


def final(text):
    return {"message": {"role": "assistant", "content": text}, "usage": {}, "model": "test"}


def make_app(provider, tmp=None):
    path = str((Path(tmp) if tmp else Path(tempfile.mkdtemp())) / "control.db")
    return create_app(path, ADMIN, "test-model", search_provider=provider)


def enable_and_send(client, headers):
    client.post("/api/v1/roles", headers=headers, json={"id": "ops", "name": "Ops"})
    client.put("/api/v1/roles/ops/model", headers=headers,
               json={"enabled": True, "model": "", "max_model_steps": 6})
    r = client.post("/api/v1/roles/ops/messages", headers=headers,
                    json={"text": "what changed in nginx 1.27?", "execution_users": [],
                          "mode": "direct", "idempotency_key": "msg-00000001"})
    return r.json()["turn_id"]


def test_provider_from_env_prefers_searxng_then_brave(monkeypatch):
    assert search.provider_from_env({}) is None
    p = search.provider_from_env({"AI_OPS_SEARXNG_URL": "https://sx.example"})
    assert isinstance(p, search.SearxngProvider)
    p = search.provider_from_env({"AI_OPS_BRAVE_KEY_FILE": "/run/secrets/brave"})
    assert isinstance(p, search.BraveProvider)


def test_search_rejects_insecure_base_url():
    with pytest.raises(search.SearchFailure):
        search.SearxngProvider("ftp://x")
    with pytest.raises(search.SearchFailure):
        search.SearxngProvider("https://user:pw@x.example")


def test_web_search_tool_runs_inline_without_assets():
    provider = FakeProvider()
    app = make_app(provider)
    client = TestClient(app)
    headers = {"Authorization": "Bearer " + ADMIN}
    turn_id = enable_and_send(client, headers)

    model = FakeModel([tool_call("web_search", {"query": "nginx 1.27"}), final("done")])
    engine = app.state.role_engine
    assert engine.advance(model) is True  # step 1 -> tool call
    assert provider.queries == [("nginx 1.27", 5)]
    # The tool result was appended and the turn is ready for the next step.
    turn = client.get(f"/api/v1/turns/{turn_id}", headers=headers).json()
    assert turn["state"] == "ready"
    tool_msg = [m for m in turn["messages"] if m.get("role") == "tool"][-1]
    assert "example.test" in tool_msg["content"]

    assert engine.advance(model) is True  # step 2 -> final
    turn = client.get(f"/api/v1/turns/{turn_id}", headers=headers).json()
    assert turn["state"] == "completed"
    assert turn["final_text"] == "done"


def test_web_search_tool_spec_exposed_only_when_provider_configured():
    from ai_ops.search import EgressPolicy
    from ai_ops.turns import tool_spec, READONLY_TOOLS
    # Read tools are part of every mode now, so they are the baseline this test
    # adds to rather than a list it can repeat literally.
    read_channel = list(READONLY_TOOLS)
    assert read_channel == ['read_file', 'list_dir', 'file_stat', 'disk_usage', 'memory_info',
                            'process_list', 'service_status', 'journal_logs', 'k8s_get', 'k8s_logs',
                            'listening_ports', 'network_info', 'systemd_overview']
    base = ['ask_user', 'read_asset_memory'] + read_channel + ['read_many']
    # request_execution_account is offered whenever the mode can write at all,
    # independent of whether an account is already granted.
    writable = base + ['request_execution_account']
    # fetch_page is NOT advertised without an egress policy: a tool that always
    # fails teaches the model to retry and promises what the service refuses.
    names = [t["function"]["name"] for t in tool_spec([], FakeProvider())]
    assert sorted(names) == sorted(writable + ['web_search'])
    assert sorted(t['function']['name'] for t in tool_spec([], None)) == sorted(writable)
    # Opted-in fetch appears only with an allowing policy.
    opting_in = EgressPolicy(allow_fetch=True)
    assert [t['function']['name'] for t in tool_spec([], FakeProvider(), 'confirm', opting_in)][-2:] == ['web_search', 'fetch_page']
    # Decision tool never grants execution authority: the write surface is added
    # on top of the same read channel, and search stays optional.
    with_user = [t["function"]["name"] for t in tool_spec(["ops_read"], FakeProvider())]
    assert sorted(with_user) == sorted(base + ['request_execution_account', 'propose_change', 'start_task', 'check_task', 'web_search'])


def test_fetch_is_refused_without_an_egress_policy():
    """A URL is a data pipe: default-closed, no exceptions (§41)."""
    from ai_ops.search import EgressPolicy
    with pytest.raises(search.SearchFailure) as error:
        search.fetch_page("https://example.test/")
    assert "FETCH_BLOCKED_BY_EGRESS_POLICY" in str(error.value)
    off = EgressPolicy(allow_fetch=False)
    with pytest.raises(search.SearchFailure):
        search.fetch_page("https://example.test/", policy=off)


def test_egress_policy_blocks_metadata_and_matches_hosts_exactly():
    from ai_ops.search import EgressPolicy
    open_policy = EgressPolicy(allow_fetch=True)
    assert open_policy.allows("https://example.com/a") is True
    assert open_policy.allows("http://169.254.169.254/latest/meta-data/") is False
    assert open_policy.allows("http://metadata.google.internal/") is False
    assert open_policy.allows("http://127.0.0.1:8765/api") is False
    assert open_policy.allows("http://localhost/") is False
    listed = EgressPolicy(allow_fetch=True, hosts=["docs.example.com"])
    assert listed.allows("https://docs.example.com/x") is True
    assert listed.allows("https://a.docs.example.com/x") is True
    assert listed.allows("https://evil-example.com/") is False
    assert listed.allows("https://docs.example.com.evil.net/") is False


def test_egress_policy_from_env_defaults_to_off():
    from ai_ops.search import EgressPolicy
    assert EgressPolicy.from_env({}).allow_fetch is False
    assert EgressPolicy.from_env({"AI_OPS_FETCH_ALLOW": "1"}).allow_fetch is True
    policy = EgressPolicy.from_env({"AI_OPS_FETCH_ALLOW": "true", "AI_OPS_FETCH_HOSTS": "a.com, b.com"})
    assert policy.hosts == ("a.com", "b.com")
    assert policy.allows("https://b.com/x") is True
    assert policy.allows("https://c.com/x") is False


def test_search_failure_is_returned_as_tool_error_not_a_crash():
    provider = FakeProvider(error="SEARCH_HTTP_429")
    app = make_app(provider)
    client = TestClient(app)
    headers = {"Authorization": "Bearer " + ADMIN}
    turn_id = enable_and_send(client, headers)
    model = FakeModel([tool_call("web_search", {"query": "x"}), final("ok")])
    engine = app.state.role_engine
    engine.advance(model)
    turn = client.get(f"/api/v1/turns/{turn_id}", headers=headers).json()
    tool_msg = [m for m in turn["messages"] if m.get("role") == "tool"][-1]
    assert "SEARCH_HTTP_429" in tool_msg["content"]
    assert turn["state"] == "ready"


def test_fetch_page_extracts_text(monkeypatch):
    html = b"<html><head><style>x{}</style></head><body><h1>Title</h1><p>Body text</p><script>bad()</script></body></html>"

    class Resp:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self, n=-1): return html

    class Opener:
        def open(self, *a, **k): return Resp()

    monkeypatch.setattr(search, "_opener", lambda: Opener())
    text = search.fetch_page("https://example.test/", policy=search.EgressPolicy(allow_fetch=True))
    assert "Title" in text and "Body text" in text
    assert "bad()" not in text and "x{}" not in text


def test_fetch_page_rejects_non_http():
    with pytest.raises(search.SearchFailure):
        search.fetch_page("file:///etc/passwd")
