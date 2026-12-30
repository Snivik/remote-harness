#!/bin/sh
# Build what a release holds, in dist/: the program as one file, and the installer that fetches and checks it.
set -eu
cd "$(dirname "$0")/.."
version=$(sed -n 's/^  "version": "\(.*\)",/\1/p' package.json)
rm -rf dist && mkdir dist
bun build src/cli.ts --target=bun --minify-syntax --outfile dist/remote-harness.js --define "process.env.HARNESS_WORKER_VERSION=\"$version\""
sum=$( (sha256sum dist/remote-harness.js 2>/dev/null || shasum -a 256 dist/remote-harness.js) | cut -d' ' -f1)
sed -e "s/@VERSION@/$version/" -e "s/@PROGRAM_SHA256@/$sum/" install.sh > dist/install.sh
echo "remote-harness $version in dist/"
