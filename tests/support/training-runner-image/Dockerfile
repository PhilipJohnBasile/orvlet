# SPDX-License-Identifier: Apache-2.0
# A disposable "user-owned runner" for the runner training acceptance tests (rows 1554, 1562, 1564;
# specs/runner-training-jobs-row-1562.md): sshd, a `runner` account that logs in with a key, a Python
# venv with MLX (CPU) and mlx-lm, and llama.cpp's llama-server copied from the official image.
# Build: DOCKER_HOST=unix://$HOME/.colima/default/docker.sock docker build -t orvlet-training-runner:1 tests/support/training-runner-image
FROM ghcr.io/ggml-org/llama.cpp:server AS llama
FROM ubuntu:24.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server ca-certificates python3 python3-venv libgomp1 procps \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd \
 && useradd -m -s /bin/bash runner \
 && passwd -l runner
RUN python3 -m venv /opt/orvlet-py \
 && /opt/orvlet-py/bin/pip install --no-cache-dir "mlx[cpu]==0.32.4" "mlx-lm==0.32.2" "numpy==2.5.4" \
 && /opt/orvlet-py/bin/python -c "import mlx.core as mx, mlx_lm; print(mx.__version__, mx.default_device())"
COPY --from=llama /app /opt/llama.cpp
RUN printf '/opt/llama.cpp\n' > /etc/ld.so.conf.d/llama.conf && ldconfig \
 && ln -s /opt/llama.cpp/llama-server /usr/local/bin/llama-server && llama-server --version
