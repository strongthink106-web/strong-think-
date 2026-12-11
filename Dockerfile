FROM --platform=linux/amd64 node:26-bookworm-slim

ARG MONGODB_TOOLS_VERSION=100.20.1
ENV APP_ENV=production
WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && curl -fsSLo /tmp/mongodb-database-tools.deb "https://fastdl.mongodb.org/tools/db/mongodb-database-tools-debian12-x86_64-${MONGODB_TOOLS_VERSION}.deb" \
    && apt-get install -y --no-install-recommends /tmp/mongodb-database-tools.deb \
    && mongodump --version \
    && mongorestore --version \
    && rm -f /tmp/mongodb-database-tools.deb \
    && apt-get purge -y --auto-remove curl \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY apps/api/package.json ./apps/api/package.json
RUN npm ci --omit=dev

COPY . .
EXPOSE 3000
CMD ["npm", "run", "start:api"]
