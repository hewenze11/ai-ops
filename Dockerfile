# pip's index is a build argument because the default PyPI is unreachable or
# extremely slow from mainland-China hosts, and a silent 40-minute hang looks
# exactly like a broken Dockerfile. The default keeps upstream behaviour; pass
#   --build-arg PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple
# on such a host.
ARG PIP_INDEX_URL=https://pypi.org/simple
FROM python:3.12-slim AS build
ARG PIP_INDEX_URL
WORKDIR /src
COPY pyproject.toml LICENSE ./
COPY ai_ops ./ai_ops
RUN pip install --no-cache-dir --index-url "$PIP_INDEX_URL" build && python -m build --wheel

FROM build AS test
ARG PIP_INDEX_URL
# tests/test_rehearse_reveal.py imports scripts/rehearse_reveal.py, so the test
# stage needs that directory too; without it the whole suite fails at collection.
COPY tests ./tests
COPY scripts ./scripts
# The docs-contract tests read docs/*.md and fail without them, so the test
# stage mirrors what the repository actually contains.
COPY docs ./docs
RUN pip install --no-cache-dir --index-url "$PIP_INDEX_URL" '.[test]' && pytest -q

# No test state, configuration, tokens or model credentials are baked in.
FROM python:3.12-slim AS runtime
ARG PIP_INDEX_URL
LABEL org.opencontainers.image.source="https://github.com/hewenze11/ai-ops"
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 AI_OPS_HOST=0.0.0.0 AI_OPS_PORT=8765 AI_OPS_DB=/data/control.db
RUN groupadd --gid 10001 aiops && useradd --uid 10001 --gid 10001 --no-create-home aiops && mkdir /data && chown aiops:aiops /data
COPY --from=build /src/dist/*.whl /tmp/wheels/
RUN pip install --no-cache-dir --index-url "$PIP_INDEX_URL" /tmp/wheels/*.whl && rm -r /tmp/wheels
USER 10001:10001
EXPOSE 8765
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8765/healthz',timeout=2)" || exit 1
ENTRYPOINT ["ai-ops-service"]
