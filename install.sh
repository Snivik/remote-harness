#!/bin/sh
# Installs remote-harness on this machine and walks you through setting it up:
#
#   curl -fsSL https://github.com/Snivik/remote-harness/releases/latest/download/install.sh | sh
#
# Or on another machine, from this one, given its SSH address:
#
#   curl -fsSL https://github.com/Snivik/remote-harness/releases/latest/download/install.sh | sh -s -- root@my-vps
#
# It puts everything in ~/.agent-harness, plus one command, `remote-harness`. With nobody at the terminal, or to skip
# the questions, give the answers: … | sh -s -- [root@my-vps] --yes --public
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

# Runs a command that may ask things. This script may be coming through a pipe, so the command gets the terminal the
# output goes to as its input: not /dev/tty, which on a Mac ssh hears nothing from over a shared connection.
asking() {
  if [ ! -t 1 ]; then "$@" </dev/null; elif [ -t 0 ]; then "$@"; else "$@" <&1; fi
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

# What an installer elsewhere has to bring: which Bun, and whether it's missing here.
needs() {
  echo "$(platform) $([ "$("$HOME/.agent-harness/bin/bun" --version 2>/dev/null || true)" = "$BUN_VERSION" ] || echo bun)"
}

bun_url() { echo "${REMOTE_HARNESS_NPM:-https://registry.npmjs.org}/@oven/bun-$1/-/bun-$1-$BUN_VERSION.tgz"; }

check() { # check FILE SHA256 NAME
  [ "$(sha256 "$1")" = "$2" ] || fail "$3 doesn't match its checksum; nothing was changed."
}

# ---- Installing on another machine: everything is downloaded here, copied there with scp, and run there with ssh.

quote() { printf "'"; printf %s "$1" | sed "s/'/'\\\\''/g"; printf "'"; }

remote() { ssh $connection -- "$address" "$@" </dev/null; }

copy() { # copy FILE… (to the folder there)
  case "$address" in
    *@*:*) scp $connection -- "$@" "${address%%@*}@[${address#*@}]:$folder/" ;;
    *:*) scp $connection -- "$@" "[$address]:$folder/" ;;
    *) scp $connection -- "$@" "$address:$folder/" ;;
  esac </dev/null || fail "Couldn't copy the files to $address."
}

leave() {
  if [ -S "$here/ssh" ]; then
    [ -z "$folder" ] || remote rm -rf "$folder" 2>/dev/null || true
    ssh $connection -O exit -- "$address" 2>/dev/null || true
  fi
  rm -rf "$here"
}

there() { # there ADDRESS [OPTION…]
  address=$1; shift
  have ssh && have scp || fail "It needs ssh and scp to install on another machine."
  have curl || have wget || fail "It needs curl or wget."
  port=""
  case "$address" in
    *:*:*) ;; # an IPv6 address
    *:*) port=${address##*:}; address=${address%:*} ;;
  esac
  # In /tmp, as the path of a connection's socket has to be short.
  here=$(mktemp -d /tmp/remote-harness.XXXXXX); folder=""
  # One connection for all of it, so a password is asked for once.
  connection="-o ControlMaster=auto -o ControlPath=$here/ssh -o ControlPersist=60 -o ConnectTimeout=20 -o ServerAliveInterval=15${port:+ -o Port=$port}"
  trap leave EXIT
  trap 'exit 1' INT TERM HUP

  say "Connecting to $address"
  # The last line, in case the login there says hello first.
  folder=$(remote mktemp -d /tmp/remote-harness.XXXXXX | tail -n 1)
  case "$folder" in /tmp/remote-harness.*) ;; *) folder=""; fail "Couldn't get into $address with ssh." ;; esac

  fetch "$URL/install.sh" "$here/install.sh"
  copy "$here/install.sh" >/dev/null
  what=$(remote sh "$folder/install.sh" --needs | tail -n 1)
  target=${what%% *}
  [ -n "$target" ] && [ -n "$(bun_sha256 "$target")" ] || fail "Nothing was installed on $address."
  say "Downloading remote-harness $VERSION for $target"
  fetch "$URL/remote-harness.js" "$here/remote-harness.js"
  check "$here/remote-harness.js" "$PROGRAM_SHA256" "The download"
  case "$what" in
    *" bun")
      fetch "$(bun_url "$target")" "$here/bun.tgz"
      check "$here/bun.tgz" "$(bun_sha256 "$target")" "Bun's download"
      copy "$here/bun.tgz" ;;
  esac
  copy "$here/remote-harness.js"

  say "Installing on $address"
  run="sh $folder/install.sh --from $folder"
  for option; do run="$run $(quote "$option")"; done
  status=0
  # The questions need a terminal there too.
  if [ -t 1 ]; then
    asking ssh -t -o LogLevel=ERROR $connection -- "$address" "$run" || status=$?
    say ""
    say "That was on $address. Commands for it run there: ssh ${port:+-p $port }$address"
  else remote "$run" || status=$?; fi
  return "$status"
}

# ---- Installing on this machine.

get() { # get NAME URL FILE: from what was brought along, or else from the internet
  if [ -n "$brought" ]; then cp "$brought/$1" "$3"; else say "Downloading $4"; fetch "$2" "$3"; fi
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
  [ -n "${HOME:-}" ] || fail "HOME isn't set"
  brought=""
  case "${1:-}" in
    --needs) needs; return ;;
    --from) brought=$2; shift 2 ;;
    "" | -*) ;;
    *) there "$@"; return ;;
  esac
  update=""
  if [ "${1:-}" = --update ]; then update=1; shift; fi
  have curl || have wget || have apt-get || have dnf || have apk || fail "It needs curl or wget."

  target=$(platform)
  packages

  home="$HOME/.agent-harness"
  mkdir -p "$home/bin"
  chmod 700 "$home"
  tmp=$(mktemp -d "$home/install.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 1' INT TERM HUP

  bun="$home/bin/bun"
  if [ "$("$bun" --version 2>/dev/null || true)" != "$BUN_VERSION" ]; then
    get bun.tgz "$(bun_url "$target")" "$tmp/bun.tgz" "Bun $BUN_VERSION, which it runs on"
    check "$tmp/bun.tgz" "$(bun_sha256 "$target")" "Bun's download"
    tar -xzf "$tmp/bun.tgz" -C "$tmp" package/bin/bun
    bun="$tmp/package/bin/bun"
    chmod 755 "$bun"
    "$bun" --version >/dev/null 2>&1 || fail "Bun doesn't run here ($target)."
  fi

  get remote-harness.js "$URL/remote-harness.js" "$tmp/program.js" "remote-harness $VERSION"
  check "$tmp/program.js" "$PROGRAM_SHA256" "The download"

  if [ -z "$update" ]; then
    next=0
    asking "$bun" "$tmp/program.js" arrive "$@" || next=$?
    case "$next" in
      0) ;;
      10) update=1 ;;
      11) return 0 ;;
      *) return "$next" ;;
    esac
  fi
  [ "$bun" = "$home/bin/bun" ] || mv "$bun" "$home/bin/bun"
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
  [ -t 1 ] || set -- --yes "$@"
  status=0
  asking "$command" setup "$@" || status=$?

  case ":$PATH:" in
    *":$dir:"*) ;;
    *) say ""; say "This terminal doesn't know the remote-harness command yet. Open a new one, or run: export PATH=\"$dir:\$PATH\"" ;;
  esac
  [ "$status" = 0 ] || { say "Setup didn't finish. Run \`remote-harness setup\` to carry on from where it stopped."; return "$status"; }
}

main "$@"
