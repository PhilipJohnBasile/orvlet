# Test image for tests/support/containerRunner.ts (rows 793, 1368) and the vsftpd shim (rows 1049,
# 1159): Ubuntu 24.04 with sshd, cron, vsftpd and the official Node.js 26.12.0 linux-arm64 build
# (checksum from https://nodejs.org/dist/v26.12.0/SHASUMS256.txt), plus a key-only `runner` user.
#   docker build -t orvlet-test-runner -f tests/support/container-daemons/runner.Dockerfile tests/support/container-daemons
FROM ubuntu:24.04
ARG NODE_SHA256=fd6cc729fa4448c2ac27c3fca5606019ced63c65a15c152c8df03e0cbce7f4c5
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      vsftpd openssh-server cron ca-certificates curl git xz-utils procps libatomic1 \
 && rm -rf /var/lib/apt/lists/* && mkdir -p /var/run/sshd /var/run/vsftpd/empty \
 && curl -fsSL -o /tmp/node.tar.xz https://nodejs.org/dist/v26.12.0/node-v26.12.0-linux-arm64.tar.xz \
 && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 && rm /tmp/node.tar.xz \
 && ln -s /opt/node/bin/node /usr/local/bin/node \
 && useradd -m -s /bin/bash runner && usermod -p '*' runner \
 && printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nAllowUsers runner\n' > /etc/ssh/sshd_config.d/orvlet-runner.conf
