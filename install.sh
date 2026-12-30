#!/bin/sh
# Installs remote-harness on this machine and walks you through setting it up:
#
#   curl -fsSL https://github.com/Snivik/remote-harness/releases/latest/download/install.sh | sh
#
# It puts everything in ~/.agent-harness, plus one command, `remote-harness`. With nobody at the terminal, or to skip
# the questions, give the answers: … | sh -s -- --yes --public
# (scripts/build.sh fills in the version and checksum below for a release.)
set -eu

VERSION="@VERSION@"
PROGRAM_SHA256="@PROGRAM_SHA256@"
URL="${REMOTE_HARNESS_URL:-https://github.com/Snivik/remote-harness/releases/download/v$VERSION}"

# The program runs on Bun: this exact version, from npm's registry, checked against these.
BUN_VERSION="1.4.2"
bun_sha256() {
  case "$1" in
    linux-x64) echo 0c75e0b94e9d56cece77abb7d03e9995b47b79506df5dcca3046eeb888db5934 ;;
    linux-x64-baseline) echo 129ae8dfaca565e8008735e3d6adae7515421c5b226d6f1f90c4bcb35803a647 ;;
    linux-x64-musl) echo b1e11fb1f39e4cdaeb8d703304a68c6ca8a78eb6450f639973e83348b02fdbe4 ;;
    linux-x64-musl-baseline) echo 9c52c9f2daba8c597d414e994ed96b210e8e795deb8b169a9c086d48d752a34b ;;
    linux-aarch64) echo 9ab3970a19660b5cd089f17fb021d900e1ca1b988dafd461d66d0a0ff4d6eac4 ;;
    linux-aarch64-musl) echo 47d82b8fac2fb24613ddf27d4b7a6da2c47cf966e4c03ce50792e4ce9cd8ae13 ;;
    darwin-aarch64) echo a9df486eaf7e9db9bdebb1fa425e8c9809abd783b1c518d1dbc5096a53b861ed ;;
    darwin-x64) echo e3d28d332a1f54812812635bbcc30b68089c3d8fe12ab055b1aacad6b58d6c45 ;;
    darwin-x64-baseline) echo 625b1f4fd5460fcd62ef8e4b672f181ef22bcdf4a15275eeac790c708add4950 ;;
  esac
}

say() { printf '%s\n' "$*"; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

fetch() { # fetch URL FILE
  if have curl; then curl -fsSL --retry 2 -o "$2" "$1"; else wget -qO "$2" "$1"; fi || fail "Couldn't download $1"
}

sha256() {
  if have sha256sum; then sha256sum "$1"; elif have shasum; then shasum -a 256 "$1"; else openssl dgst -sha256 -r "$1"; fi | cut -d' ' -f1
}

platform() {
  os=$(uname -s); arch=$(uname -m); musl=""; base=""
  case "$arch" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=aarch64 ;;
    *) fail "It needs a 64-bit Intel, AMD or ARM processor; this is $arch." ;;
  esac
  case "$os" in
    Linux)
      if ls /lib/ld-musl-* >/dev/null 2>&1; then musl="-musl"; fi
      if [ "$arch" = x64 ] && ! grep -qw avx2 /proc/cpuinfo 2>/dev/null; then base="-baseline"; fi
      echo "linux-$arch$musl$base" ;;
    Darwin)
      # A terminal running under Rosetta says x86_64 on Apple silicon.
      if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then arch=aarch64; fi
      if [ "$arch" = x64 ] && ! sysctl -n machdep.cpu.leaf7_features 2>/dev/null | grep -qi avx2; then base="-baseline"; fi
      echo "darwin-$arch$base" ;;
    *) fail "It runs on Linux and macOS, not $os." ;;
  esac
}

# git (for projects) and what Claude Code's installer needs, from the system's packages, where they're missing.
packages() {
  need=""
  have git || need="$need git"
  have curl || have wget || need="$need curl"
  have bash || need="$need bash"
  have tar || need="$need tar"
  if [ "$(uname -s)" = Darwin ]; then
    [ -z "$need" ] || fail "Install Apple's command line tools first (xcode-select --install), then run this again."
    return 0
  fi
  if have apk; then
    for p in libgcc libstdc++ ripgrep; do apk info -e "$p" >/dev/null 2>&1 || need="$need $p"; done
  fi
  [ -n "$need" ] || return 0
  root=""
  if [ "$(id -u)" != 0 ]; then
    have sudo || fail "Install these first, as an admin:$need"
    root="sudo"
  fi
  say "Installing$need"
  if have apt-get; then add="$root apt-get update -qq && $root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ca-certificates $need"
  elif have dnf; then add="$root dnf install -y -q $need"
  elif have yum; then add="$root yum install -y -q $need"
  elif have apk; then add="$root apk add -q ca-certificates $need"
  elif have pacman; then add="$root pacman -Sy --noconfirm --needed $need"
  elif have zypper; then add="$root zypper -nq install $need"
  else fail "Install these first:$need"; fi
  # sudo asks for a password on the terminal itself, so what's kept quiet here is only the packages' own chatter.
  said=$(sh -c "$add" </dev/null 2>&1) || fail "Couldn't install$need: $said"
}

main() {
  case "$VERSION" in @*) fail "This is the installer's source. Use the one from a release, or run scripts/build.sh." ;; esac
  update=""
  if [ "${1:-}" = --update ]; then update=1; shift; fi
  [ -n "${HOME:-}" ] || fail "HOME isn't set"
  have curl || have wget || have apt-get || have dnf || have apk || fail "It needs curl or wget."

  target=$(platform)
  packages

  home="$HOME/.agent-harness"
  mkdir -p "$home/bin"
  chmod 700 "$home"
  tmp=$(mktemp -d "$home/install.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' INT TERM HUP

  if [ "$("$home/bin/bun" --version 2>/dev/null || true)" != "$BUN_VERSION" ]; then
    say "Downloading Bun $BUN_VERSION, which it runs on"
    fetch "${REMOTE_HARNESS_NPM:-https://registry.npmjs.org}/@oven/bun-$target/-/bun-$target-$BUN_VERSION.tgz" "$tmp/bun.tgz"
    [ "$(sha256 "$tmp/bun.tgz")" = "$(bun_sha256 "$target")" ] || fail "Bun's download doesn't match its checksum; nothing was installed."
    tar -xzf "$tmp/bun.tgz" -C "$tmp" package/bin/bun
    chmod 755 "$tmp/package/bin/bun"
    "$tmp/package/bin/bun" --version >/dev/null 2>&1 || fail "Bun doesn't run here ($target)."
    mv "$tmp/package/bin/bun" "$home/bin/bun"
  fi

  say "Downloading remote-harness $VERSION"
  fetch "$URL/remote-harness.js" "$tmp/program.js"
  [ "$(sha256 "$tmp/program.js")" = "$PROGRAM_SHA256" ] || fail "The download doesn't match its checksum; nothing was changed."
  mv "$tmp/program.js" "$home/bin/harness-worker.js"

  if [ "$(id -u)" = 0 ] && [ -d /usr/local/bin ]; then dir=/usr/local/bin; else dir="$HOME/.local/bin"; fi
  mkdir -p "$dir"
  cat > "$tmp/command" <<EOF
#!/bin/sh
# Made by remote-harness's installer.
H="\$HOME/.agent-harness/bin"
[ -x "\$H/bun" ] || { echo "remote-harness isn't installed for \$(id -un)" >&2; exit 1; }
export REMOTE_HARNESS_COMMAND="$dir/remote-harness" PATH="\$HOME/.local/bin:\$H:\$PATH"
exec "\$H/bun" "\$H/harness-worker.js" "\$@"
EOF
  chmod 755 "$tmp/command"
  mv "$tmp/command" "$dir/remote-harness"
  command="$dir/remote-harness"

  if [ -n "$update" ]; then
    "$command" service restart
    "$command" service ensure
    say "Updated to $VERSION"
    return 0
  fi

  say ""
  export REMOTE_HARNESS_INSTALLING=1
  # This script may be coming through a pipe: the questions need the terminal itself.
  status=0
  if (: </dev/tty) 2>/dev/null && [ -t 1 ]; then "$command" setup "$@" </dev/tty || status=$?
  else "$command" setup --yes "$@" </dev/null || status=$?; fi

  case ":$PATH:" in
    *":$dir:"*) ;;
    *) say ""; say "This terminal doesn't know the remote-harness command yet. Open a new one, or run: export PATH=\"$dir:\$PATH\"" ;;
  esac
  [ "$status" = 0 ] || { say "Setup didn't finish. Run \`remote-harness setup\` to carry on from where it stopped."; return "$status"; }
}

main "$@"
