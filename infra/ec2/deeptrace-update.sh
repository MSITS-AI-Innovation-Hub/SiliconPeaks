#!/usr/bin/env bash
# Pulls the images CI pushed to ECR, syncs defaults.env from the backend image, and recreates only the
# containers whose image or settings changed.
# Run by deeptrace-update.timer from the folder holding infra/ec2/docker-compose.yml.
# Needs amazon-ecr-credential-helper ({"credsStore":"ecr-login"} in ~/.docker/config.json).
set -euo pipefail
cd "${DEEPTRACE_DIR:-/home/ubuntu/infra}"
docker compose pull -q

# The backend image carries the infra/ec2/defaults.env of the commit it was built from. Copy it here so
# setting changes deploy with the image, and a rollback (DEEPTRACE_IMAGE_TAG) brings its own defaults.
# Images built before this existed have no copy; the host file is then left as it is.
# .env still overrides it.
sync_defaults() {
  local image cid tmp
  image=$(docker compose config --images | grep -m1 '/deeptrace-backend:') || return 0
  tmp=$(mktemp)
  cid=$(docker create "$image")
  if docker cp "$cid:/app/deploy/defaults.env" "$tmp" 2>/dev/null; then
    if ! cmp -s "$tmp" defaults.env; then
      [ -f defaults.env ] && cp defaults.env defaults.env.previous
      install -m 644 "$tmp" defaults.env
      echo "defaults.env updated from $image (previous copy: defaults.env.previous)"
    fi
  else
    echo "$image has no /app/deploy/defaults.env; keeping the host copy"
  fi
  docker rm "$cid" >/dev/null
  rm -f "$tmp"
}
sync_defaults

# Compose also recreates the backend when defaults.env changed, since its environment is part of the config.
docker compose up -d --remove-orphans
docker image prune -f >/dev/null
