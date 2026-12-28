#!/bin/bash
# Start the demo application under pm2 (when this server has one), then sshd.
su - deploy -c 'cd ~/apps/* && [ -f ecosystem.config.js ] && pm2 start ecosystem.config.js' || true
exec /usr/sbin/sshd -D -e
