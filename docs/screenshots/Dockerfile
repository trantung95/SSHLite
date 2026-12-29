# Demo server for the README screenshots: a real OpenSSH server with a small
# shop application that really runs under pm2, so nothing on screen is faked.
FROM node:22-bookworm

# Docker Desktop behind some VPNs stalls on IPv6 and on pipelined HTTP.
RUN printf 'Acquire::ForceIPv4 "true";\nAcquire::http::Pipeline-Depth "0";\n' > /etc/apt/apt.conf.d/99network \
 && apt-get update \
 && apt-get install -y --no-install-recommends openssh-server procps htop cron less \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --no-audit --no-fund pm2 \
 && mkdir -p /run/sshd

# Throwaway account: the containers publish no port and sit on an internal network.
RUN useradd -m -s /bin/bash deploy && echo 'deploy:demo' | chpasswd

# ss for the port count of the monitor, inotifywait so that open files are watched instead of polled.
ARG DEBIAN_MIRROR=http://deb.debian.org
RUN sed -i "s#http://deb.debian.org#${DEBIAN_MIRROR}#" /etc/apt/sources.list.d/debian.sources \
 && apt-get update && apt-get install -y --no-install-recommends iproute2 inotify-tools && rm -rf /var/lib/apt/lists/*

# The web server runs systemd, so that the service manager and Sudo Mode show real services.
RUN apt-get update && apt-get install -y --no-install-recommends systemd systemd-sysv dbus sudo nginx-light redis-server && rm -rf /var/lib/apt/lists/* \
 && usermod -aG sudo deploy \
 && systemctl mask getty.target systemd-udevd.service systemd-logind.service systemd-networkd-wait-online.service >/dev/null 2>&1 || true
# These units change the kernel, which every container and WSL distribution on the computer shares.
RUN for u in systemd-binfmt.service proc-sys-fs-binfmt_misc.automount proc-sys-fs-binfmt_misc.mount systemd-sysctl.service systemd-modules-load.service; do ln -sf /dev/null /etc/systemd/system/$u; done
RUN printf '#!/bin/sh\nmount -o remount,rw /sys/fs/cgroup && exec /lib/systemd/systemd\n' > /usr/local/bin/boot-systemd && chmod +x /usr/local/bin/boot-systemd
# Redis asks for a user namespace, which a container may not create.
RUN mkdir -p /etc/systemd/system/redis-server.service.d && printf '[Service]\nPrivateUsers=no\n' > /etc/systemd/system/redis-server.service.d/container.conf
RUN printf '# Nightly jobs of the shop\n15 2 * * * $HOME/apps/storefront/scripts/backup.sh\n0 6 * * 1 $HOME/apps/storefront/scripts/weekly-report.sh\n' | crontab -u deploy -
COPY storefront.service invoice-mailer.service /etc/systemd/system/
RUN sed -i 's/\r$//' /etc/systemd/system/storefront.service /etc/systemd/system/invoice-mailer.service && systemctl enable storefront.service invoice-mailer.service

ARG SERVER_ROLE=web
COPY setup-files.sh start.sh /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/setup-files.sh /usr/local/bin/start.sh \
 && chmod +x /usr/local/bin/setup-files.sh /usr/local/bin/start.sh \
 && su deploy -c "bash /usr/local/bin/setup-files.sh ${SERVER_ROLE}"

CMD ["/usr/local/bin/start.sh"]
