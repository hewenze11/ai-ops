"""Bounded sink for connector read_file views. No file access or command building."""
from collections import deque
import re

from .read_sanitized import validate
from .scrubbing import redact_text

INLINE = 65536
MAX_SCAN = 2 * 1024**3
MAX_LINE = 16384
MAX_RESULT = 65536
# Line-scoped rules cannot safely decide these across records. Refuse the
# entire scan instead of publishing partial hits or matching on raw text.
_UNSAFE = re.compile(r'''(?ix)-----\s*(?:BEGIN|END)\b|(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization)[\w.-]*["']?\s*(?:[:=]\s*(?:[|>][+-]?|["'][^"']*)?)?$''')


class ScanError(ValueError):
    pass


def for_payload(payload):
    params = payload.get('params') or {}
    if payload.get('tool') == 'read_file' and 'view' in params:
        return LogStream(params['view'])
    return None


class LogStream:
    def __init__(self, view):
        validate('read_file', view)
        self.term = view.get('contains', '')
        self.tail = view.get('tail', False)
        self.offset = view.get('offset', 0)
        self.limit = view.get('limit', 50)
        self.lines = deque(maxlen=self.limit)
        self.total = self.matches = 0
        self.pending = bytearray()

    def feed(self, data):
        self.total += len(data)
        if self.total > MAX_SCAN:
            raise ScanError('VIEW_SCAN_LIMIT')
        self.pending.extend(data)
        if self.total <= INLINE:
            return
        records = self.pending.split(b'\n')
        self.pending = records.pop()
        if len(self.pending) > MAX_LINE:
            raise ScanError('VIEW_LINE_LIMIT')
        for record in records:
            self._record(record)

    def _record(self, record):
        if len(record) > MAX_LINE:
            raise ScanError('VIEW_LINE_LIMIT')
        try:
            text = record.decode('utf-8').removesuffix('\r')
        except UnicodeDecodeError:
            raise ScanError('VIEW_NOT_TEXT') from None
        if '\x00' in text or '\r' in text:
            raise ScanError('VIEW_NOT_TEXT')
        if _UNSAFE.search(text):
            raise ScanError('VIEW_MULTILINE_UNSUPPORTED')
        clean = redact_text(text)
        if self.term in clean:
            self.matches += 1
            if self.tail or self.offset < self.matches <= self.offset + self.limit:
                self.lines.append(clean)

    def finish(self, result):
        # Only called after EOF and successful exit. Small files keep the old
        # discovery and whole-text masking pipeline unchanged.
        if self.total <= INLINE:
            result['stdout'] = self.pending.decode('utf-8', 'replace')
            return result
        if self.pending:
            self._record(self.pending)
        text = '\n'.join(self.lines)
        if len(text.encode('utf-8')) > MAX_RESULT:
            raise ScanError('VIEW_RESULT_LIMIT')
        start = max(0, self.matches - self.limit) if self.tail else self.offset
        return {**result, 'stdout': text, 'stderr': '', 'output_truncated': False,
                'stream_view': {'matches': self.matches, 'returned': len(self.lines),
                                'offset': start, 'more': start + len(self.lines) < self.matches}}


def failed(result, code):
    return {**result, 'status': 'failed', 'error_code': code, 'stdout': '', 'stderr': '',
            'output_truncated': True}
