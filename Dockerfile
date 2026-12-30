FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src ./src
COPY skills ./skills
COPY web ./web
COPY docs/beginner ./docs/beginner
COPY eval/suite.yaml ./eval/suite.yaml
COPY infra/docker/objects-ready.ts infra/docker/check-objects.ts ./infra/docker/
USER node
ENTRYPOINT ["node", "src/entrypoints/start.ts"]
