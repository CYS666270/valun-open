#!/bin/bash
# Release build of the Valun tracker (basis_server) and valun_signer, run as root inside the pinned Ubuntu 24.04
# container that basis/reproduce-v441.sh starts. It replays the offline build of tracker v4.4.1 made in WSL
# valun-ic1 on 2026-11-15 (pinned in valun-open server/lib/pilot/pins.mjs, sha256 d24e9a45...):
#
#   ROOT=/home/valun/basis-transfer-20261108T012005Z; cd $ROOT/v441
#   PATH=/opt/valun-ic1/rust-1.98.1/bin:/usr/bin:/bin CARGO_HOME=$ROOT/cargo-home CARGO_TARGET_DIR=$ROOT/target-v441
#   BASIS_GIT_COMMIT=<commit> cargo build --release --offline -p basis_server
#   BASIS_GIT_COMMIT=<commit> cargo build --release --offline -p basis_core --example valun_signer
#
# The binaries embed $ROOT/cargo-home/... and $ROOT/sigma-rust/... (panic locations of the crates.io and sigma-rust
# code), so those two paths must be exactly these; the worktree path ($ROOT/v441) and the target folder do not appear.
# The C code in aws-lc-sys, ring and secp256k1-sys is compiled by the system gcc, and its version string lands in the
# binary's .comment section, so gcc, libc6-dev, linux-libc-dev and binutils come from the Ubuntu archive snapshot whose
# indexes are byte-identical to the ones valun-ic1 installed them from (checked below).
#
# The workflow mounts: $ROOT (v441 = tag v4.4.1 + the local Cargo edit + the signer example; sigma-rust = sigma-rust
# 8120eddd without .git; an empty cargo-home), /dl (the Rust 1.98.1 tarballs, sha256 already checked), /out, and
# /etc/host-ca.crt (the runner's CA bundle, used only for apt's https until ca-certificates is installed).
# Environment: ARCH (amd64 or arm64), RUST_HOST (the Rust host triple), TRACKER_COMMIT, BUILD_IMAGE (for the record).
set -euo pipefail

ARCH=${ARCH:?amd64 or arm64}
RUST_HOST=${RUST_HOST:?Rust host triple}
TRACKER_COMMIT=${TRACKER_COMMIT:?tracker commit}
BUILD_IMAGE=${BUILD_IMAGE:-unknown}
# RUN_TESTS=1: also run the tracker's own tests, after the binaries are written and hashed (the end of this script).
RUN_TESTS=${RUN_TESTS:-0}
# Keep them as shell variables only: cargo, rustc and the build scripts see no environment valun-ic1 did not have.
export -n ARCH RUST_HOST TRACKER_COMMIT BUILD_IMAGE RUN_TESTS
ROOT=/home/valun/basis-transfer-20261108T012005Z
RUST_PREFIX=/opt/valun-ic1/rust-1.98.1
SNAPSHOT=20261029T150000Z
OUT=/out
INFO=$OUT/BUILD-INFO.txt

# The four release files valun-ic1's apt used for its 2026-10-29 install of gcc and libc6-dev
# (/var/lib/apt/lists/*_InRelease there); the snapshot serves byte-identical copies at $SNAPSHOT.
declare -A INRELEASE_SHA256=(
  [noble]=cdb2f31d809f589719a53c6ad15f255b27569c4059542ada282aaa21b8e164b0
  [noble-updates]=1af76bea40c6b8ddbc51a51046c5a3e7912c9611536e97afc673a4b1c39d1886
  [noble-security]=38f7d01ad74eaeefd526677cdfaee36a81a2370dfa9a7936ab0f8fe5accc34a4
  [noble-backports]=b6a0b10bb67d8da7ecb72a3f62dda5f408091d5a1abe8cbda2380f4af6b705cd
)

# The build toolchain at the versions valun-ic1 has (dpkg-query there on 2026-11-17; installed 2026-10-29 with
# apt-get install --no-install-recommends gcc libc6-dev git ca-certificates curl xz-utils). arm64 has the same source
# versions; only the arch-qualified compiler and binutils package names differ.
PKGS=(
  gcc=4:13.2.0-7ubuntu1 cpp=4:13.2.0-7ubuntu1
  gcc-13=13.3.0-6ubuntu2~24.04.1 gcc-13-base=13.3.0-6ubuntu2~24.04.1 cpp-13=13.3.0-6ubuntu2~24.04.1
  libgcc-13-dev=13.3.0-6ubuntu2~24.04.1
  libc6=2.39-0ubuntu8.9 libc-bin=2.39-0ubuntu8.9 libc6-dev=2.39-0ubuntu8.9 libc-dev-bin=2.39-0ubuntu8.9
  linux-libc-dev=6.8.0-147.147 libcrypt-dev=1:4.4.36-4build1 rpcsvc-proto=1.4.2-0ubuntu7
  binutils=2.42-4ubuntu2.10 binutils-common=2.42-4ubuntu2.10 libbinutils=2.42-4ubuntu2.10
  libctf0=2.42-4ubuntu2.10 libctf-nobfd0=2.42-4ubuntu2.10 libsframe1=2.42-4ubuntu2.10 libgprofng0=2.42-4ubuntu2.10
  gcc-14-base=14.2.0-4ubuntu2~24.04.1 libgcc-s1=14.2.0-4ubuntu2~24.04.1 libstdc++6=14.2.0-4ubuntu2~24.04.1
  libasan8=14.2.0-4ubuntu2~24.04.1 libatomic1=14.2.0-4ubuntu2~24.04.1 libgomp1=14.2.0-4ubuntu2~24.04.1
  libhwasan0=14.2.0-4ubuntu2~24.04.1 libitm1=14.2.0-4ubuntu2~24.04.1 liblsan0=14.2.0-4ubuntu2~24.04.1
  libtsan2=14.2.0-4ubuntu2~24.04.1 libubsan1=14.2.0-4ubuntu2~24.04.1 libcc1-0=14.2.0-4ubuntu2~24.04.1
  libisl23=0.26-3build1.1 libmpc3=1.3.1-1build1.1 libmpfr6=4.2.1-1build1.1 libgmp10=2:6.3.0+dfsg-2ubuntu6.1
  ca-certificates=20260816ubuntu0.24.04.1
  xz-utils=5.6.1+really5.4.5-1ubuntu0.4 liblzma5=5.6.1+really5.4.5-1ubuntu0.4
)
case "$ARCH" in
  amd64)
    [ "$RUST_HOST" = x86_64-unknown-linux-gnu ] || { echo "ARCH amd64 needs RUST_HOST x86_64-unknown-linux-gnu"; exit 2; }
    PKGS+=(
      gcc-13-x86-64-linux-gnu=13.3.0-6ubuntu2~24.04.1 cpp-13-x86-64-linux-gnu=13.3.0-6ubuntu2~24.04.1
      gcc-x86-64-linux-gnu=4:13.2.0-7ubuntu1 cpp-x86-64-linux-gnu=4:13.2.0-7ubuntu1
      binutils-x86-64-linux-gnu=2.42-4ubuntu2.10 libquadmath0=14.2.0-4ubuntu2~24.04.1
    ) ;;
  arm64)
    [ "$RUST_HOST" = aarch64-unknown-linux-gnu ] || { echo "ARCH arm64 needs RUST_HOST aarch64-unknown-linux-gnu"; exit 2; }
    PKGS+=(
      gcc-13-aarch64-linux-gnu=13.3.0-6ubuntu2~24.04.1 cpp-13-aarch64-linux-gnu=13.3.0-6ubuntu2~24.04.1
      gcc-aarch64-linux-gnu=4:13.2.0-7ubuntu1 cpp-aarch64-linux-gnu=4:13.2.0-7ubuntu1
      binutils-aarch64-linux-gnu=2.42-4ubuntu2.10
    ) ;;
  *) echo "ARCH must be amd64 or arm64, not $ARCH"; exit 2 ;;
esac
[ "$(dpkg --print-architecture)" = "$ARCH" ] || { echo "container is $(dpkg --print-architecture), not $ARCH"; exit 2; }

section() { echo; echo "===== $*"; }

section "apt: Ubuntu archive snapshot $SNAPSHOT"
rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*
cat > /etc/apt/sources.list.d/ubuntu.sources <<EOF
Types: deb
URIs: https://snapshot.ubuntu.com/ubuntu/$SNAPSHOT
Suites: noble noble-updates noble-backports noble-security
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
APT_OPTS=(-o Acquire::https::CAInfo=/etc/host-ca.crt -o Acquire::Retries=5)
apt-get "${APT_OPTS[@]}" update
for suite in "${!INRELEASE_SHA256[@]}"; do
  f=/var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_${SNAPSHOT}_dists_${suite}_InRelease
  [ -f "$f" ] || { echo "no $f"; ls /var/lib/apt/lists; exit 1; }
  got=$(sha256sum "$f" | cut -c1-64)
  if [ "$got" != "${INRELEASE_SHA256[$suite]}" ]; then
    echo "$suite InRelease is $got, not ${INRELEASE_SHA256[$suite]} (the index valun-ic1 installed from)"; exit 1
  fi
  echo "$suite InRelease sha256 $got = valun-ic1's"
done

section "apt: install the pinned toolchain"
DEBIAN_FRONTEND=noninteractive apt-get "${APT_OPTS[@]}" install -y --no-install-recommends --allow-downgrades "${PKGS[@]}"
for p in "${PKGS[@]}"; do
  name=${p%%=*}; want=${p#*=}
  got=$(dpkg-query -W -f='${Version}' "$name")
  [ "$got" = "$want" ] || { echo "package $name is $got, not $want"; exit 1; }
done
echo "all ${#PKGS[@]} pinned packages are at their pinned versions"
cc --version | sed -n 1p

section "Rust 1.98.1 ($RUST_HOST) from the official tarballs into $RUST_PREFIX"
mkdir -p /tmp/rust-dl
for c in rustc cargo rust-std; do
  tar -xJf "/dl/$c-1.98.1-$RUST_HOST.tar.xz" -C /tmp/rust-dl
  sh "/tmp/rust-dl/$c-1.98.1-$RUST_HOST/install.sh" --prefix="$RUST_PREFIX" --disable-ldconfig > /dev/null
done
rm -rf /tmp/rust-dl
export PATH=$RUST_PREFIX/bin:/usr/bin:/bin
[ "$(rustc -V)" = "rustc 1.98.1 (48a229cea 2026-09-01)" ] || { echo "unexpected $(rustc -V)"; exit 1; }
[ "$(cargo -V)" = "cargo 1.98.1 (797e8a9bc 2026-08-05)" ] || { echo "unexpected $(cargo -V)"; exit 1; }
rustc -vV
cat "$RUST_PREFIX/lib/rustlib/components"

section "inputs"
cd "$ROOT/v441"
export CARGO_HOME=$ROOT/cargo-home CARGO_TARGET_DIR=$ROOT/target-v441
export BASIS_GIT_COMMIT=$TRACKER_COMMIT
env | grep -E '^(PATH|HOME|CARGO|RUST|CC|CFLAGS|CXX|AR|LD|BASIS)' | sort
echo "Cargo.toml sha256 $(sha256sum Cargo.toml | cut -c1-64); Cargo.lock sha256 $(sha256sum Cargo.lock | cut -c1-64); valun_signer.rs sha256 $(sha256sum crates/basis_core/examples/valun_signer.rs | cut -c1-64)"
echo "nproc $(nproc); kernel $(uname -srm)"

section "cargo fetch --locked (online; the build below is offline)"
cargo fetch --locked

section "cargo build --release --offline -p basis_server"
cargo build --release --offline -p basis_server
section "cargo build --release --offline -p basis_core --example valun_signer"
cargo build --release --offline -p basis_core --example valun_signer

section "results"
R=$CARGO_TARGET_DIR/release
install -m 0755 "$R/basis_server" "$OUT/basis_server"
install -m 0755 "$R/examples/valun_signer" "$OUT/valun_signer"
(cd "$OUT" && sha256sum basis_server valun_signer > SHA256SUMS && cat SHA256SUMS)
{
  echo "Valun tracker build, linux/$ARCH"
  echo "tracker commit $TRACKER_COMMIT (BASIS_GIT_COMMIT); build image $BUILD_IMAGE; apt snapshot $SNAPSHOT"
  echo "Cargo.toml $(sha256sum Cargo.toml | cut -c1-64)  Cargo.lock $(sha256sum Cargo.lock | cut -c1-64)  valun_signer.rs $(sha256sum crates/basis_core/examples/valun_signer.rs | cut -c1-64)"
  echo
  cat "$OUT/SHA256SUMS"
  echo
  for b in basis_server valun_signer; do
    f=$OUT/$b
    echo "== $b: $(stat -c %s "$f") bytes"
    readelf -p .comment "$f" | sed -n 's/^ *\[ *[0-9a-f]*\] *//p'
    readelf -d "$f" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/NEEDED \1/p'
    echo "newest glibc symbol version needed: $(objdump -T "$f" | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -1)"
    echo "embedded paths: $ROOT/cargo-home/ $(grep -a -c "$ROOT/cargo-home/" "$f" || true), $ROOT/sigma-rust/ $(grep -a -c "$ROOT/sigma-rust/" "$f" || true), $ROOT/v441 $(grep -a -c "$ROOT/v441" "$f" || true) (must be 0)"
  done
  echo "commit string in basis_server: $(grep -a -c "$TRACKER_COMMIT" "$OUT/basis_server" || true) match(es) (must be 1)"
  echo
  echo "== rustc -vV"; rustc -vV
  echo "== cargo -V"; cargo -V
  echo "== apt InRelease sha256"
  for suite in noble noble-updates noble-security noble-backports; do echo "$suite ${INRELEASE_SHA256[$suite]}"; done
  echo "== dpkg-query (every installed package)"
  dpkg-query -W -f='${Package}=${Version} ${Architecture}\n'
} > "$INFO"
sed -n '1,/^== rustc -vV/p' "$INFO"
[ "$(grep -a -c "$ROOT/v441" "$OUT/basis_server" || true)" = 0 ] || { echo "the worktree path leaked into basis_server"; exit 1; }
[ "$(grep -a -c "$TRACKER_COMMIT" "$OUT/basis_server" || true)" = 1 ] || { echo "BASIS_GIT_COMMIT is not embedded once"; exit 1; }
chmod 0644 "$OUT/SHA256SUMS" "$INFO"

# The tracker's own tests on this arch (RUN_TESTS=1, the workflow's run_tests input), after the binaries above are
# written and hashed, so the tests cannot change them. Release profile, so most of the build is reused; offline, from
# the fetch above. A failure fails the job before the workflow uploads the binaries.
if [ "$RUN_TESTS" = 1 ]; then
  section "cargo test --release --offline -p basis_core -p basis_offchain -p basis_store -p basis_server (linux/$ARCH)"
  cargo test --release --offline -p basis_core -p basis_offchain -p basis_store -p basis_server 2>&1 | tee "$OUT/TESTS.txt"
  grep -E '^test result:' "$OUT/TESTS.txt" | awk '{p += $4; f += $6; i += $8} END {printf "tracker tests on this arch: %d passed, %d failed, %d ignored\n", p, f, i}' | tee -a "$OUT/TESTS.txt"
  chmod 0644 "$OUT/TESTS.txt"
fi
