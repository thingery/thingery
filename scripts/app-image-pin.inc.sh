# app-image-pin.inc.sh — resolve the app image pin before any compose call
# (THI-5019). Source this from scripts that invoke `docker compose` on
# docker-compose.prod.yml: the compose file hard-fails on an unpinned
# APP_IMAGE_TAG (:? guard), so every caller must resolve one first.
#
# Resolution order: shell env -> wrapper-written pin file -> running
# container. Aborts loudly (exit 2) when nothing resolves. Prints nothing
# else. Byte-identical twin kept in both repos (public scripts/, platform
# deploy/); references only the documented /opt/thingery runtime paths
# (public docs/deploy-vps.md, platform docs/deploy-web.md).

# shellcheck shell=bash
# Resolve the app image pin (THI-5019): shell env -> wrapper-written pin file ->
# running container. Aborts loudly when nothing resolves. Prints nothing else.
thi5019_pin="${APP_IMAGE_TAG:-}"
if [ -z "$thi5019_pin" ] && [ -r "${THINGERY_APP_IMAGE_PIN_FILE:-/opt/thingery/.app-image-pin}" ]; then
  thi5019_pin=$(cat "${THINGERY_APP_IMAGE_PIN_FILE:-/opt/thingery/.app-image-pin}" 2>/dev/null | tail -n 1)
fi
if [ -z "$thi5019_pin" ]; then
  thi5019_pin=$(docker inspect thingery-app-1 --format '{{index .Config.Image}}' 2>/dev/null | sed 's/.*://')
fi
if [ -z "$thi5019_pin" ]; then
  echo "THI-5019: cannot resolve APP_IMAGE_TAG (no env, no pin file, no running app container); refusing to invoke compose" >&2
  exit 2
fi
export APP_IMAGE_TAG="$thi5019_pin"
