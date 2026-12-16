FROM node:24-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

WORKDIR /app

# 这个服务没有任何第三方依赖：运行时只需要入口文件、src 与 public。
COPY package.json server.js ./
COPY src ./src
COPY public ./public

# 不使用 root 运行应用进程。
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=4s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"]

CMD ["node", "server.js"]
