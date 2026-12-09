"""What the agent recorded before it went quiet.

The agent keeps its own bounded record (see ai_ops_agent/blackbox.py) and
forwards it on the heartbeat it was making anyway. This side stores it in the
order it was produced and answers with a cumulative acknowledgement, so a gap
in `seq` at the catch-up point is a fact about the network rather than a guess.

Two things this module deliberately does not do:
* it does not trust the agent's clock (`at` is kept as evidence, ordering is by
  `seq`, and staleness uses our own `received_at`);
* it does not decide anything. Alerting reads this data, it is not baked in
  here, because "3 missed cycles" is an operator policy, not a storage rule.
"""
import json
import time

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from typing import Literal

from .scrubbing import redact_text

MAX_SEQ = 9007199254740991
RETENTION = 7 * 86400
MAX_SAMPLES_PER_SEND = 20
MAX_EVENTS_PER_SEND = 5
MAX_DETAIL_BYTES = 8192
SCHEMA = """
CREATE TABLE IF NOT EXISTS blackbox_samples(
 asset_id TEXT NOT NULL REFERENCES assets(id), spool_id TEXT NOT NULL, seq INTEGER NOT NULL,
 session_id TEXT NOT NULL, controller TEXT NOT NULL, at REAL NOT NULL, received_at REAL NOT NULL,
 load1 REAL, mem_used_pct REAL, uptime_s REAL, activity TEXT NOT NULL,
 PRIMARY KEY(asset_id,spool_id,seq));
CREATE INDEX IF NOT EXISTS blackbox_sample_time ON blackbox_samples(asset_id,received_at);
CREATE TABLE IF NOT EXISTS blackbox_events(
 asset_id TEXT NOT NULL REFERENCES assets(id), spool_id TEXT NOT NULL, seq INTEGER NOT NULL,
 session_id TEXT NOT NULL, controller TEXT NOT NULL, at REAL NOT NULL, received_at REAL NOT NULL,
 kind TEXT NOT NULL, detail TEXT NOT NULL,
 PRIMARY KEY(asset_id,spool_id,seq));
CREATE INDEX IF NOT EXISTS blackbox_event_time ON blackbox_events(asset_id,received_at);
CREATE TABLE IF NOT EXISTS blackbox_cursors(
 asset_id TEXT NOT NULL, spool_id TEXT NOT NULL, acked_sample INTEGER NOT NULL DEFAULT 0,
 acked_event INTEGER NOT NULL DEFAULT 0, updated_at REAL NOT NULL,
 PRIMARY KEY(asset_id,spool_id));
"""


class Sample(BaseModel):
    model_config = ConfigDict(extra='forbid')
    seq: int = Field(strict=True, ge=1, le=MAX_SEQ)
    at: float
    load1: float | None = None
    mem_used_pct: float | None = Field(default=None, ge=0, le=100)
    uptime_s: float | None = Field(default=None, ge=0)
    activity: str = Field(default='', max_length=120)


class Event(BaseModel):
    model_config = ConfigDict(extra='forbid')
    seq: int = Field(strict=True, ge=1, le=MAX_SEQ)
    at: float
    kind: Literal['agent_killed', 'host_restarted']
    detail: dict = Field(default_factory=dict)


class Payload(BaseModel):
    model_config = ConfigDict(extra='forbid')
    spool_id: str = Field(pattern=r'^[0-9a-f]{6,32}$')
    session_id: str = Field(pattern=r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
    controller: str = Field(min_length=1, max_length=64)
    samples: list[Sample] = Field(default_factory=list, max_length=MAX_SAMPLES_PER_SEND)
    events: list[Event] = Field(default_factory=list, max_length=MAX_EVENTS_PER_SEND)
    pending_samples: int = Field(default=0, ge=0, le=1000000)


def _clean_detail(detail):
    """Keep the useful shape, drop the size, redact the values.

    Kernel output is the reason this field exists, and kernel output is also
    where an operator's hostname, paths and IPs end up. Same scrubber as the
    rest of the intake, plus a hard size cap so one event cannot flood the db.
    """
    cleaned = {}
    for key, value in list(detail.items())[:20]:
        if isinstance(value, str):
            cleaned[str(key)[:64]] = redact_text(value)[:2000]
        elif isinstance(value, (int, float, bool)) or value is None:
            cleaned[str(key)[:64]] = value
        elif isinstance(value, dict):
            cleaned[str(key)[:64]] = {str(k)[:64]: (redact_text(v)[:500] if isinstance(v, str) else v)
                                      for k, v in list(value.items())[:20]}
    text = json.dumps(cleaned, ensure_ascii=False)
    if len(text.encode()) > MAX_DETAIL_BYTES:
        for key in ('kernel_tail', 'last_sample'):
            if isinstance(cleaned.get(key), str):
                cleaned[key] = cleaned[key][:1000]
        text = json.dumps(cleaned, ensure_ascii=False)
    return text if len(text.encode()) <= MAX_DETAIL_BYTES else json.dumps({'_truncated': True})


def prune(db, now):
    cutoff = now - RETENTION
    db.execute('DELETE FROM blackbox_samples WHERE received_at<?', (cutoff,))
    db.execute('DELETE FROM blackbox_events WHERE received_at<?', (cutoff,))
    db.execute("DELETE FROM blackbox_cursors WHERE spool_id NOT IN "
               "(SELECT DISTINCT spool_id FROM blackbox_samples)")
    db.execute('DELETE FROM blackbox_cursors WHERE updated_at<? AND spool_id NOT IN '
               '(SELECT DISTINCT spool_id FROM blackbox_events)', (cutoff,))


def record(db, asset_id, payload, now):
    """Store one batch; return the ack the agent advances its cursor to.

    Duplicates are expected after a lost response, so insertion is idempotent
    per (asset, spool, seq). The ack is the highest sequence actually stored,
    never the highest one seen: an ack the database does not back would make the
    agent delete evidence it still needs to resend.
    """
    prune(db, now)
    new_events = []
    for sample in payload.samples:
        db.execute('INSERT OR IGNORE INTO blackbox_samples(asset_id,spool_id,seq,session_id,'
                   'controller,at,received_at,load1,mem_used_pct,uptime_s,activity) '
                   'VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                   (asset_id, payload.spool_id, sample.seq, payload.session_id, payload.controller,
                    sample.at, now, sample.load1, sample.mem_used_pct, sample.uptime_s,
                    redact_text(sample.activity)))
    for event in payload.events:
        cur = db.execute('INSERT OR IGNORE INTO blackbox_events(asset_id,spool_id,seq,session_id,'
                          'controller,at,received_at,kind,detail) VALUES(?,?,?,?,?,?,?,?,?)',
                          (asset_id, payload.spool_id, event.seq, payload.session_id, payload.controller,
                           event.at, now, event.kind, _clean_detail(event.detail)))
        if cur.rowcount:
            # Newly stored, not a resend: only a first sighting deserves a page.
            new_events.append({'seq': event.seq, 'at': event.at, 'kind': event.kind,
                               'session_id': payload.session_id})
    cursor = db.execute('SELECT * FROM blackbox_cursors WHERE asset_id=? AND spool_id=?',
                        (asset_id, payload.spool_id)).fetchone()
    stored_sample = db.execute('SELECT MAX(seq) FROM blackbox_samples WHERE asset_id=? AND spool_id=?',
                               (asset_id, payload.spool_id)).fetchone()[0] or 0
    stored_event = db.execute('SELECT MAX(seq) FROM blackbox_events WHERE asset_id=? AND spool_id=?',
                              (asset_id, payload.spool_id)).fetchone()[0] or 0
    if cursor is None:
        db.execute('INSERT INTO blackbox_cursors(asset_id,spool_id,acked_sample,acked_event,updated_at) '
                   'VALUES(?,?,?,?,?)', (asset_id, payload.spool_id, stored_sample, stored_event, now))
    else:
        db.execute('UPDATE blackbox_cursors SET acked_sample=MAX(acked_sample,?), '
                   'acked_event=MAX(acked_event,?), updated_at=? WHERE asset_id=? AND spool_id=?',
                   (stored_sample, stored_event, now, asset_id, payload.spool_id))
    return {'ack': {'spool_id': payload.spool_id, 'sample': stored_sample, 'event': stored_event},
            'new_events': new_events}


def view(db, asset_id, now, limit=60):
    """The last minutes before the silence, newest last, plus what it means.

    `gap_ranges` is computed from sequence numbers, not timestamps: the point of
    the sequence is that it survives a wrong clock on the host.
    """
    spool = db.execute('SELECT spool_id FROM blackbox_samples WHERE asset_id=? '
                       'ORDER BY received_at DESC LIMIT 1', (asset_id,)).fetchone()
    if spool is None:
        # An asset can report a life-cycle event before it has a single sample
        # (crash right after start). The event is still the whole point.
        spool = db.execute('SELECT spool_id FROM blackbox_events WHERE asset_id=? '
                           'ORDER BY received_at DESC LIMIT 1', (asset_id,)).fetchone()
    if spool is None:
        return None
    spool_id = spool['spool_id']
    rows = [dict(r) for r in db.execute(
        'SELECT seq,at,received_at,load1,mem_used_pct,uptime_s,activity FROM blackbox_samples '
        'WHERE asset_id=? AND spool_id=? ORDER BY received_at DESC LIMIT ?',
        (asset_id, spool_id, limit))]
    # Delivery order is not production order: a late resend arrives after the
    # samples it precedes. The timeline is ordered by the sequence the agent
    # produced, which is the only ordering that survives a retry.
    rows.reverse()
    latest_received = max(rows, key=lambda r: r['received_at']) if rows else None
    rows.sort(key=lambda r: r['seq'])
    events = [dict(r) for r in db.execute(
        'SELECT seq,at,received_at,kind,detail FROM blackbox_events WHERE asset_id=? AND spool_id=? '
        'ORDER BY received_at DESC LIMIT 10', (asset_id, spool_id))]
    for event in events:
        try:
            event['detail'] = json.loads(event['detail'])
        except (TypeError, ValueError):
            event['detail'] = {}
    spans = [r['seq'] for r in rows]
    gaps, previous = [], None
    for seq in spans:
        if previous is not None and seq > previous + 1:
            gaps.append([previous + 1, seq - 1])
        previous = seq
    last = latest_received
    crashes = []
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='asset_crash_events'").fetchone():
        crashes = [dict(r) for r in db.execute(
            'SELECT kind,crashed_at,received_at,delivered FROM asset_crash_events WHERE asset_id=? '
            'ORDER BY received_at DESC LIMIT 5', (asset_id,))]
    return {'spool_id': spool_id, 'samples': rows, 'events': events, 'crashes': crashes,
            'samples_seen': len(rows), 'gap_ranges': gaps,
            'oldest_seq': rows[0]['seq'] if rows else None,
            'newest_seq': rows[-1]['seq'] if rows else None,
            'silent_for': round(now - last['received_at'], 1) if last else None,
            'last_sample_at': last['at'] if last else None}


def crashed_recently(db, asset_id, now, within=86400):
    """Life-cycle events reported in the last `within` seconds (for alerts)."""
    return [dict(r) for r in db.execute(
        'SELECT seq,at,received_at,kind,detail FROM blackbox_events WHERE asset_id=? '
        'AND received_at>=? ORDER BY seq', (asset_id, now - within))]
