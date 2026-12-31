import pytest

from ai_ops import connector_kinds, readonly_tools
from test_readonly_fifo import FakeModel, call, claim, env, send  # noqa: F401


@pytest.mark.parametrize('unit', ['--host=example.service', 'dbus*.service', '../dbus.service', 'dbus.service\n', 'dbus.socket'])
def test_service_tools_require_literal_unit(unit):
    for tool in readonly_tools.SYSTEMD_SERVICE_FIELDS:
        with pytest.raises(readonly_tools.ReadonlyRejected, match='SYSTEMD_SERVICE_UNIT_INVALID'):
            readonly_tools.build(tool, {'unit': unit})


def test_service_details_claim_and_connector():
    tool = 'systemd_service_details'
    params = {'unit': 'dbus.service'}
    program, args = readonly_tools.build(tool, params)
    assert program == '/usr/bin/systemctl'
    assert args[-3:] == ['show', '--', 'dbus.service']
    assert 'Result' in args[2] and 'ExecMainStatus' in args[2]
    assert 'Environment' not in args[2] and 'ExecStart' not in args[2]
    with pytest.raises(connector_kinds.KindRejected):
        connector_kinds.readonly_command({'tool': tool, 'params': params, 'args': ['restart', 'dbus.service']})


def test_service_dependencies_model_claim(env):
    c, engine, _, agent, _ = env
    send(c)
    tool = 'systemd_service_dependencies'
    params = {'unit': 'dbus.service'}
    engine.advance(FakeModel([call(tool, {'asset_id': 'host', 'run_as': 'ops_read', **params})]))
    job = claim(c, agent)
    assert job['params'] == params
    assert (job['program'], job['args']) == readonly_tools.build(tool, params)
