"""`health.silent_for`: silence measured by the server, not by the browser.

The console shows "静默 6 分 52 秒". If that number came from `now - last_seen`
computed in the browser, a laptop clock five minutes off would produce a number
that contradicts the offline banner next to it -- and the product's own doctor
warns about clock skew because it happens on real installs. So the service
carries the measurement, and the page only formats it.
"""
import pytest
from fastapi.testclient import TestClient

from ai_ops.app import create_app
from ai_ops.observability import health_view

H = {'Authorization': 'Bearer ' + 'a' * 40}


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(str(tmp_path / 'db.sqlite'), 'a' * 40, 'test'))


def _asset_with_presence(client, asset_id, last_seen, connection_type='agent'):
    with client.app.state.transaction() as db:
        db.execute("INSERT INTO assets(id,name,allowed_users,notes,token_hash,connection_type) "
                   "VALUES(?,?,?,?,?,?)", (asset_id, asset_id, '["ops"]', '', 'x' * 64, connection_type))
        if last_seen is not None:
            db.execute("INSERT INTO agent_presence(asset_id,instance_id,agent_version,protocol_version,"
                       "last_seen,busy) VALUES(?,?,?,?,?,0)",
                       (asset_id, 'i-1', '0.1', '1.3', last_seen))
        row = db.execute("SELECT * FROM assets WHERE id=?", (asset_id,)).fetchone()
        return health_view(db, row, client.app, now=10_000)


def test_a_silent_agent_reports_how_long_it_has_been_silent(client):
    view = _asset_with_presence(client, 'a1', last_seen=10_000 - 412)
    assert view['online'] is False
    assert view['silent_for'] == 412


def test_an_online_agent_reports_zero_not_null(client):
    """Zero and None must stay distinct: "just heard from it" vs "never heard"."""
    view = _asset_with_presence(client, 'a2', last_seen=10_000 - 5)
    assert view['online'] is True
    assert view['silent_for'] == 5


def test_an_asset_that_never_heartbeat_has_no_measurement(client):
    view = _asset_with_presence(client, 'a3', last_seen=None)
    assert view['silent_for'] is None


def test_ssh_assets_have_no_heartbeat_to_measure(client):
    view = _asset_with_presence(client, 'a4', last_seen=None, connection_type='ssh')
    assert view['silent_for'] is None
    assert view['health_state'] == 'unknown'


def test_the_thresholds_the_page_states_are_the_ones_the_service_applies(client):
    """The empty state says "90 秒提醒、300 秒失联". It must not be a copy.

    Hard-coded numbers in the UI go stale the moment detection is retuned, and
    they go stale silently -- the page keeps claiming a window that is no
    longer in effect. So the service hands over its own constants.
    """
    from ai_ops import asset_lifecycle
    view = _asset_with_presence(client, 'a5', last_seen=None)
    assert view['offline_ttl_seconds'] == asset_lifecycle.ONLINE_TTL
    assert view['offline_tiers_seconds'] == {
        'reminder': asset_lifecycle.OFFLINE_REMIND_SECONDS,
        'event': asset_lifecycle.OFFLINE_EVENT_SECONDS,
    }
