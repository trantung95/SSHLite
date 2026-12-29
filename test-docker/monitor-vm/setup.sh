#!/bin/sh
# Runs inside the virtual machine at the end of its start. sshd starts last: when it answers,
# everything else is ready.
exec >/var/log/monitor-setup.log 2>&1
set -x
fill() { dd if=/dev/urandom of="$1" bs=1M count="$2"; }

# A pool that is nearly full because of what df cannot see: a volume and a dataset without a mount.
zpool create -O compression=off tank /dev/vdb
zfs create -o recordsize=16K tank/home
zfs create -o mountpoint=/srv/db -o quota=30M tank/db
zfs create tank/hidden
zfs create -V 16M -o primarycache=metadata tank/volume
fill /tank/home/file 100
fill /srv/db/file 28
fill /tank/hidden/file 125
mdev -s
fill /dev/zd0 16
zfs unmount tank/hidden
zfs set canmount=noauto tank/hidden
# Debian, Ubuntu and Proxmox let every account use this device; mdev of Alpine does not.
chmod 666 /dev/zfs

mkfs.btrfs -q /dev/vdc
mkdir -p /mnt/top /mnt/data /mnt/backup
mount /dev/vdc /mnt/top
btrfs subvolume create /mnt/top/@data
btrfs subvolume create /mnt/top/@data/nested
btrfs subvolume create /mnt/top/@backup
mkdir /mnt/top/@data/plain
fill /mnt/top/@data/plain/file 20
fill /mnt/top/@data/nested/file 60
fill /mnt/top/@backup/file 30
umount /mnt/top
mount -o subvol=@data /dev/vdc /mnt/data
mount -o subvol=@backup /dev/vdc /mnt/backup

# eth1 is a port of the bridge, and so is the network card of a guest ("port1"), as on a host of
# virtual machines. What the guest sends passes port1, the bridge and eth1.
mkdir -p /var/run/openvswitch /etc/openvswitch
ovsdb-tool create /etc/openvswitch/conf.db /usr/share/openvswitch/vswitch.ovsschema
ovsdb-server --remote=punix:/var/run/openvswitch/db.sock --pidfile --detach --log-file=/var/log/ovsdb.log
ovs-vsctl --no-wait init
ovs-vswitchd --pidfile --detach --log-file=/var/log/ovs.log
ip netns add guest
ip link add port1 type veth peer name eth0 netns guest
ovs-vsctl add-br bridge0 -- add-port bridge0 eth1 -- add-port bridge0 port1
ip link set eth1 up
ip link set port1 up
ip link set bridge0 up
ip addr add 10.0.3.15/24 dev bridge0
ip -n guest addr add 10.0.3.16/24 dev eth0
ip -n guest link set eth0 up

until docker info >/dev/null 2>&1; do sleep 0.5; done
docker import /opt/container.tar server
run() { name=$1; port=$2; shift 2; docker run -d --name "$name" --hostname "monitor-$name" -p "$port:22" "$@" server /usr/sbin/sshd -D -e; }
run limited 2242 --cpus 0.5 --memory 128m
run pinned 2244 --cpuset-cpus 1
# The way the lxcfs project describes for Docker; LXC does the same by itself.
set --
for f in cpuinfo diskstats loadavg meminfo stat swaps uptime; do set -- "$@" -v "/var/lib/lxcfs/proc/$f:/proc/$f"; done
run lxcfs 2243 --cpuset-cpus 1 --memory 128m "$@"

/usr/sbin/sshd
