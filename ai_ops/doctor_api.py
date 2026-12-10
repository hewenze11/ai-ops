"""The doctor checks, answered by the running service.

Why an endpoint and not just the CLI: the person who needs this is looking at a
console page that says "服务异常", and telling them to find a shell and run
``ai-ops-doctor`` is exactly the support call this product is supposed to
remove. Same checks, same wording, same hints.

What this view cannot see, and says so:

  * the host's disk, sudoers and kdump belong to the machine, not the container;
  * "is the port listening" is answered by the fact that this request arrived.

So the payload carries ``scope`` and the port check is replaced, not dropped --
a comparison between CLI and console that silently omits a line is worse than
one that explains why the line reads differently.
"""
from __future__ import annotations

import time

from fastapi import Depends

from . import doctor

SCOPE = {
    'where': 'service',
    'note': '这些检查在服务进程内执行：磁盘是容器的、sudo 与 kdump 属于宿主。'
            '宿主机层面的结论请在该机器上运行 ai-ops-doctor。',
}


def view(report):
    return {'name': report.name, 'level': report.level,
            'message': report.message, 'hint': report.hint}


def _replace_port(reports):
    """Inside the service the port probe proves nothing: this call used it."""
    out = []
    for item in reports:
        if item.name == '监听端口':
            out.append(doctor.Report(item.name, doctor.OK,
                                     '本次请求就是经由该端口到达的，服务在监听'))
        else:
            out.append(item)
    return out


def install(app, db_path, admin):
    @app.get('/api/v1/doctor', dependencies=[Depends(admin)])
    def run_doctor(model: bool = False):
        reports = _replace_port(doctor.collect(db_path=str(db_path),
                                               check_model_flag=model))
        failures, warnings, verdict = doctor.summarise(reports)
        return {'generated_at': time.time(), 'verdict': verdict,
                'failures': failures, 'warnings': warnings,
                'checks': [view(item) for item in reports], 'scope': SCOPE}

    return {'scope': SCOPE}
