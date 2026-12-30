#!/bin/sh
# Turns a plain distribution image into an SSH test server. Runs while the image is built.
# FLAVOR=full installs archive tools; FLAVOR=bare keeps only what the image has.
set -eu

if command -v apk >/dev/null; then
  apk add --no-cache openssh-server busybox-extras
  [ "$FLAVOR" = bare ] || apk add --no-cache tar zip unzip xz bzip2
elif command -v apt-get >/dev/null; then
  # Some caches between here and the mirror serve broken files: ask for fresh ones, and try again
  printf 'Acquire::http::No-Cache "true";\nAcquire::http::Pipeline-Depth "0";\nAcquire::Retries "5";\n' > /etc/apt/apt.conf.d/99lab
  for _ in 1 2 3 4 5; do
    apt-get update -o APT::Update::Error-Mode=any && break
    rm -rf /var/lib/apt/lists/*; sleep 3
  done
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server zip unzip xz-utils bzip2 procps busybox
  rm -rf /var/lib/apt/lists/*
elif command -v dnf >/dev/null; then
  # Everything a test needs is installed here: a download during a test makes it depend on the mirror
  . /etc/os-release
  extra=''; [ "$ID" != fedora ] || extra=fish
  dnf install -y openssh-server shadow-utils passwd sudo tar gzip zip unzip xz bzip2 procps-ng findutils $extra && dnf clean all
elif command -v zypper >/dev/null; then
  zypper --non-interactive install openssh-server shadow tar gzip zip unzip xz bzip2 procps findutils && zypper clean -a
elif command -v pacman >/dev/null; then
  pacman -Sy --noconfirm openssh zip unzip xz bzip2 procps-ng && rm -rf /var/cache/pacman/pkg/*
fi

add_user() {
  if command -v useradd >/dev/null; then useradd -m -s /bin/sh "$1"; else adduser -D -s /bin/sh "$1"; fi
  echo "$1:$2" | chpasswd
  home=$(eval echo "~$1")
  mkdir -p "$home/.ssh" && chmod 700 "$home/.ssh"
  chown -R "$1" "$home/.ssh"
}
# Test values, used only by these containers
add_user testuser testpass
add_user admin adminpass

ssh-keygen -A
mkdir -p /run/sshd /var/empty /opt/lab
