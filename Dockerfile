FROM node:24.19.0-bookworm-slim@sha256:3638d9a6fe4030bd716be989438248074489337ba3275657f93595428be4fc03

WORKDIR /workspace

RUN corepack enable && corepack install --global pnpm@11.16.0

COPY --chown=node:node . .

RUN pnpm install --frozen-lockfile --ignore-scripts

USER node

EXPOSE 3000

CMD ["node", "--experimental-strip-types", "apps/api/src/server.ts"]
