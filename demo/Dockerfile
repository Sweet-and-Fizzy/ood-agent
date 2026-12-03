# A try-it image: Open OnDemand with a small Slurm cluster, ood-api and
# ood-agent, and a made-up user with some jobs and files to ask about. The
# model is the evaluator's own, given when the container starts; see
# demo/README.md. Built from the repository root:
#
#   docker build -f demo/Dockerfile -t ood-agent-demo .

ARG BASE=ghcr.io/sweet-and-fizzy/ood-demo-slurm:4.2

# ood-agent is built from this checkout the way a release is.
FROM node:22-bookworm AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && node scripts/notices.mjs && rm -rf node_modules .git

FROM ${BASE}
ARG OOD_API_REF=v0.6.2

RUN dnf install -y socat git && dnf clean all && rm -rf /var/cache/dnf/*

# ood-api, the assistant's tools, from a release.
RUN git clone --quiet --depth 1 --branch "${OOD_API_REF}" https://github.com/Sweet-and-Fizzy/ood-api.git /var/www/ood/apps/sys/ood-api && \
    cd /var/www/ood/apps/sys/ood-api && \
    bundle config set --local without 'development test' && \
    bundle install --quiet && \
    rm -rf .git

COPY --from=build /src /var/www/ood/apps/sys/ood-agent

# Registered the way Open OnDemand's packages register their apps, and the
# assistant's button added to every Dashboard page.
RUN touch /var/lib/ondemand-nginx/config/apps/sys/ood-agent.conf && \
    /opt/ood/nginx_stage/sbin/nginx_stage app_reset --sub-uri=/pun >/dev/null && \
    cp /var/www/ood/apps/sys/ood-agent/contrib/ood-agent.js /var/www/ood/public/ood-agent.js && \
    printf 'custom_javascript_files:\n  - ood-agent.js\n' > /etc/ood/config/ondemand.d/zz_ood_agent.yml && \
    mkdir -p /etc/ood/config/apps/ood-agent /etc/ood/config/apps/ood-api

# What the answers battery's questions are about that lasts: software
# lists, storage and allocation figures, the site's policies, and the shared
# project folders. Jobs and files come from the first-boot seed.
COPY demo/files/etc/modules/ /etc/ood/config/modules/
COPY demo/files/etc/usage/ /etc/ood/config/usage/
COPY demo/files/etc/agents.d/ /etc/ood/config/agents.d/
RUN chmod 755 /etc/ood/config/modules /etc/ood/config/usage /etc/ood/config/agents.d && \
    chmod 644 /etc/ood/config/modules/* /etc/ood/config/usage/* /etc/ood/config/agents.d/* && \
    install -d -m 755 /fs /fs/project /fs/scratch && \
    install -d -o root -g pzs0714 -m 2770 /fs/project/PZS0714 /fs/project/PZS0714/demo-jobs /fs/scratch/PZS0714 && \
    install -d -o root -g pas1234 -m 2770 /fs/project/PAS1234 && \
    test -r /var/www/ood/apps/sys/projects/manifest.yml && \
    printf '\nOOD_ALLOWLIST_PATH="/home:/fs"\nOOD_MODULE_FILE_DIR="/etc/ood/config/modules"\nOOD_QUOTA_PATH="/etc/ood/config/usage/quota.json"\nOOD_BALANCE_PATH="/etc/ood/config/usage/balance.json"\n' >> /etc/ood/config/apps/dashboard/env

COPY demo/files/seed/ /usr/local/share/ood-agent-demo/seed/
COPY demo/files/bin/ /usr/local/sbin/
COPY demo/files/systemd/ /etc/systemd/system/
RUN chmod 755 /usr/local/sbin/ood-agent-demo-* && \
    systemctl enable ood-agent-demo-setup ood-agent-demo-seed
