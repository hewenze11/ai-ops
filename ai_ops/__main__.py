import os
from pathlib import Path
import uvicorn


def main():
    # Read-only secret files are preferred to putting credentials in process args.
    secret_file = os.environ.get("AI_OPS_ADMIN_TOKEN_FILE")
    token = Path(secret_file).read_text().strip() if secret_file else os.environ.get("AI_OPS_ADMIN_TOKEN", "")
    from .app import create_app
    from .search import EgressPolicy, provider_from_env
    search_provider = provider_from_env(os.environ)
    # Free fetch is off unless the operator opted in (§41). A URL is a data
    # pipe: leaving it open undoes every read-side gate with one request.
    egress = EgressPolicy.from_env(os.environ)
    app = create_app(os.environ.get("AI_OPS_DB", "data/control.db"), token,
                     os.environ.get("AI_OPS_MODEL", ""), admin_token_file=secret_file,
                     search_provider=search_provider, egress=egress)
    app.state.enforce_model_readiness = True
    port = int(os.environ.get("AI_OPS_PORT", "8765"))
    background = []
    if os.environ.get("AI_OPS_SCHEDULER_ENABLED", "1") == "1":
        from .scheduler import start_scheduler
        background.append(start_scheduler(app.state.custom_tasks, port, token))
    if os.environ.get('AI_OPS_MODEL_WORKER_ENABLED', '1') == '1':
        from .model_client import OpenAICompatible
        from .model_worker import start_model_workers
        from .memory_worker import start_memory_archiver
        client = None
        if os.environ.get("AI_OPS_MODEL_KEY_FILE"):
            client = OpenAICompatible(os.environ.get("AI_OPS_MODEL_BASE_URL", ""), os.environ["AI_OPS_MODEL_KEY_FILE"])
        model_worker = start_model_workers(app.state.role_engine, client)
        background.append(model_worker)
        app.state.model_worker_threads = [model_worker[1]]
        # Let the role's own model author each day's memory archive, off the
        # context path. Disable with AI_OPS_MEMORY_ARCHIVER_ENABLED=0.
        if os.environ.get("AI_OPS_MEMORY_ARCHIVER_ENABLED", "1") == "1":
            background.append(start_memory_archiver(app, client))
    if os.environ.get("AI_OPS_SSH_CONNECTOR_ENABLED", "1") == "1":
        from .connector_ssh import start_connector_workers
        stop, threads = start_connector_workers(app, app.state.transaction, app.state.audit)
        background.append((stop, threads[0] if threads else None))
    if os.environ.get("AI_OPS_LOCAL_CONNECTOR_ENABLED", "1") == "1":
        from .connector_local import start_local_connector_workers
        stop, thread = start_local_connector_workers(app, app.state.transaction, app.state.audit)
        background.append((stop, thread))
    if os.environ.get("AI_OPS_RETENTION_ENABLED", "1") == "1":
        from .retention import start_retention_worker
        stop, thread = start_retention_worker(app.state.transaction, app.state.audit, app.state.retention_policy)
        background.append((stop, thread))
    if os.environ.get("AI_OPS_ALERT_NOTIFY_ENABLED", "1") == "1":
        from .alert_notify import start_alert_notify_worker
        stop, thread = start_alert_notify_worker(app.state.transaction, app.state.audit)
        background.append((stop, thread))
        app.state.notification_worker_thread = thread
    if os.environ.get("AI_OPS_OFFLINE_WATCH_ENABLED", "1") == "1":
        from .asset_lifecycle import start_offline_worker
        stop, thread = start_offline_worker(app.state.transaction, app.state.audit)
        background.append((stop, thread))
    if os.environ.get("AI_OPS_LEASE_WATCH_ENABLED", "1") == "1":
        from .leases import start_lease_worker
        stop, thread = start_lease_worker(app.state.transaction, app.state.audit)
        background.append((stop, thread))
    try:
        uvicorn.run(app, host=os.environ.get("AI_OPS_HOST", "127.0.0.1"), port=port, access_log=False)
    finally:
        for stop, _ in background:
            stop.set()
        for _, thread in background:
            thread.join(timeout=6)


if __name__ == "__main__":
    main()
