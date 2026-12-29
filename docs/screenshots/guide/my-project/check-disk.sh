#!/bin/bash
# Warn when a disk is almost full.
echo "Checking $(hostname)"
df -h / | awk 'NR == 2 { print "Disk used: " $5 }'
