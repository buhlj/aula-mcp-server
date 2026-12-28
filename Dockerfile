FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsup.config.ts ./
COPY src ./src
COPY test ./test
# The image is only built when the tests pass.
RUN npm run typecheck && npm run build && npm test
RUN npm prune --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production AULA_DATA_DIR=/data AULA_MCP_HOST=0.0.0.0 AULA_MCP_PORT=7878
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 7878
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --start-interval=1s \
  CMD wget -q -O /dev/null "http://127.0.0.1:7878/health"
CMD ["node", "dist/index.js", "--http"]
