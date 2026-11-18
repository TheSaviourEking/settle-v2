# Postgres plus WAL-G, for continuous WAL archiving and base backups to object storage.
# The WAL-G release is pinned and its tarball is verified against the SHA-256 published beside it on the
# release page (https://github.com/wal-g/wal-g/releases/tag/v3.0.10). Bumping WALG_VERSION means
# replacing both checksums; the build fails on a mismatch.
FROM postgres:17.12

ARG WALG_VERSION=v3.0.10
ARG WALG_SHA256_AMD64=03ead332e08282be8e57dc10762fd2c418ba6a38262f6e3d096252ef45339fd5
ARG WALG_SHA256_ARM64=b472c96cf4b34377bf45a7c2cc3bc7a60e8eef369c7e956786143bebd378ed0c
ARG TARGETARCH

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl libsodium23; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) asset=wal-g-pg-24.04-amd64; sum="$WALG_SHA256_AMD64" ;; \
      arm64) asset=wal-g-pg-24.04-aarch64; sum="$WALG_SHA256_ARM64" ;; \
      *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o "/tmp/${asset}.tar.gz" "https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}/${asset}.tar.gz"; \
    echo "${sum}  /tmp/${asset}.tar.gz" | sha256sum -c -; \
    tar -xzf "/tmp/${asset}.tar.gz" -C /tmp; \
    install -m 0755 "/tmp/${asset}" /usr/local/bin/wal-g; \
    rm -f "/tmp/${asset}" "/tmp/${asset}.tar.gz"; \
    rm -rf /var/lib/apt/lists/*; \
    wal-g --version

# WAL-G reads these from the environment. The key arrives as 64 hex characters (32 bytes).
# Path-style addressing works with R2 and with MinIO. Credentials and the bucket prefix are not set
# here: they come from the owner env file at run time.
ENV WALG_LIBSODIUM_KEY_TRANSFORM=hex \
    AWS_S3_FORCE_PATH_STYLE=true \
    AWS_REGION=auto

# Fail closed on encryption: WAL-G encrypts only when WALG_LIBSODIUM_KEY is set, so every entry point
# that could upload refuses to run without a well-formed key (64 hex characters).
COPY require-key.sh /usr/local/bin/settle-require-key
COPY archive-wal.sh /usr/local/bin/archive-wal
COPY entrypoint.sh /usr/local/bin/settle-entrypoint
COPY backup.sh /usr/local/bin/settle-backup
RUN chmod 0755 /usr/local/bin/settle-require-key /usr/local/bin/archive-wal /usr/local/bin/settle-entrypoint /usr/local/bin/settle-backup
ENTRYPOINT ["settle-entrypoint"]
CMD ["postgres"]
