#!/bin/sh
set -eu
cd /app
npx prisma migrate deploy
exec "$@"
