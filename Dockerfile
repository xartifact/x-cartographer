# ---- 依赖安装（monorepo 根）----
FROM oven/bun:1-alpine AS deps
WORKDIR /app

# 仅复制各 workspace 的 package.json + 锁文件，最大化层缓存
COPY package.json bun.lock* ./
COPY apps/web/package.json ./apps/web/
COPY apps/server/package.json ./apps/server/
COPY apps/cli/package.json ./apps/cli/
COPY packages/shared/package.json ./packages/shared/
COPY packages/ui/package.json ./packages/ui/
COPY packages/db/package.json ./packages/db/

RUN bun install --frozen-lockfile --ignore-scripts

# ---- 构建 web（Vite 产物）----
FROM deps AS build
WORKDIR /app

COPY . .

# 生产 API 地址：默认同源（由 compose 同端口反代 /api）；可用 VITE_API_URL 覆盖
ARG VITE_API_URL=
ENV VITE_API_URL=${VITE_API_URL}

RUN bun run --cwd apps/web build

# ---- 运行时（bun 直接跑 TS 源码）----
FROM oven/bun:1-alpine AS runner
WORKDIR /app

# 构建来源写进 OCI 标准 label。
#
# 只写 label，不注入 APP_VERSION/GIT_COMMIT_HASH 环境变量：应用**不读**这些变量
# （全仓无消费者），宣称"注入到 runtime"会是一个假承诺。部署侧用
# `docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}'`
# 校验，这是唯一可机器验证的构建来源。
ARG GIT_COMMIT_HASH=unknown
ARG BUILD_REF=unknown
LABEL org.opencontainers.image.revision="${GIT_COMMIT_HASH}" \
      org.opencontainers.image.ref.name="${BUILD_REF}" \
      org.opencontainers.image.source="https://github.com/${BUILD_REPO:-xartifact/x-cartographer}" \
      org.opencontainers.image.title="x-cartographer" \
      org.opencontainers.image.licenses="UNLICENSED"

# 复制安装好的依赖（含 workspace 链接）
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/web/node_modules ./apps/web/node_modules
COPY --from=deps /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=deps /app/apps/cli/node_modules ./apps/cli/node_modules
COPY --from=deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=deps /app/packages/ui/node_modules ./packages/ui/node_modules
COPY --from=deps /app/packages/db/node_modules ./packages/db/node_modules

# 工作区 package.json（运行时保持 workspace:^ 解析）
COPY package.json tsconfig.json ./
COPY apps/server/package.json ./apps/server/
COPY apps/web/package.json ./apps/web/
COPY apps/cli/package.json ./apps/cli/
COPY packages/shared/package.json ./packages/shared/
COPY packages/ui/package.json ./packages/ui/
COPY packages/db/package.json ./packages/db/

# 服务器 TS 源码 + 迁移脚本（入口 entrypoint.ts 启动时先跑 migrate-schema.ts）
COPY apps/server/src ./apps/server/src
COPY apps/server/scripts ./apps/server/scripts
COPY packages/shared/src ./packages/shared/src
COPY packages/ui/src ./packages/ui/src
COPY packages/db/src ./packages/db/src

# 前端构建产物（由 gateway 静态托管 /）
COPY --from=build /app/apps/web/dist ./apps/web/dist

ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0

EXPOSE 8787

# 入口先跑数据库迁移（幂等），成功才启动网关——
# 两次生产事故（2026-09-15 / 2026-09-18）同根因：新镜像已启动、库未迁移。
CMD ["bun", "run", "apps/server/src/entrypoint.ts"]