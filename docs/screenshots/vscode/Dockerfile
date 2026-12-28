# Real desktop VS Code on a virtual screen (Xvfb), driven over the Chrome
# DevTools Protocol. No access to the developer's own machine or settings.
FROM node:22-bookworm
ARG VSCODE_BUILD=latest
# Any Debian mirror works; pass one near you when deb.debian.org is slow.
ARG DEBIAN_MIRROR=http://deb.debian.org

RUN printf 'Acquire::ForceIPv4 "true";\nAcquire::http::Pipeline-Depth "0";\n' > /etc/apt/apt.conf.d/99network \
 && sed -i "s|http://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      xvfb xauth openbox xdotool procps ca-certificates curl \
      fonts-inter fonts-jetbrains-mono fonts-noto-color-emoji fonts-noto-core \
      libnss3 libatk1.0-0 libatk-bridge2.0-0 libgtk-3-0 libgbm1 libasound2 \
      libxss1 libxkbfile1 libsecret-1-0 libdrm2 libxshmfence1 libx11-xcb1 \
 && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL "https://update.code.visualstudio.com/${VSCODE_BUILD}/linux-x64/stable" | tar -xz -C /opt
# Screen recorder, GIF optimiser and a mouse pointer that is visible in recordings.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg gifsicle dmz-cursor-theme \
 && rm -rf /var/lib/apt/lists/*
COPY fonts.conf /etc/fonts/local.conf

USER node
WORKDIR /home/node
RUN npm init -y >/dev/null && npm install --no-audit --no-fund puppeteer-core@24
COPY --chown=node:node settings.json .config/Code/User/settings.json
COPY --chown=node:node openbox.xml .config/openbox/rc.xml
COPY --chown=node:node start.sh ./
RUN sed -i 's/\r$//' start.sh && chmod +x start.sh && mkdir my-project
CMD ["sleep", "infinity"]
