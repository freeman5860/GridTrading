# 用法：
#   docker build -t gridbot .
#   docker run -d --name gridbot -v "$PWD:/data" -e SMTP_PASS=授权码 gridbot            # 定时监控
# /data 目录中需要有 gridbot.yaml；状态文件也会写在这里。

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production TZ=Asia/Shanghai GRIDBOT_CONFIG=/data/gridbot.yaml
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY docs ./docs
COPY web ./web
USER node
WORKDIR /data
ENTRYPOINT ["node", "/app/dist/cli/index.js"]
CMD ["run"]
