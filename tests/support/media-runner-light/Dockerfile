# SPDX-License-Identifier: Apache-2.0
# A lightweight user-owned media runner for the row 1565 hybrid-video proof: Ubuntu with sshd,
# cron, procps, python3 and ffmpeg. No learned models and no GPU; the declared tool is
# tests/support/media-runner-light/orvlet_media_tool.py (procedural image/audio/music and an
# ffmpeg pan/zoom video from stage 1's still).
FROM ubuntu:24.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash ca-certificates cron ffmpeg openssh-server procps python3 \
 && rm -rf /var/lib/apt/lists/* /var/run/sshd \
 && mkdir -p /var/run/sshd /opt/orvlet-media \
 && useradd -m -s /bin/bash runner \
 && usermod -p '*' runner \
 && printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nAllowUsers runner\n' > /etc/ssh/sshd_config.d/orvlet-runner.conf
COPY orvlet_media_tool.py /opt/orvlet-media/light-tool.py
RUN chmod 0755 /opt/orvlet-media/light-tool.py && chown -R runner:runner /opt/orvlet-media
