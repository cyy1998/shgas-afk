FROM docker.xuanyuan.run/library/node:24.22.3-bookworm

ARG CODEX_VERSION=0.172.0
ARG BUN_VERSION=1.4.5

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git ripgrep unzip \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g @openai/codex@${CODEX_VERSION}
RUN curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}" \
    && install -m 0755 /root/.bun/bin/bun /usr/local/bin/bun \
    && rm -rf /root/.bun

ARG AGENT_UID=1000
ARG AGENT_GID=1000
RUN groupmod -o -g ${AGENT_GID} node \
    && usermod -o -u ${AGENT_UID} -g ${AGENT_GID} -d /home/agent -m -l agent node \
    && chown -R ${AGENT_UID}:${AGENT_GID} /home/agent
USER ${AGENT_UID}:${AGENT_GID}
ENV HOME=/home/agent
WORKDIR /home/agent
ENTRYPOINT ["sleep", "infinity"]
