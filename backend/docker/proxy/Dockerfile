FROM debian:bookworm-slim

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    pipx \
    iptables \
    iproute2 \
    util-linux \
    libcap2-bin \
    procps \
    curl \
    jq \
    ca-certificates \
    ulogd2 \
    openssh-client

# Install mitmproxy + httpx system-wide so uid 9999 can execute mitmdump
# httpx is required by addon.py for REST-fetch secret resolution (issue #1134)
ENV PIPX_HOME=/opt/pipx
ENV PIPX_BIN_DIR=/usr/local/bin
# Issue #2409: pinned to 11.0.2, the last release supporting bookworm's system Python 3.11
# (mitmproxy >= 11.1 needs Python >= 3.12). Moving to a newer mitmproxy means a base-image bump.
# backend/tests/test_proxy_mitmproxy_outcome_2409.py parses this pin and runs the addon on it.
RUN pipx install mitmproxy==11.0.2 && pipx inject mitmproxy httpx

# Dedicated non-root user for mitmdump; UID 9999 used in iptables owner match
# to exclude mitmdump's upstream connections from TPROXY re-interception loop.
RUN useradd -r -u 9999 -s /bin/false mitmproxy

# Dedicated non-root user for CoreDNS; UID 9998 exempted in UDP default-deny
# so CoreDNS can make upstream UDP DNS queries (e.g. to 8.8.8.8).
# setcap grants cap_net_bind_service on the binary so it can bind :53 as
# a non-root user without needing ambient capabilities at runtime.
RUN useradd -r -u 9998 -s /bin/false coredns

# Install CoreDNS
ARG COREDNS_VERSION=1.12.1
RUN curl -fsSL "https://github.com/coredns/coredns/releases/download/v${COREDNS_VERSION}/coredns_${COREDNS_VERSION}_linux_amd64.tgz" \
    | tar -xz -C /usr/local/bin/ \
    && chmod +x /usr/local/bin/coredns \
    && setcap cap_net_bind_service=+ep /usr/local/bin/coredns

# Copy configuration
COPY allowlist.json /etc/proxy/allowlist.json
COPY Corefile /etc/coredns/Corefile
COPY addon.py /etc/proxy/addon.py
COPY access_events.py /etc/proxy/access_events.py
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# CA cert output directory — outside /root/ so uid 9999 can traverse to it.
# /root/ is mode 700; any path under it is unreachable by non-root users.
RUN mkdir -p /var/lib/mitmproxy && chown 9999:9999 /var/lib/mitmproxy
VOLUME /var/lib/mitmproxy

# mitmdump: transparent HTTP/HTTPS interception
EXPOSE 8080
# mitmdump: SOCKS5 listener for non-HTTP TCP (SSH via ncat ProxyCommand)
EXPOSE 1080
# CoreDNS
EXPOSE 53/udp 53/tcp

ENTRYPOINT ["/entrypoint.sh"]
