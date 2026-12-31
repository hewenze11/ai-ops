"""Read-only channel (gate 1/2) — server side.

Design: docs/readonly-and-authorization.md §4, §39.2, §43.2, §48;
protocol: docs/protocol-v13.md.

A readonly task never carries a shell string. It carries a *tool* the model
chose from a closed set plus structured parameters. Only this module turns a
tool+params into `program` + `argv`, and the Agent re-validates the same
program+argv independently at execve time. Two independent checks, no
`sh -c` anywhere on this path.

Nothing here grants write access: every tool maps to a program that cannot
modify files, and any argv that could redirect output is rejected.
"""
from __future__ import annotations

import re
from pathlib import PurePosixPath

# Absolute paths only: a bare name would be resolved through PATH at the
# endpoint, which is exactly the indirection we refuse to allow.
PROGRAMS: dict[str, str] = {
    'read_file': '/usr/bin/cat',
    'list_dir': '/usr/bin/ls',
    'file_stat': '/usr/bin/stat',
    'disk_usage': '/usr/bin/df',
    'memory_info': '/usr/bin/free',
    'host_load': '/usr/bin/head',
    'host_uptime': '/usr/bin/head',
    'disk_io_counters': '/usr/bin/head',
    'process_list': '/usr/bin/ps',
    'service_status': '/usr/bin/systemctl',
    'journal_logs': '/usr/bin/journalctl',
    'k8s_get': '/usr/bin/kubectl',
    'k8s_logs': '/usr/bin/kubectl',
    'k8s_events': '/usr/bin/kubectl',
    'k8s_rollout_status': '/usr/bin/kubectl',
    'k8s_rollout_history': '/usr/bin/kubectl',
    'listening_ports': '/usr/bin/ss',
    'network_info': '/usr/bin/ip',
    'systemd_overview': '/usr/bin/systemctl',
    'systemd_service_details': '/usr/bin/systemctl',
    'systemd_service_dependencies': '/usr/bin/systemctl',
    'package_version': '/usr/bin/dpkg-query',
}

# Agent builtins are deliberately excluded from PROGRAMS (connectors and fan-out).
DOCKER_TOOLS = ('docker_list', 'docker_status', 'docker_inspect', 'docker_stats', 'docker_logs')
DOCKER_PROGRAM = '__builtin_docker_read__'
DOCKER_ID = r'^[a-f0-9]{64}$'
HEALTH_TOOLS = ('health_dns', 'health_tcp', 'health_http', 'health_tls', 'tls_certificate_expiry')
HEALTH_PROGRAM = '__builtin_health_probe__'
HEALTH_ENDPOINT = r'^[a-z][a-z0-9_-]{0,47}$'
AGENT_ONLY_TOOLS = (*DOCKER_TOOLS, *HEALTH_TOOLS)
AGENT_ONLY_PROGRAMS = (DOCKER_PROGRAM, HEALTH_PROGRAM)

HOST_SNAPSHOT_PATHS = {
    'host_load': '/proc/loadavg',
    'host_uptime': '/proc/uptime',
    'disk_io_counters': '/proc/diskstats',
}

DPKG_PACKAGE = r'[a-z0-9][a-z0-9+.-]{1,127}(?::[a-z0-9][a-z0-9-]{0,31})?'

SYSTEMD_SERVICE = r'[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,118}\.service'
SYSTEMD_SERVICE_FIELDS = {
    'systemd_service_details': 'Id,LoadState,ActiveState,SubState,UnitFileState,Result,ExecMainCode,ExecMainStatus,NRestarts',
    'systemd_service_dependencies': 'Id,LoadState,Requires,Wants,Requisite,BindsTo,PartOf,After,Before',
}

JOURNAL_PRIORITIES = ('emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug')

# Tools that may only ever run `status`/`cat`-style verbs.
SYSTEMCTL_VERBS = ('status', 'is-active', 'is-failed', 'is-enabled', 'show')
KUBECTL_VERBS = ('get', 'describe', 'logs', 'top', 'version')

# Interpreter-ish programs are never allowed, even transitively: they turn any
# argv into "run anything". This is the list the Agent also enforces.
FORBIDDEN_PROGRAMS = frozenset({
    'sh', 'bash', 'dash', 'zsh', 'ksh', 'csh', 'tcsh', 'fish',
    'python', 'python3', 'perl', 'ruby', 'node', 'php', 'lua',
    'awk', 'gawk', 'mawk', 'sed', 'xargs', 'env', 'find', 'tee',
    'curl', 'wget', 'nc', 'ncat', 'netcat', 'socat', 'ssh', 'scp', 'rsync',
    'less', 'more', 'vi', 'vim', 'nano', 'ed',
})

# Any argv element starting with one of these can write files or spawn
# helpers; reject before it reaches the endpoint. Kept program-agnostic on
# purpose: the few false positives are worth failing closed on.
FORBIDDEN_ARG_PREFIXES = (
    '-fprintf', '-fprint', '-fls', '--output', '--log-file', '--output-',
    '--exec', '-exec', '-execdir', '--compress-program', '--to-command',
)
# Short flags are program-specific: '-o' redirects output in sort/uniq but is
# plain "output format" in kubectl and df does not take either. Narrow the
# blanket rejection and check these per program instead.
FORBIDDEN_ARG_PREFIXES_BY_PROGRAM = {
    'sort': ('-o', '-t', '--output'),
    'uniq': ('--output',),
    'ls': ('-w',),
}

UNIT = re.compile(r'^[A-Za-z0-9@._\\:-]{1,128}$')
PATH = re.compile(r'^/[^\x00\n\r]{0,1023}$')
K8S_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9.:/-]{0,127}$')
K8S_DIAGNOSTICS = ('k8s_events', 'k8s_rollout_status', 'k8s_rollout_history')
_K8S_LABEL = r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
_K8S_STATUS_COLUMNS = (
    '--output=custom-columns=NAME:.metadata.name,GENERATION:.metadata.generation,'
    'OBSERVED:.status.observedGeneration,PAUSED:.spec.paused,DESIRED:.spec.replicas,'
    'TOTAL:.status.replicas,UPDATED:.status.updatedReplicas,READY:.status.readyReplicas,'
    'AVAILABLE:.status.availableReplicas,PROGRESSING:.status.conditions[?(@.type=="Progressing")].status,'
    'PROGRESS_REASON:.status.conditions[?(@.type=="Progressing")].reason'
)


def _k8s_diagnostic_argv(tool, params):
    keys = {'namespace'} if tool == 'k8s_events' else {'namespace', 'name'}
    if not isinstance(params, dict) or set(params) != keys:
        raise ReadonlyRejected('K8S_DIAGNOSTIC_PARAMS_INVALID')
    namespace = params['namespace']
    if not isinstance(namespace, str) or not re.fullmatch(_K8S_LABEL, namespace):
        raise ReadonlyRejected('NAMESPACE_INVALID')
    flags = ['--namespace=' + namespace, '--request-timeout=10s']
    if tool == 'k8s_events':
        return ['get', 'events', *flags]
    name = params['name']
    if (not isinstance(name, str) or len(name) > 253
            or not re.fullmatch(_K8S_LABEL + r'(?:\.' + _K8S_LABEL + ')*', name)):
        raise ReadonlyRejected('NAME_INVALID')
    target = 'deployment.apps/' + name
    if tool == 'k8s_rollout_status':
        return ['get', target, *flags, _K8S_STATUS_COLUMNS]
    return ['rollout', 'history', target, *flags]

# Both fields are mandatory on every readonly tool call: a read is always
# "this account on this asset". The turn's grants decide whether it is legal.
ASSET = {"type": "string", "description": "Registered asset id."}
RUN_AS = {"type": "string", "description": "Native account selected for this turn."}


class ReadonlyRejected(ValueError):
    """The requested read is outside the closed readonly surface."""


def _normalize(path: str) -> str:
    """Lexical normalization. The Agent additionally resolves symlinks with
    realpath right before execve; this server-side pass keeps the two in sync
    for the common case and makes audits readable."""
    if not isinstance(path, str) or not PATH.match(path):
        raise ReadonlyRejected('PATH_INVALID')
    parts: list[str] = []
    for piece in PurePosixPath(path).parts:
        if piece == '/':
            continue
        if piece == '..':
            if not parts:
                raise ReadonlyRejected('PATH_ESCAPES_ROOT')
            parts.pop()
        elif piece != '.':
            parts.append(piece)
    return '/' + '/'.join(parts)


# Exact argv tokens that are known-safe even though they look like output
# redirection. Everything else matching the patterns below is rejected.
SAFE_ARGV_TOKENS = frozenset({'--number', '--output=short-iso', 'wide'})


def _check_argv(program: str, argv: list[str]) -> None:
    base = PurePosixPath(program).name
    if base in FORBIDDEN_PROGRAMS:
        raise ReadonlyRejected('PROGRAM_FORBIDDEN')
    extra = FORBIDDEN_ARG_PREFIXES_BY_PROGRAM.get(base, ())
    for arg in argv:
        if not isinstance(arg, str) or '\x00' in arg or '\n' in arg:
            raise ReadonlyRejected('ARG_INVALID')
        low = arg.lower()
        if arg in SAFE_ARGV_TOKENS:
            continue
        if any(low.startswith(prefix) for prefix in FORBIDDEN_ARG_PREFIXES + extra):
            raise ReadonlyRejected('ARG_WRITES_OUTPUT')


def build(tool: str, params: dict) -> tuple[str, list[str]]:
    """Map a model-facing readonly tool call to (program, argv).

    Raises ReadonlyRejected for anything outside the closed set. Never returns
    a shell string, and never passes user text through a shell.
    """
    if tool in K8S_DIAGNOSTICS:
        return PROGRAMS[tool], _k8s_diagnostic_argv(tool, params)
    if tool == 'package_version':
        if (not isinstance(params, dict) or set(params) != {'package'}
                or not isinstance(params['package'], str) or not re.fullmatch(DPKG_PACKAGE, params['package'])):
            raise ReadonlyRejected('DPKG_PACKAGE_INVALID')
        return PROGRAMS[tool], ['--show', r'--showformat=${binary:Package}\t${db:Status-Status}\t${Version}\n',
                                '--', params['package']]
    if tool in SYSTEMD_SERVICE_FIELDS:
        if (not isinstance(params, dict) or set(params) != {'unit'}
                or not isinstance(params['unit'], str) or not re.fullmatch(SYSTEMD_SERVICE, params['unit'])):
            raise ReadonlyRejected('SYSTEMD_SERVICE_UNIT_INVALID')
        return PROGRAMS[tool], ['--no-pager', '--all', '--property=' + SYSTEMD_SERVICE_FIELDS[tool],
                                'show', '--', params['unit']]
    if tool in HOST_SNAPSHOT_PATHS:
        if not isinstance(params, dict) or params:
            raise ReadonlyRejected('HOST_SNAPSHOT_PARAMS')
        # One extra byte lets the existing transport limit mark truncation.
        return PROGRAMS[tool], ['-c', '65537', '--', HOST_SNAPSHOT_PATHS[tool]]
    if tool in HEALTH_TOOLS:
        if (not isinstance(params, dict) or set(params) != {'endpoint'}
                or not isinstance(params['endpoint'], str)
                or not re.fullmatch(HEALTH_ENDPOINT, params['endpoint'])):
            raise ReadonlyRejected('HEALTH_ENDPOINT_INVALID')
        return HEALTH_PROGRAM, []
    if tool in DOCKER_TOOLS:
        if not isinstance(params, dict):
            raise ReadonlyRejected('DOCKER_PARAMS')
        if tool == 'docker_list':
            if params:
                raise ReadonlyRejected('DOCKER_PARAMS')
        else:
            cid = params.get('id')
            if not isinstance(cid, str) or not re.fullmatch(DOCKER_ID, cid):
                raise ReadonlyRejected('DOCKER_ID')
            if tool == 'docker_logs':
                tail = params.get('tail', 50)
                if set(params) - {'id', 'tail'} or type(tail) is not int or not 1 <= tail <= 200:
                    raise ReadonlyRejected('DOCKER_PARAMS')
            elif set(params) != {'id'}:
                raise ReadonlyRejected('DOCKER_PARAMS')
        return DOCKER_PROGRAM, []
    params = params or {}
    if 'view' in params:
        from . import read_sanitized
        try:
            read_sanitized.validate(tool, params['view'])
        except ValueError as exc:
            raise ReadonlyRejected(str(exc)) from exc
    if tool == 'read_file':
        path = _normalize(str(params.get('path') or ''))
        program, argv = PROGRAMS[tool], ['--number', '--', path]
    elif tool == 'list_dir':
        path = _normalize(str(params.get('path') or '/'))
        long_form = bool(params.get('long'))
        program = PROGRAMS[tool]
        argv = (['-la', '--'] if long_form else ['-a', '--']) + [path]
    elif tool == 'file_stat':
        path = _normalize(str(params.get('path') or ''))
        program, argv = PROGRAMS[tool], ['--', path]
    elif tool == 'disk_usage':
        # df does not take '--'; the normalized path never starts with '-'.
        path = _normalize(str(params.get('path') or '/'))
        program, argv = PROGRAMS[tool], ['-h', path]
    elif tool == 'memory_info':
        program, argv = PROGRAMS[tool], ['-m']
    elif tool == 'process_list':
        program, argv = PROGRAMS[tool], ['-eo', 'pid,ppid,user,pcpu,pmem,etime,args']
    elif tool == 'service_status':
        unit = str(params.get('unit') or '')
        if not UNIT.match(unit):
            raise ReadonlyRejected('UNIT_INVALID')
        program, argv = PROGRAMS[tool], ['--no-pager', '--full', 'status', unit]
    elif tool == 'journal_logs':
        unit = params.get('unit')
        lines = params.get('lines', 200)
        if not isinstance(lines, int) or not 1 <= lines <= 2000:
            raise ReadonlyRejected('LINES_INVALID')
        argv = ['--no-pager', '-n', str(lines)]
        if unit is not None:
            if not UNIT.match(str(unit)):
                raise ReadonlyRejected('UNIT_INVALID')
            argv += ['-u', str(unit)]
        priority = params.get('priority')
        if priority is not None:
            if str(priority) not in JOURNAL_PRIORITIES:
                raise ReadonlyRejected('PRIORITY_INVALID')
            argv += ['-p', str(priority)]
        since = params.get('since_minutes')
        if since is not None:
            if type(since) is not int or not 1 <= since <= 10080:
                raise ReadonlyRejected('SINCE_INVALID')
            # A fixed phrase built from an integer: no model text ever reaches
            # journalctl's --since parser.
            argv += ['--since', '%d minutes ago' % since]
        program, argv = PROGRAMS[tool], argv + ['--output=short-iso']
    elif tool in ('k8s_get', 'k8s_logs'):
        namespace = str(params.get('namespace') or 'default')
        if not K8S_NAME.match(namespace):
            raise ReadonlyRejected('NAMESPACE_INVALID')
        program = PROGRAMS[tool]
        if tool == 'k8s_get':
            kind = str(params.get('kind') or '')
            if not K8S_NAME.match(kind):
                raise ReadonlyRejected('KIND_INVALID')
            name = params.get('name')
            argv = ['get', kind, '-n', namespace, '-o', 'wide']
            if name is not None:
                if not K8S_NAME.match(str(name)):
                    raise ReadonlyRejected('NAME_INVALID')
                argv.insert(2, str(name))
        else:
            name = params.get('name')
            if name is None or not K8S_NAME.match(str(name)):
                raise ReadonlyRejected('NAME_INVALID')
            lines = params.get('lines', 200)
            if not isinstance(lines, int) or not 1 <= lines <= 2000:
                raise ReadonlyRejected('LINES_INVALID')
            argv = ['logs', str(name), '-n', namespace, '--tail', str(lines)]
    elif tool == 'listening_ports':
        # Listening sockets only: -l keeps this a snapshot, -n avoids DNS
        # (and therefore avoids sending packets), -t/-u both protocols, -p
        # names a process only when the read account can see it.
        program, argv = PROGRAMS[tool], ['-lntup']
    elif tool == 'network_info':
        what = str(params.get('what') or '')
        shapes = {
            'addresses': ['-br', 'addr'],
            'routes': ['route', 'show'],
            'links': ['-br', 'link'],
            'neighbors': ['neigh', 'show'],
        }
        if what not in shapes:
            raise ReadonlyRejected('NETWORK_KIND_INVALID')
        program, argv = PROGRAMS[tool], shapes[what]
    elif tool == 'systemd_overview':
        kind = str(params.get('kind') or '')
        shapes = {
            'failed': ['--failed', '--no-pager', '--plain'],
            'timers': ['list-timers', '--all', '--no-pager', '--plain'],
            'services': ['list-units', '--type=service', '--no-pager', '--plain'],
        }
        if kind not in shapes:
            raise ReadonlyRejected('SYSTEMD_KIND_INVALID')
        program, argv = PROGRAMS[tool], shapes[kind]
    else:
        raise ReadonlyRejected('TOOL_UNKNOWN')
    _check_argv(program, argv)
    return program, argv


def tool_spec() -> list[dict]:
    """The readonly tool surface handed to the model.

    Deliberately narrow: no generic 'run this command' escape hatch, because
    that is the whole point of gate 1 (see §43.2). Each tool carries the target
    asset and the native account so the server can bind the call to a turn's
    granted accounts, exactly like execute_command does.
    """
    from . import read_sanitized

    def fn(name, description, properties, required):
        all_props = {'asset_id': ASSET, 'run_as': RUN_AS, **properties}
        if name in read_sanitized.SOURCES:
            all_props['view'] = read_sanitized.SCHEMA
        return {"type": "function", "function": {"name": name, "description": description,
                "parameters": {"type": "object", "additionalProperties": False,
                               "properties": all_props, "required": ['asset_id', 'run_as'] + required}}}
    path = {"type": "string", "description": "Absolute path on the target host."}
    unit = {"type": "string", "description": "systemd unit name, e.g. nginx.service"}
    lines = {"type": "integer", "minimum": 1, "maximum": 2000}
    ns = {"type": "string", "description": "Kubernetes namespace."}
    priority = {"type": "string", "enum": list(JOURNAL_PRIORITIES),
                "description": "Highest-priority (most severe) level to include, e.g. err."}
    since = {"type": "integer", "minimum": 1, "maximum": 10080,
             "description": "Only entries from the last N minutes (max 7 days)."}
    cid = {'type': 'string', 'pattern': DOCKER_ID, 'description': 'Full locally authorized Docker container ID (64 lowercase hex characters).'}
    endpoint = {'type': 'string', 'pattern': HEALTH_ENDPOINT,
                'description': 'Service endpoint ID configured locally by the host administrator; not a URL or hostname.'}
    return [
        fn('health_dns', 'Verify the configured hostname resolves only to its pinned IP.', {'endpoint': endpoint}, ['endpoint']),
        fn('health_tcp', 'Check TCP connection to a preconfigured service.', {'endpoint': endpoint}, ['endpoint']),
        fn('health_http', 'Return only the HTTP status and health of the configured path; no redirect or response body.', {'endpoint': endpoint}, ['endpoint']),
        fn('health_tls', 'Verify a TLS handshake against the configured service identity and system trust.', {'endpoint': endpoint}, ['endpoint']),
        fn('tls_certificate_expiry', 'Return the verified leaf TLS certificate expiration (Unix seconds UTC) for a preconfigured endpoint. No expiration is returned if TLS verification fails.', {'endpoint': endpoint}, ['endpoint']),
        fn('package_version', 'Query one literal Debian/Ubuntu package via dpkg-query: package, dpkg status, version. Treat the version as installed only when status is installed.', {'package': {'type': 'string', 'pattern': '^' + DPKG_PACKAGE + '$'}}, ['package']),
        fn('docker_list', 'List locally granted containers only (native Agent required).', {}, []),
        fn('docker_status', 'Get status and health of a locally granted Docker container.', {'id': cid}, ['id']),
        fn('docker_inspect', 'Get a fixed subset of container metadata; no environment, mounts or command.', {'id': cid}, ['id']),
        fn('docker_stats', 'Get one snapshot of container CPU total and memory usage/limit.', {'id': cid}, ['id']),
        fn('docker_logs', 'Read recent masked container logs; requires a separate local logs grant.',
           {'id': cid, 'tail': {'type': 'integer', 'minimum': 1, 'maximum': 200}}, ['id']),
        fn('read_file', 'Read a text file (with line numbers). Secret values are masked before you see them.', {'path': path}, ['path']),
        fn('list_dir', 'List a directory.', {'path': path, 'long': {'type': 'boolean'}}, ['path']),
        fn('file_stat', 'Show metadata for one path.', {'path': path}, ['path']),
        fn('disk_usage', 'Filesystem usage for a path.', {'path': path}, ['path']),
        fn('memory_info', 'Memory usage summary.', {}, []),
        fn('host_load', 'Linux load averages (1, 5, 15 minutes) from the target execution environment; not CPU percent.', {}, []),
        fn('host_uptime', 'Linux uptime and aggregate idle time in seconds from the target execution environment.', {}, []),
        fn('disk_io_counters', 'Linux /proc/diskstats: per-device cumulative I/O counters, not rates. Rows can include partitions or layered devices. Honor output_truncated.', {}, []),
        fn('process_list', 'All processes with pid, user, cpu, mem, elapsed, args.', {}, []),
        fn('service_status', 'systemd unit status. Read-only verbs only.', {'unit': unit}, ['unit']),
        fn('journal_logs', 'Recent systemd journal lines, optionally for one unit, a time window and a minimum severity.', {'unit': unit, 'lines': lines, 'priority': priority, 'since_minutes': since}, []),
        fn('k8s_get', 'kubectl get <kind> [-n ns] [-o wide], optionally one object.', {'kind': {'type': 'string'}, 'name': {'type': 'string'}, 'namespace': ns}, ['kind']),
        fn('k8s_events', 'List currently retained Kubernetes Events in one explicit namespace. No watch.', {'namespace': ns}, ['namespace']),
        fn('k8s_rollout_status', 'Read one Deployment snapshot: generation, replica counts and progress condition. Compare generation with observed; command success alone does not mean rollout success.', {'namespace': ns, 'name': {'type': 'string'}}, ['namespace', 'name']),
        fn('k8s_rollout_history', 'List retained Deployment revisions and change causes, without printing any revision Pod template.', {'namespace': ns, 'name': {'type': 'string'}}, ['namespace', 'name']),
        fn('k8s_logs', 'kubectl logs <pod> --tail N.', {'name': {'type': 'string'}, 'namespace': ns, 'lines': lines}, ['name']),
        fn('listening_ports', 'Listening TCP and UDP sockets (ss -lntup). Owning process names appear when the read account can see them.', {}, []),
        fn('network_info', 'Network view: addresses, routes, links or neighbours. No packet is sent.', {'what': {'type': 'string', 'enum': ['addresses', 'routes', 'links', 'neighbors']}}, ['what']),
        fn('systemd_service_details', 'Fixed systemd status and exit fields for one literal .service unit. For failure context, also query journal_logs for the same unit.', {'unit': unit}, ['unit']),
        fn('systemd_service_dependencies', 'Direct systemd dependency and ordering properties for one literal .service unit, not a recursive graph.', {'unit': unit}, ['unit']),
        fn('systemd_overview', 'systemd overview: failed units, all timers, or loaded services.', {'kind': {'type': 'string', 'enum': ['failed', 'timers', 'services']}}, ['kind']),
    ]
