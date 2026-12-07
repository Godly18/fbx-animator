#!/usr/bin/env bash
# Copies the three.js files the app needs into the Android assets folder.
# Run once on your computer (needs Node.js/npm). On Windows use Git Bash or WSL.
set -euo pipefail
VERSION="0.170.0"
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="$HERE/app/src/main/assets/www/lib/three"
TMP="$(mktemp -d)"
cd "$TMP"
npm init -y >/dev/null
npm install "three@$VERSION" "@dimforge/rapier3d-compat@0.14.0" >/dev/null
SRC="$TMP/node_modules/three"
rm -rf "$DEST"; mkdir -p "$DEST/build" "$DEST/examples/jsm"
cp "$SRC"/build/three.module.js "$DEST/build/"
[ -f "$SRC/build/three.core.js" ] && cp "$SRC/build/three.core.js" "$DEST/build/"
cd "$SRC/examples/jsm"
for f in controls/OrbitControls.js controls/TransformControls.js loaders/FBXLoader.js loaders/TGALoader.js loaders/GLTFLoader.js \
         exporters/GLTFExporter.js curves/NURBSCurve.js curves/NURBSUtils.js libs/fflate.module.js \
         utils/BufferGeometryUtils.js utils/TextureUtils.js; do
  [ -f "$f" ] && mkdir -p "$DEST/examples/jsm/$(dirname "$f")" && cp "$f" "$DEST/examples/jsm/$f"
done
RAPIER="$HERE/app/src/main/assets/www/lib/rapier"
rm -rf "$RAPIER"; mkdir -p "$RAPIER"
cp "$TMP/node_modules/@dimforge/rapier3d-compat/rapier.es.js" "$RAPIER/"
rm -rf "$TMP"
echo "Rapier 0.14.0 copied to $RAPIER"
echo "three.js $VERSION copied to $DEST"
