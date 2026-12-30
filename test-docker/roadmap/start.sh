#!/bin/sh
# Starts the SSH server, and a small web server on port 8080 that says which container answers.
cat /etc/hostname > /home/testuser/whoami.txt
if command -v busybox >/dev/null; then
  mkdir -p /opt/lab/www && cat /etc/hostname > /opt/lab/www/index.html
  busybox httpd -p 8080 -h /opt/lab/www 2>/dev/null || busybox-extras httpd -p 8080 -h /opt/lab/www || true
fi
cat > /opt/lab/sshd_config <<C
Port 22
PasswordAuthentication yes
KbdInteractiveAuthentication no
PermitRootLogin no
StrictModes no
AllowTcpForwarding ${ALLOW_TCP_FORWARDING:-yes}
GatewayPorts clientspecified
MaxStartups 200
MaxSessions 100
Subsystem sftp internal-sftp
C
exec "$(command -v sshd || echo /usr/sbin/sshd)" -D -e -f /opt/lab/sshd_config
