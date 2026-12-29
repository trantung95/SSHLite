#!/bin/sh
# The disks are new on every start, so every run begins with the same server.
cd /vm || exit 1
truncate -s 448M zfs.raw
truncate -s 512M btrfs.raw
drive() { echo "-drive file=$1,if=virtio,format=$2,cache=unsafe$3"; }
exec qemu-system-x86_64 -enable-kvm -cpu host -smp 2 -m 1024 -nographic -no-reboot \
  -kernel vmlinuz-virt -initrd initramfs-virt \
  -append "root=/dev/vda rootfstype=ext4 modules=virtio_pci,virtio_blk,ext4 console=ttyS0 quiet" \
  $(drive root.qcow2 qcow2 ,snapshot=on) $(drive zfs.raw raw) $(drive btrfs.raw raw) \
  -nic user,model=virtio-net-pci,hostfwd=tcp::2241-:22,hostfwd=tcp::2242-:2242,hostfwd=tcp::2243-:2243,hostfwd=tcp::2244-:2244 \
  -nic user,model=virtio-net-pci,net=10.0.3.0/24
