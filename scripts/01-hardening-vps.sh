#!/usr/bin/env bash
# ==============================================================================
# Fase 1 — Hardening inicial VPS Ubuntu 26.04 (32 GB RAM / 500 GB SSD)
# Ejecutar como root SOLO en el aprovisionamiento inicial y revisar antes de correr.
# ==============================================================================
set -euo pipefail

DEPLOY_USER="${DEPLOY_USER:-deploy}"
SWAP_SIZE="${SWAP_SIZE:-4G}"

echo "[1/7] Actualizando paquetes e instalando utilidades base..."
apt-get update && apt-get upgrade -y
apt-get install -y curl git ufw restic jq unattended-upgrades ca-certificates gnupg

echo "[2/7] Habilitando actualizaciones automáticas de seguridad..."
dpkg-reconfigure -f noninteractive unattended-upgrades

echo "[3/7] Creando usuario '${DEPLOY_USER}' si no existe..."
if ! id "${DEPLOY_USER}" &>/dev/null; then
  adduser --disabled-password --gecos "" "${DEPLOY_USER}"
  usermod -aG sudo "${DEPLOY_USER}"
  mkdir -p "/home/${DEPLOY_USER}/.ssh"
  if [[ -f /root/.ssh/authorized_keys ]]; then
    cp /root/.ssh/authorized_keys "/home/${DEPLOY_USER}/.ssh/authorized_keys"
  fi
  chown -R "${DEPLOY_USER}:${DEPLOY_USER}" "/home/${DEPLOY_USER}/.ssh"
  chmod 700 "/home/${DEPLOY_USER}/.ssh"
  chmod 600 "/home/${DEPLOY_USER}/.ssh/authorized_keys" || true
fi

echo "[4/7] Configurando Swap de seguridad (${SWAP_SIZE})..."
if [[ ! -f /swapfile ]]; then
  fallocate -l "${SWAP_SIZE}" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "[5/7] Instalando Tailscale (autenticar manualmente luego con: tailscale up --ssh)..."
if ! command -v tailscale &>/dev/null; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi

echo "[6/7] Configurando UFW base (recuerda autenticar Tailscale ANTES de bloquear SSH público)..."
ufw default deny incoming
ufw default allow outgoing
ufw allow in on tailscale0
echo "NOTA: Permite SSH temporal o autentica Tailscale antes de ejecutar 'ufw enable' y deshabilitar root SSH."

echo "[7/7] Hardening SSH (copiar a /etc/ssh/sshd_config.d/99-edmarod-hardening.conf tras verificar acceso por '${DEPLOY_USER}'):"
cat <<'EOF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
X11Forwarding no
EOF

echo "Listo. Siguiente paso: copiar compose/docker-daemon.json a /etc/docker/daemon.json tras instalar Docker."
