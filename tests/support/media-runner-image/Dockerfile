# SPDX-License-Identifier: Apache-2.0
# The "user-owned media runner" image of tests/media-tool-routes-container.row1565.test.ts
# (specs/media-tool-routes.md): Ubuntu 24.04 with sshd, cron and a key-only `runner` account
# (tests/support/containerRunner.ts), Node.js 26.12.0, ffmpeg, and a CPU PyTorch venv with the
# diffusers / transformers versions the example media tool (scripts/media-tools/orvlet_media_tool.py)
# needs, plus the ACE-Step 1.5 package (MIT, github.com/ace-step/ACE-Step-1.5, version 1.5.0).
#
# Reconstructed on 2026-10-24 from `docker history` of the image the 2026-10-18 runs used
# (orvlet-media-runner:1, id sha256:dabbdd7c3b07eb8035ea7c3d030d57ef4d41ebb8ffae06695d886c6889aff77c);
# the row 1565 receipt of 2026-10-24 ran that same image id. `pip-freeze.txt` is that image's
# resolved environment. The ACE-Step source tree is not pinned to a commit (it was copied without
# version control); its content digest is recorded in the receipt.
# Build: put an ACE-Step 1.5.0 checkout in ./acestep-src and node-v26.12.0-linux-arm64.tar.xz here, then
#   docker build -t orvlet-media-runner:1 tests/support/media-runner-image
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends vsftpd openssh-server cron ca-certificates curl git \
 && rm -rf /var/lib/apt/lists/* && mkdir -p /var/run/sshd /var/run/vsftpd/empty
ARG NODE_SHA256=fd6cc729fa4448c2ac27c3fca5606019ced63c65a15c152c8df03e0cbce7f4c5
COPY node-v26.12.0-linux-arm64.tar.xz /tmp/node.tar.xz
RUN echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
 && apt-get update && apt-get install -y --no-install-recommends xz-utils procps && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 && rm /tmp/node.tar.xz \
 && ln -s /opt/node/bin/node /usr/local/bin/node \
 && useradd -m -s /bin/bash runner && passwd -d runner >/dev/null && usermod -p '*' runner \
 && printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nAllowUsers runner\n' > /etc/ssh/sshd_config.d/orvlet-runner.conf
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 && rm -rf /var/lib/apt/lists/*
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 python3-venv ffmpeg util-linux coreutils && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/orvlet-media/venv \
 && /opt/orvlet-media/venv/bin/pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch==2.11.0 torchaudio==2.11.0 \
 && /opt/orvlet-media/venv/bin/pip install --no-cache-dir diffusers==0.39.0 transformers==4.57.6 accelerate==1.15.0 soundfile loguru einops scipy diskcache toml numpy sentencepiece protobuf "vector-quantize-pytorch>=1.27.15" pillow
COPY acestep-src /opt/orvlet-media/acestep-src
RUN /opt/orvlet-media/venv/bin/pip install --no-cache-dir --no-deps -e /opt/orvlet-media/acestep-src
