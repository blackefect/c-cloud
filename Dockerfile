# PVE Cloud Appliance – Docker image
#   docker build -t pve-cloud-appliance .      (oder: ./deploy.sh)
ARG PYTHON_IMAGE=python:3.13-alpine
FROM ${PYTHON_IMAGE}

ARG VERSION=dev
LABEL org.opencontainers.image.title="PVE Cloud Appliance" \
      org.opencontainers.image.description="Zentrale Verwaltung für Proxmox-VE-Hosts und -Cluster" \
      org.opencontainers.image.version="${VERSION}"

# A version that needs more than this (packages, Python) raises PVE_CLOUD_IMAGE below and IMAGE in app/server.py.
# ca-certificates: updates and online catalogue of the plugin store; openssh-client: Docker hosts (plugin); openssl: certificates and backup encryption; tini: PID 1 (signals, zombies)
RUN apk add --no-cache ca-certificates openssh-client openssl tini tzdata \
 && addgroup -S -g 10001 pvecloud \
 && adduser -S -D -H -u 10001 -G pvecloud -h /data -s /sbin/nologin pvecloud \
 && install -d -o pvecloud -g pvecloud -m 0700 /data

COPY app/ /app/
RUN find /app -name __pycache__ -prune -exec rm -rf {} + \
 && python3 -m compileall -q /app \
 && chmod -R a+rX,go-w /app

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PVE_CLOUD_RUNTIME=docker \
    PVE_CLOUD_IMAGE=1 \
    PVE_CLOUD_CONFIG=/data/config.json \
    PVE_CLOUD_STATE_DIR=/data \
    PVE_CLOUD_CERT=/data/tls/cert.pem \
    PVE_CLOUD_KEY=/data/tls/key.pem \
    PVE_CLOUD_LISTEN=:: \
    PVE_CLOUD_PORT=8443 \
    PVE_CLOUD_HTTP_PORT=8080

USER 10001:10001
VOLUME ["/data"]
EXPOSE 8443 8080
HEALTHCHECK --interval=30s --timeout=6s --start-period=30s --retries=3 CMD ["python3", "-I", "/app/healthcheck.py"]
ENTRYPOINT ["/sbin/tini", "--", "python3", "-I", "/app/launcher.py"]
