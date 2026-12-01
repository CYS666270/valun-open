#!/usr/bin/env bash
# Reproduce the pinned tracker v4.4.1 binaries byte-for-byte from https://github.com/fitzss/basis-tracker (tag v4.4.1,
# commit 7c3c0db093f9292cc887e27860075599e8706a8e) on a Linux amd64 or arm64 host with Docker, curl, git and sha256sum.
#
# Usage:
#   bash basis/reproduce-v441.sh [OUT_DIR]
#   RUN_TESTS=1 bash basis/reproduce-v441.sh [OUT_DIR]
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
OUT_DIR=${1:-"$(pwd)/out-v441"}
mkdir -p "$OUT_DIR"
OUT_DIR=$(cd "$OUT_DIR" && pwd)

TRACKER_REPO=${TRACKER_REPO:-https://github.com/fitzss/basis-tracker.git}
TRACKER_TAG=v4.4.1
TRACKER_COMMIT=7c3c0db093f9292cc887e27860075599e8706a8e
SIGMA_RUST_REV=8120eddd0d066c8e566e9c30507a359edad62200
SIGMA_RUST_MANIFEST_SHA256=583cbe99ad3bfe7635588746b3a7bba14444a378fb8b71caf62c3bf1d3d7b22a
CARGO_TOML_SHA256=ef4a554ffca1cba050147e8a6c5065cd2f4dcadfbc71b17b2526588a56932102
CARGO_LOCK_SHA256=587b551517b3e169bcf8797956a6c8dbb9f0ec0d95f2290e641921d2a6d8354d
VALUN_SIGNER_RS_SHA256=f164d78e9a3556ef94cb4dc89f2a6ca6526cf603e25d8dfc07bfd550059c7d00
BUILD_IMAGE=ubuntu@sha256:fe81560990fae86dc4743202b2cb4d3df98d0bcf949173cecef15ce1127ef852
RUST_DIST=https://static.rust-lang.org/dist/2026-09-03
RUN_TESTS=${RUN_TESTS:-0}

case "$(uname -m)" in
  x86_64|amd64)
    ARCH=amd64
    RUST_HOST=x86_64-unknown-linux-gnu
    RUSTC_SHA256=e974f036b28565f37c0f3bd92ddefa809bee16c04f9dcf07b9ed96e05aaaf7c4
    CARGO_SHA256=ea1de9f9e23107d97ee2b41a72c552f34064a593da503789218387aee59f3ba4
    RUST_STD_SHA256=fa3ff450172a16c026944030230c5069947af93c728d9179971d44e5e0cfb561
    PIN_BASIS_SERVER=d24e9a450030c918b1a553a2c3821bbbea1b4243a83c00f832b26150d9050a87
    PIN_VALUN_SIGNER=a2b870bdc8c4a96281bad74007659d57831fd8a59a2e2a28afb456753e4aed72
    ;;
  aarch64|arm64)
    ARCH=arm64
    RUST_HOST=aarch64-unknown-linux-gnu
    RUSTC_SHA256=89fb83041993b48816514815606f53a5264729b8b449671a6b291e6f0ae74f40
    CARGO_SHA256=c09425a7f300af148c0bdfded0e7d5f1fe7c075b2b9674e8935afa769297b2f6
    RUST_STD_SHA256=9bf796a6ec5b004813ebd0b650775a7c6a4f3aae97ad362ae294798dca4f3b23
    PIN_BASIS_SERVER=e02071fee6608995e5fc250aeccc4bcb658708f27e0d852e5e154b3882cd5aed
    PIN_VALUN_SIGNER=d76caed95461b5b920454784d49147be7e183072bf53b3116a9f0cc9bd025810
    ;;
  *)
    echo "Unsupported host architecture: $(uname -m) (expected x86_64 or aarch64)" >&2
    exit 2
    ;;
esac

CA_BUNDLE=${CA_BUNDLE:-/etc/ssl/certs/ca-certificates.crt}
if [ ! -f "$CA_BUNDLE" ] && [ -f /etc/pki/tls/certs/ca-bundle.crt ]; then
  CA_BUNDLE=/etc/pki/tls/certs/ca-bundle.crt
fi
[ -f "$CA_BUNDLE" ] || { echo "CA bundle not found at $CA_BUNDLE (set CA_BUNDLE=/path/to/certs.pem)" >&2; exit 2; }

WORK=$(mktemp -d "${TMPDIR:-/tmp}/valun-v441-repro.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/root/cargo-home" "$WORK/root/target-v441" "$WORK/dl"

echo "==> Cloning $TRACKER_REPO at tag $TRACKER_TAG ($TRACKER_COMMIT)"
git clone --quiet --branch "$TRACKER_TAG" --depth 1 "$TRACKER_REPO" "$WORK/root/v441"
test "$(git -C "$WORK/root/v441" rev-parse HEAD)" = "$TRACKER_COMMIT"

(
  cd "$WORK/root/v441"
  git apply "$HERE/local-cargo-edit-v441.patch"
  mkdir -p crates/basis_core/examples
  install -m 0644 "$HERE/valun_signer.rs" crates/basis_core/examples/valun_signer.rs
  sha256sum -c <<EOF
$CARGO_TOML_SHA256  Cargo.toml
$CARGO_LOCK_SHA256  Cargo.lock
$VALUN_SIGNER_RS_SHA256  crates/basis_core/examples/valun_signer.rs
EOF
)

echo "==> Fetching sigma-rust at $SIGMA_RUST_REV"
mkdir -p "$WORK/root/sigma-rust"
(
  cd "$WORK/root/sigma-rust"
  git init -q
  git fetch -q --depth 1 https://github.com/ergoplatform/sigma-rust "$SIGMA_RUST_REV"
  git -c advice.detachedHead=false checkout -q FETCH_HEAD
  test "$(git rev-parse HEAD)" = "$SIGMA_RUST_REV"
  rm -rf .git
  got=$(find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -c1-64)
  test "$got" = "$SIGMA_RUST_MANIFEST_SHA256"
)

echo "==> Downloading Rust 1.98.1 ($RUST_HOST)"
(
  cd "$WORK/dl"
  for c in rustc cargo rust-std; do
    curl -sSfL --retry 5 -o "$c-1.98.1-$RUST_HOST.tar.xz" "$RUST_DIST/$c-1.98.1-$RUST_HOST.tar.xz"
  done
  sha256sum -c <<EOF
$RUSTC_SHA256  rustc-1.98.1-$RUST_HOST.tar.xz
$CARGO_SHA256  cargo-1.98.1-$RUST_HOST.tar.xz
$RUST_STD_SHA256  rust-std-1.98.1-$RUST_HOST.tar.xz
EOF
)

echo "==> Building inside pinned Ubuntu 24.04 container ($BUILD_IMAGE)"
docker pull -q "$BUILD_IMAGE"
docker run --rm \
  -v "$WORK/root:/home/valun/basis-transfer-20261108T012005Z" \
  -v "$HERE:/recipe:ro" \
  -v "$WORK/dl:/dl:ro" \
  -v "$OUT_DIR:/out" \
  -v "$CA_BUNDLE:/etc/host-ca.crt:ro" \
  -e ARCH="$ARCH" \
  -e RUST_HOST="$RUST_HOST" \
  -e TRACKER_COMMIT="$TRACKER_COMMIT" \
  -e BUILD_IMAGE="$BUILD_IMAGE" \
  -e RUN_TESTS="$RUN_TESTS" \
  "$BUILD_IMAGE" bash /recipe/reproduce-v441-container.sh

echo "==> Verifying against lib/pilot/pins.mjs ($ARCH)"
(
  cd "$OUT_DIR"
  sha256sum -c <<EOF
$PIN_BASIS_SERVER  basis_server
$PIN_VALUN_SIGNER  valun_signer
EOF
)
echo "VERIFIED: reproduced pinned tracker v4.4.1 ($ARCH) byte-for-byte in $OUT_DIR"
