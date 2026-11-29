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

echo "[4/7] Verificando Swap (solo crea /swapfile si no existe swap activo)..."
if [[ "$(swapon --show | wc -l)" -eq 0 && ! -f /swapfile ]]; then
  fallocate -l "${SWAP_SIZE}" /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "[5/7] Instalando Tailscale (autenticar manualmente luego con: tailscale up)..."
if ! command -v tailscale &>/dev/null; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi

echo "[6/7] Configurando UFW base (Tailscale + SSH interno solo para subredes Docker de Coolify)..."
ufw default deny incoming
ufw default allow outgoing
ufw allow in on tailscale0
ufw allow from 10.0.0.0/8 to any port 22 proto tcp comment "Coolify Docker internal SSH"
ufw allow from 172.16.0.0/12 to any port 22 proto tcp comment "Coolify Docker internal SSH"
echo "NOTA: Autentica Tailscale y prueba acceso como '${DEPLOY_USER}' ANTES de ejecutar 'ufw enable'."
echo "NOTA: Para evitar que Docker salte UFW, añadir cadena DOCKER-USER en /etc/ufw/after.rules y after6.rules."

echo "[7/7] Plantilla SSH (/etc/ssh/sshd_config.d/00-edmarod-hardening.conf — prioridad sobre 50-cloud-init.conf):"
cat <<'EOF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
X11Forwarding no

Match Address 127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12
    PermitRootLogin prohibit-password
EOF

echo "Listo. Siguiente paso: copiar compose/docker-daemon.json a /etc/docker/daemon.json tras instalar Docker."