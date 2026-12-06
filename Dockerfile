# syntax=docker/dockerfile:1
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# Files copied from the host keep its (possibly strict) modes; make them readable for the runtime user.
RUN npm run build && npm prune --omit=dev && chmod -R a+rX /app

FROM node:24-slim
ENV NODE_ENV=production \
    DATA_DIR=/data \
    OAUTH_CALLBACK_LISTEN_HOST=0.0.0.0 \
    NODE_NO_WARNINGS=1
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["run"]
