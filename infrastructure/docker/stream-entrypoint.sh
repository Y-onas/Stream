#!/bin/sh
set -eu

# Railway mounts its volume as root. Prepare its dedicated directories, then
# replace this process with the unprivileged Go service so it receives SIGTERM.
if [ "$(id -u)" = 0 ]; then
    if [ "${RAILWAY_VOLUME_MOUNT_PATH:-}" != /hub-data ] || [ ! -d /hub-data ] || [ -L /hub-data ]; then
        echo 'Expected the Railway stream volume at /hub-data' >&2
        exit 1
    fi
    for dir in /hub-data /hub-data/sessions /hub-data/state; do
        if [ -L "$dir" ]; then
            echo 'Stream data directories must not be symbolic links' >&2
            exit 1
        fi
        mkdir -p "$dir"
        chown 10001:10001 "$dir"
        chmod 700 "$dir"
    done
    for file in /hub-data/sessions/telegram.session.json /hub-data/state/catalogue.json; do
        if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then
            echo 'Stream data files must be regular files' >&2
            exit 1
        fi
        if [ -f "$file" ]; then
            chown 10001:10001 "$file"
            chmod 600 "$file"
        fi
    done
    export TELEGRAM_SESSION_PATH=/hub-data/sessions/telegram.session.json
    export CATALOGUE_PATH=/hub-data/state/catalogue.json
    exec su-exec 10001:10001 /usr/local/bin/stream-service "$@"
fi

exec /usr/local/bin/stream-service "$@"
