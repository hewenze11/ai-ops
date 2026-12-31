import sqlite3

from test_control import env, submit


def test_audit_chain_detects_tampering(env):
    c, h, _, path = env
    submit(env)
    assert c.get('/api/v1/audit/verify', headers=h).json() == {
        'valid': True, 'checked': c.get('/api/v1/audit', headers=h, params={'limit': 500}).json().__len__(),
        'first_bad_seq': None}
    with sqlite3.connect(path) as db:
        seq = db.execute('SELECT seq FROM audit ORDER BY seq LIMIT 1').fetchone()[0]
        db.execute("UPDATE audit SET details='{}' WHERE seq=?", (seq,))
    report = c.get('/api/v1/audit/verify', headers=h).json()
    assert report['valid'] is False and report['first_bad_seq'] == seq
