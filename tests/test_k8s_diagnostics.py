import shlex

import pytest

from ai_ops import connector_kinds, readonly_tools as tools
from test_readonly_fifo import FakeModel, call, claim, env, send  # noqa: F401


@pytest.mark.parametrize('tool,params,leading', [
    ('k8s_events', {'namespace': 'ops-prod'}, ['get', 'events']),
    ('k8s_rollout_status', {'namespace': 'ops-prod', 'name': 'api.v2'}, ['get', 'deployment.apps/api.v2']),
    ('k8s_rollout_history', {'namespace': 'ops-prod', 'name': 'api.v2'}, ['rollout', 'history', 'deployment.apps/api.v2']),
])
def test_k8s_diagnostic_claim_and_connector(env, tool, params, leading):
    c, engine, _, agent, _ = env
    send(c)
    engine.advance(FakeModel([call(tool, {'asset_id': 'host', 'run_as': 'ops_read', **params})]))
    job = claim(c, agent)
    program, args = connector_kinds.readonly_command(job)
    assert job['params'] == params
    assert program == '/usr/bin/kubectl' and args[:len(leading)] == leading
    assert args[len(leading):len(leading)+2] == ['--namespace=ops-prod', '--request-timeout=10s']
    assert shlex.split(connector_kinds.remote_command(program, args, run_as=None)) == [program, *args]
    if tool == 'k8s_rollout_status':
        assert len(args) == 5 and args[-1].startswith('--output=custom-columns=')
        assert '.status.observedGeneration' in args[-1] and '.spec.template' not in args[-1]
    else:
        assert len(args) == len(leading) + 2
    with pytest.raises(connector_kinds.KindRejected):
        connector_kinds.readonly_command({**job, 'args': [*args, '--watch']})


@pytest.mark.parametrize('tool,params', [
    ('k8s_events', {}),
    ('k8s_events', {'namespace': 'ops\n'}),
    ('k8s_events', {'namespace': 'all', 'all_namespaces': True}),
    ('k8s_events', {'namespace': '--all-namespaces'}),
    ('k8s_events', {'namespace': 'ops', 'selector': 'type=Warning'}),
    ('k8s_rollout_status', {'namespace': 'ops', 'name': 'a' * 64}),
    ('k8s_rollout_status', {'namespace': 'ops', 'name': 'secret/token'}),
    ('k8s_rollout_status', {'namespace': 'ops', 'name': '-a'}),
    ('k8s_rollout_status', {'namespace': 'ops', 'name': 'api', 'output': 'yaml'}),
    ('k8s_rollout_history', {'namespace': 'ops', 'name': 'api', 'revision': 1}),
    ('k8s_rollout_history', {'namespace': 'ops', 'name': 'api', 'context': 'other'}),
])
def test_k8s_diagnostics_reject_scope_or_command_overrides(tool, params):
    with pytest.raises(tools.ReadonlyRejected):
        tools.build(tool, params)
