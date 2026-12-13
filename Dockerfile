# docket server. Runs as root only so that it can run each repository's checks as the unprivileged "runner" user, who
# cannot read /data (tokens, the mirror) or the server's environment (DOCKET_GIT_TOKEN).
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates openssh-client procps python3 python3-yaml \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --create-home --shell /usr/sbin/nologin runner
WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY web ./web
RUN npm install --global --omit=dev . && docket version
ENV DOCKET_HOST=0.0.0.0 DOCKET_DATA=/data DOCKET_CHECK_USER=runner PORT=8788
VOLUME /data
EXPOSE 8788
ENTRYPOINT ["docket"]
CMD ["serve"]
