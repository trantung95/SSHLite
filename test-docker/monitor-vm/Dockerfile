# A virtual machine with what the kernel of Docker Desktop lacks: ZFS, Open vSwitch and control
# groups version 1. Built from Alpine packages only. See docker-compose.monitor-vm.yml.
FROM alpine:3.20 AS guest
RUN apk add --no-cache e2fsprogs qemu-img

# The servers with limits: containers inside the virtual machine, with nothing but busybox and sshd
RUN mkdir -p /container/etc/apk && cp -r /etc/apk/keys /etc/apk/repositories /container/etc/apk/ && \
    apk --root /container --initdb --no-cache add alpine-baselayout busybox openssh-server && \
    chroot /container adduser -D testuser && echo testuser:testpass | chroot /container chpasswd && \
    chroot /container ssh-keygen -A

RUN mkdir -p /guest/etc/apk /guest/etc/mkinitfs && cp -r /etc/apk/keys /etc/apk/repositories /guest/etc/apk/ && \
    echo 'features="base ext4 virtio"' > /guest/etc/mkinitfs/mkinitfs.conf && \
    apk --root /guest --initdb --no-cache add alpine-base linux-virt linux-firmware-none zfs zfs-virt btrfs-progs \
      openvswitch lxcfs lxcfs-openrc docker-engine docker-cli docker-openrc openssh sudo bash coreutils procps-ng iproute2

COPY setup.sh /guest/etc/local.d/monitor.start
RUN set -e; cd /guest; chmod 755 etc/local.d/monitor.start; \
    tar -C /container -cf opt/container.tar .; \
    echo monitor-vm > etc/hostname; \
    echo '/dev/vda / ext4 rw,relatime 0 1' > etc/fstab; \
    printf '%s\n' virtio_net zfs btrfs fuse openvswitch overlay br_netfilter > etc/modules; \
    echo 'rc_cgroup_mode="legacy"' >> etc/rc.conf; \
    printf '%s\n' 'auto lo' 'iface lo inet loopback' 'auto eth0' 'iface eth0 inet static' ' address 10.0.2.15/24' ' gateway 10.0.2.2' > etc/network/interfaces; \
    echo 'ttyS0::respawn:/sbin/getty -L ttyS0 115200 vt100' >> etc/inittab; \
    for s in devfs dmesg mdev hwdrivers; do chroot . rc-update add $s sysinit; done; \
    for s in modules sysctl hostname bootmisc networking cgroups; do chroot . rc-update add $s boot; done; \
    for s in lxcfs docker local; do chroot . rc-update add $s default; done; \
    for s in mount-ro killprocs; do chroot . rc-update add $s shutdown; done; \
    chroot . adduser -D -s /bin/bash testuser; echo testuser:testpass | chroot . chpasswd; \
    echo 'testuser ALL=(ALL) NOPASSWD: ALL' > etc/sudoers.d/testuser; \
    chroot . ssh-keygen -A

RUN mkdir /out && cp /guest/boot/vmlinuz-virt /guest/boot/initramfs-virt /out/ && rm -rf /guest/boot/* && \
    truncate -s 1500M /root.ext4 && mkfs.ext4 -q -d /guest /root.ext4 && \
    qemu-img convert -c -O qcow2 /root.ext4 /out/root.qcow2 && rm /root.ext4

FROM alpine:3.20
RUN apk add --no-cache qemu-system-x86_64
COPY --from=guest /out /vm
COPY start.sh /vm/
CMD ["sh", "/vm/start.sh"]
