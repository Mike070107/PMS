#!/bin/sh
# PM2 runs this worker as ubuntu with the production API as working directory.
set -eu
worker_directory=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
while true; do
  if /usr/bin/flock -n "$worker_directory/run.lock" /usr/bin/timeout 90 /usr/local/bin/node --env-file=.env "$worker_directory/0976d052.cjs"; then
    :
  else
    echo "Fenghua owner sync exited with status $?" >&2
  fi
  sleep 300
done
