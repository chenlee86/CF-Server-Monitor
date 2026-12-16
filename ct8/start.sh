#!/bin/sh
set -eu
umask 077
cd "$HOME/cf-server-monitor"
test -s live.sqlite
if [ -s supervisor.pid ] && kill -0 "$(cat supervisor.pid)" 2>/dev/null; then exit 0; fi
/usr/sbin/daemon -R 5 -P supervisor.pid -p live.pid -o live.log /usr/local/bin/node22 ct8/server.mjs live
