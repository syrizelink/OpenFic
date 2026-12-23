# syntax=docker/dockerfile:1

# ---- 前端构建：固定到构建平台（amd64）一次构建，产物与架构无关 ----
FROM --platform=$BUILDPLATFORM node:22-slim AS frontend
WORKDIR /build
ENV CI=true \
    pnpm_config_store_dir=/pnpm/store \
    pnpm_config_verify_deps_before_run=false
RUN apt-get update \
    && apt-get install --no-install-recommends -y ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable
COPY frontend/package.json frontend/pnpm-lock.yaml frontend/pnpm-workspace.yaml ./
COPY packages/plugin-devtools/ /packages/plugin-devtools/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store
COPY frontend/ ./
COPY CHANGELOG.md /CHANGELOG.md
COPY backend/app/plugins/ui-catalog.json /backend/app/plugins/ui-catalog.json
RUN pnpm build

# ---- 后端运行：按目标平台构建（amd64 / arm64）----
FROM python:3.12-slim AS backend

ARG OPENFIC_EXTRA=

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1

COPY --from=ghcr.io/astral-sh/uv:0.7 /uv /uvx /bin/

WORKDIR /app

# 先装依赖（利用层缓存）
COPY backend/pyproject.toml backend/uv.lock ./
RUN --mount=type=cache,id=uv-cache,target=/root/.cache/uv \
    if [ -n "$OPENFIC_EXTRA" ]; then \
        uv sync --frozen --no-dev --no-install-project --extra "$OPENFIC_EXTRA"; \
    else \
        uv sync --frozen --no-dev --no-install-project; \
    fi

# 复制后端源码
COPY backend/ ./

# 安装当前项目以写入发行版元数据，供运行时读取版本号
RUN --mount=type=cache,id=uv-cache,target=/root/.cache/uv \
    if [ -n "$OPENFIC_EXTRA" ]; then \
        uv sync --frozen --no-dev --extra "$OPENFIC_EXTRA"; \
    else \
        uv sync --frozen --no-dev; \
    fi

# 前端构建产物打入包内
COPY --from=frontend /build/dist ./app/frontend_dist

ENV OPENFIC_FRONTEND_DIST=/app/app/frontend_dist \
    OPENFIC_DATA_DIR=/data

RUN mkdir -p /data

EXPOSE 8000

CMD ["/app/.venv/bin/uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
