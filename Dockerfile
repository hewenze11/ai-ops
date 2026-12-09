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

# 测试不在这里跑，见 Dockerfile.test。
# 老的 docker builder（非 BuildKit）会按顺序构建默认目标之前的每一个阶段，默认
# 目标是最后一个，所以只要 test 排在 runtime 前面，每次构建都会白跑一遍全量
# 测试（12–15 分钟，改一行文案也要等）；而它排到最后又会让 test 变成默认目标。
# 两个目标互相抵着，唯一干净的做法是拆成两个文件。

# No test state, configuration, tokens or model credentials are baked in.
FROM python:3.12-slim AS runtime
ARG PIP_INDEX_URL
LABEL org.opencontainers.image.source="https://github.com/hewenze11/ai-ops"
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 AI_OPS_HOST=0.0.0.0 AI_OPS_PORT=8765 AI_OPS_DB=/data/control.db
RUN groupadd --gid 10001 aiops && useradd --uid 10001 --gid 10001 --no-create-home aiops && mkdir /data && chown aiops:aiops /data

# 依赖先单独装一层（只依赖 pyproject），代码改动只会让下面那层失效。
# 不分层的话每次改一行 Python 都要把 paramiko、cryptography 重下一遍，构建 8 分钟。
COPY pyproject.toml ./
RUN python -c "import sys,tomllib,pathlib; d=tomllib.loads(pathlib.Path('pyproject.toml').read_text())['project']['dependencies']; sys.stdout.write(chr(10).join(d))" > /tmp/deps.txt \
 && pip install --no-cache-dir --index-url "$PIP_INDEX_URL" -r /tmp/deps.txt \
 && rm /tmp/deps.txt

COPY --from=build /src/dist/*.whl /tmp/wheels/
RUN pip install --no-cache-dir --no-deps /tmp/wheels/*.whl && rm -r /tmp/wheels
USER 10001:10001
EXPOSE 8765
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8765/healthz',timeout=2)" || exit 1
ENTRYPOINT ["ai-ops-service"]
