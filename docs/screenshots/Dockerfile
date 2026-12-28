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

ARG SERVER_ROLE=web
COPY setup-files.sh start.sh /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/setup-files.sh /usr/local/bin/start.sh \
 && chmod +x /usr/local/bin/setup-files.sh /usr/local/bin/start.sh \
 && su deploy -c "bash /usr/local/bin/setup-files.sh ${SERVER_ROLE}"

CMD ["/usr/local/bin/start.sh"]
