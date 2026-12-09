"""Black box intake: ordered, idempotent, and never a reason to reject presence."""
import time
import pytest
from fastapi.testclient import TestClient
from ai_ops.app import create_app

ADMIN = {'Authorization': 'Bearer ' + 'a' * 40}
SESSION = '00000000-0000-4000-8000-000000000001'


@pytest.fixture
def env(tmp_path):
    client = TestClient(create_app(str(tmp_path / 'db.sqlite'), 'a' * 40, 'test'))
    token = client.post('/api/v1/assets', headers=ADMIN,
                        json={'id': 'web1', 'name': 'Web', 'allowed_users': ['reader']}).json()['agent_token']
    return client, {'Authorization': 'Bearer ' + token}


def body(samples=(), events=(), spool='abcdef1234567890', pending=0, **extra):
    return {'instance_id': SESSION, 'agent_version': 'test', 'protocol_version': '1.3',
            'blackbox': {'spool_id': spool, 'session_id': SESSION, 'controller': 'ours',
                         'samples': list(samples), 'events': list(events),
                         'pending_samples': pending}, **extra}


def sample(seq, **kw):
    return {'seq': seq, 'at': 1000.0 + seq, 'load1': 0.5, 'mem_used_pct': 42.0,
            'uptime_s': 100.0 + seq, 'activity': kw.get('activity', 'idle'), **kw}


def post(env, payload):
    client, headers = env
    return client.post('/api/v1/agents/web1/heartbeat', headers=headers, json=payload)


def timeline(env):
    return env[0].get('/api/v1/assets/web1/blackbox', headers=ADMIN).json()


def test_samples_are_stored_in_sequence_and_acknowledged(env):
    reply = post(env, body(samples=[sample(1), sample(2)]))
    assert reply.status_code == 200
    assert reply.json()['blackbox_ack'] == {'spool_id': 'abcdef1234567890', 'sample': 2, 'event': 0}
    data = timeline(env)
    assert [s['seq'] for s in data['samples']] == [1, 2]
    assert data['samples'][0]['mem_used_pct'] == 42.0


def test_resending_after_a_lost_reply_is_idempotent(env):
    post(env, body(samples=[sample(1), sample(2)]))
    again = post(env, body(samples=[sample(1), sample(2)]))
    assert again.status_code == 200
    assert again.json()['blackbox_ack']['sample'] == 2
    assert [s['seq'] for s in timeline(env)['samples']] == [1, 2]


def test_ack_never_exceeds_what_was_actually_stored(env):
    """A replayed ancient sequence must not move the cursor past stored rows:
    the agent deletes everything behind the ack, including evidence we lack."""
    post(env, body(samples=[sample(10)]))
    reply = post(env, body(samples=[sample(3)]))
    assert reply.json()['blackbox_ack']['sample'] == 10
    assert [s['seq'] for s in timeline(env)['samples']] == [3, 10]


def test_a_gap_in_sequence_is_visible_as_a_gap(env):
    post(env, body(samples=[sample(1), sample(2)]))
    post(env, body(samples=[sample(5), sample(6)]))
    data = timeline(env)
    assert data['gap_ranges'] == [[3, 4]]
    assert data['oldest_seq'] == 1 and data['newest_seq'] == 6


def test_life_cycle_event_keeps_its_shape_and_is_redacted(env):
    detail = {'boot_id_changed': True, 'hostname': 'db-01',
              'kernel_tail': 'Out of memory: Killed process 4242 (python) token=sk-live-abcdefghijklmnop'}
    post(env, body(events=[{'seq': 1, 'at': 900.0, 'kind': 'host_restarted', 'detail': detail}]))
    data = timeline(env)
    event = data['events'][0]
    assert event['kind'] == 'host_restarted'
    assert event['detail']['boot_id_changed'] is True
    assert event['detail']['hostname'] == 'db-01'
    assert 'sk-live-abcdefghijklmnop' not in event['detail']['kernel_tail']


def test_event_detail_cannot_flood_the_database(env):
    huge = {'kernel_tail': 'x' * 60000}
    post(env, body(events=[{'seq': 1, 'at': 900.0, 'kind': 'agent_killed', 'detail': huge}]))
    event = timeline(env)['events'][0]
    assert len(str(event['detail'])) <= 12000


def test_session_must_match_instance_id(env):
    payload = body(samples=[sample(1)])
    payload['instance_id'] = '00000000-0000-4000-8000-000000000002'
    assert post(env, payload).status_code == 422


def test_heartbeat_without_blackbox_still_works(env):
    """An old agent, or one whose disk is full, must still hold its presence."""
    reply = post(env, {'instance_id': SESSION, 'agent_version': 'test',
                       'protocol_version': '1.3'})
    assert reply.status_code == 200 and 'blackbox_ack' not in reply.json()


def test_samples_expire_after_the_retention_window(tmp_path):
    import sqlite3
    from ai_ops.blackbox import RETENTION, SCHEMA, Payload, record, prune
    db = sqlite3.connect(':memory:')
    db.row_factory = sqlite3.Row
    db.executescript(SCHEMA)
    payload = Payload(**{'spool_id': 'abcdef1234567890', 'session_id': SESSION, 'controller': 'ours',
                         'samples': [sample(1)], 'events': []})
    record(db, 'web1', payload, 1000.0)
    assert db.execute('SELECT COUNT(*) FROM blackbox_samples').fetchone()[0] == 1
    prune(db, 1000.0 + RETENTION + 1)
    assert db.execute('SELECT COUNT(*) FROM blackbox_samples').fetchone()[0] == 0
    assert db.execute('SELECT COUNT(*) FROM blackbox_cursors').fetchone()[0] == 0

def test_crash_becomes_a_durable_event_and_is_not_duplicated(env):
    payload = body(samples=[sample(1)],
                   events=[{'seq': 1, 'at': 900.0, 'kind': 'host_restarted',
                            'detail': {'boot_id_changed': True}}])
    assert post(env, payload).status_code == 200
    assert [c['kind'] for c in timeline(env)['crashes']] == ['host_restarted']
    # The acknowledgement was lost and the agent resent: one event, not two.
    assert post(env, payload).status_code == 200
    assert len(timeline(env)['crashes']) == 1


def test_crash_pages_the_last_sample_with_the_configured_channel(env, monkeypatch):
    import ai_ops.alert_notify as alert_notify
    monkeypatch.setattr(alert_notify, 'validate_url', lambda url: url)
    client, headers = env
    assert client.put('/api/v1/alert-notify/config', headers=ADMIN,
                      json={'url': 'https://example.com/hook', 'channel': 'generic'}).status_code == 200
    post(env, body(samples=[sample(1, activity='root:build')],
                   events=[{'seq': 1, 'at': 900.0, 'kind': 'agent_killed', 'detail': {}}]))
    rows = client.get('/api/v1/alert-notify/deliveries', headers=ADMIN).json()
    assert any('宕机事件' in row['title'] for row in rows)
    assert any('root:build' in (row['body'] or '') for row in rows)


def test_crash_without_a_configured_channel_is_still_recorded(env):
    post(env, body(events=[{'seq': 1, 'at': 900.0, 'kind': 'host_restarted', 'detail': {}}]))
    assert timeline(env)['crashes'][0]['delivered'] == 0
    assert env[0].get('/api/v1/alert-notify/deliveries', headers=ADMIN).json() == []
