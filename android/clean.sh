#!/usr/bin/env bash
set -euo pipefail

APP_ID=${APP_ID:-com.textreaderapp}
PORT=${PORT:-8081}
DEEP=${DEEP:-1}   # set DEEP=1 for heavy cache nuking

say() { echo "==> $*"; }

say "Stopping Metro on port ${PORT}"
if command -v lsof >/dev/null 2>&1; then
  PIDS=$(lsof -ti tcp:${PORT} || true)
  [ -n "${PIDS}" ] && kill -9 ${PIDS} || true
else
  if command -v powershell.exe >/dev/null 2>&1; then
    powershell.exe -NoProfile -Command \
      "Get-NetTCPConnection -LocalPort ${PORT} -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id \$_.OwningProcess -Force }" || true
  fi
fi

say "Uninstalling ${APP_ID}"
adb uninstall "${APP_ID}" >/dev/null 2>&1 || true

say "Removing project build outputs"
rm -rf node_modules || true
rm -rf android/.cxx android/app/.cxx || true
rm -rf android/app/build android/build android/.gradle || true
rm -rf android/app/src/main/assets || true

say "Clearing Metro/Babel caches"
rm -rf node_modules/.cache || true
# Windows Metro temp cache (best-effort)
if command -v powershell.exe >/dev/null 2>&1; then
  powershell.exe -NoProfile -Command \
    "Remove-Item -Recurse -Force \$env:LOCALAPPDATA\\Temp\\metro-cache -ErrorAction SilentlyContinue" || true
fi

say "Clearing RN codegen outputs"
rm -rf android/app/build/generated/source/codegen || true
rm -rf android/build/generated/source/codegen || true
rm -rf node_modules/.cache/react-native-codegen || true

if [ "${DEEP}" = "1" ]; then
  say "DEEP clean: remove native/.cxx and /build inside node_modules"
  # Reanimated, Screens, etc.
  find node_modules -type d -name ".cxx" -prune -exec rm -rf {} + 2>/dev/null || true
  find node_modules -path "*/android/build" -type d -prune -exec rm -rf {} + 2>/dev/null || true

  say "DEEP clean: nuke user Gradle caches for realm/react/reanimated/screens (this will redownload a lot)"
  rm -rf "${HOME}/.gradle/caches/modules-2/files-2.1/io.realm" || true
  rm -rf "${HOME}/.gradle/caches/modules-2/files-2.1/com.facebook.react" || true
  rm -rf "${HOME}/.gradle/caches/modules-2/files-2.1/com.swmansion.reanimated" || true
  rm -rf "${HOME}/.gradle/caches/modules-2/files-2.1/com.swmansion.rnscreens" || true
  rm -rf "${HOME}/.gradle/caches/transforms-3" || true

  say "Stopping any Gradle daemons"
  (cd android && ./gradlew --stop) || true
fi

say "Installing JS deps"
if command -v yarn >/dev/null 2>&1; then
  yarn install --frozen-lockfile || yarn install
else
  npm ci || npm install
fi

# (Optional) reapply patches if you use patch-package
# npx patch-package || true

say "Gradle clean / assembleDebug / installDebug"
pushd android >/dev/null
./gradlew clean
./gradlew assembleDebug
./gradlew installDebug -PreactNativeDevServerPort=${PORT}
popd >/dev/null

say "Done ✅"
