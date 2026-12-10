"""GET /api/v1/doctor: the CLI's checks, answered by the running service.

The assertion that matters is not "the endpoint exists" but "it reports the
same findings, and it does not pretend to see the host". Two of these tests
exist because the failure mode would be silent: a port check that always fails
inside a container, and a model ping that spends tokens on every page load.
"""
import pytest
from fastapi.testclient import TestClient

from ai_ops import doctor
from ai_ops.app import create_app

TOKEN = 'doctor-api-token-' + 'x' * 24


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(str(tmp_path / 'control.db'), TOKEN))


def test_it_refuses_a_caller_without_the_admin_token(client):
    assert client.get('/api/v1/doctor').status_code == 401
    assert client.get('/api/v1/doctor', headers={'Authorization': 'Bearer nope'}).status_code == 403


def test_it_answers_with_the_same_shape_the_cli_prints(client):
    response = client.get('/api/v1/doctor', headers={'Authorization': 'Bearer ' + TOKEN})
    assert response.status_code == 200
    body = response.json()
    assert set(body) >= {'generated_at', 'verdict', 'failures', 'warnings', 'checks', 'scope'}
    assert body['scope']['where'] == 'service'
    names = [item['name'] for item in body['checks']]
    # The checks that exist because each one already broke a real install.
    for required in ('管理员令牌', '数据库', '磁盘空间', '控制台静态资源'):
        assert required in names, names
    for item in body['checks']:
        assert item['level'] in (doctor.OK, doctor.WARN, doctor.FAIL)
        assert item['message']


def test_the_port_check_is_replaced_not_left_failing(client):
    """Inside the container a bind probe fails and reads as an outage.

    The request itself proves the socket works, so the line says that instead of
    "端口被别的进程占用，且连不上".
    """
    body = client.get('/api/v1/doctor', headers={'Authorization': 'Bearer ' + TOKEN}).json()
    port = next(item for item in body['checks'] if item['name'] == '监听端口')
    assert port['level'] == doctor.OK
    assert '本次请求' in port['message']


def test_it_does_not_spend_model_tokens_by_default(client, monkeypatch):
    def refuse(*args, **kwargs):
        pytest.fail('the default view must not call the model provider')

    monkeypatch.setattr(doctor, 'check_model', refuse)
    body = client.get('/api/v1/doctor', headers={'Authorization': 'Bearer ' + TOKEN})
    assert body.status_code == 200
    assert '模型连通' not in [item['name'] for item in body.json()['checks']]


def test_a_failing_check_is_reported_not_swallowed(client, monkeypatch):
    broken = doctor.Report('数据库', doctor.FAIL, '数据库损坏', '从备份恢复')
    monkeypatch.setattr(doctor, 'check_database', lambda *a, **k: broken)
    body = client.get('/api/v1/doctor', headers={'Authorization': 'Bearer ' + TOKEN}).json()
    assert body['failures'] >= 1
    assert body['verdict'].startswith('有')
    assert any(item['name'] == '数据库' and item['level'] == doctor.FAIL
               for item in body['checks'])
