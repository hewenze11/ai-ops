import pytest

from ai_ops import connector_kinds, readonly_tools as tools
from test_readonly_fifo import FakeModel, call, claim, env, send  # noqa: F401


@pytest.mark.parametrize('params', [None, {}, {'package': 'lib*'}, {'package': '--admindir=x'},
                                    {'package': 'libc6:any*'}, {'package': 'libc6\n'},
                                    {'package': 'openssl', 'root': '/tmp'}])
def test_package_query_is_literal(params):
    with pytest.raises(tools.ReadonlyRejected, match='DPKG_PACKAGE_INVALID'):
        tools.build('package_version', params)


def test_package_query_claims_fixed_readonly_command(env):
    c, engine, _, agent, _ = env
    send(c)
    tool, params = 'package_version', {'package': 'libc6:amd64'}
    engine.advance(FakeModel([call(tool, {'asset_id': 'host', 'run_as': 'ops_read', **params})]))
    task = claim(c, agent)
    assert (task['program'], task['args'], task['params']) == (
        '/usr/bin/dpkg-query', ['--show', r'--showformat=${binary:Package}\t${db:Status-Status}\t${Version}\n',
                               '--', 'libc6:amd64'], params)
    with pytest.raises(connector_kinds.KindRejected):
        connector_kinds.readonly_command({**task, 'args': ['--list']})
