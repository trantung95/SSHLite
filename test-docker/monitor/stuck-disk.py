"""A disk whose program takes every request and answers none, as sshfs or rclone do when their
own connection is gone. Whoever asked can then not even be ended with kill -9."""
import ctypes, os, struct, sys

folder = sys.argv[1] if len(sys.argv) > 1 else '/mnt/stuck'
os.makedirs(folder, exist_ok=True)
fuse = os.open('/dev/fuse', os.O_RDWR)
libc = ctypes.CDLL(None, use_errno=True)
options = f'fd={fuse},rootmode=40000,user_id=0,group_id=0,allow_other'.encode()
if libc.mount(b'stuck-server', os.fsencode(folder), b'fuse.sshfs', 0, options):
    raise OSError(ctypes.get_errno(), 'mount')

request = os.read(fuse, 1 << 20)
number = struct.unpack_from('<IIQ', request)[2]
answer = struct.pack('<IIIIHHI', 7, 31, 65536, 0, 12, 9, 131072).ljust(64, b'\0')
os.write(fuse, struct.pack('<IiQ', 16 + len(answer), 0, number) + answer)
while True:
    os.read(fuse, 1 << 20)
