#!/usr/bin/env bash
# vendor-difftastic-archives-v1.sh: rebuild cli/tools/archives/difftastic-<platform>.tar.gz from the upstream
# difftastic release (#7352).
#
# Why: upstream 0.70.0 and later link jemalloc 5.3.1, whose aarch64 Linux build accepts pages up to 64K, so the
# arm64 difft runs on a Raspberry Pi 5's 16K pages; 0.64.0, vendored before, aborted there and failed the build's
# tool-extraction selftest.
#
# Upstream publishes no checksum file. Each pin below is the `digest` GitHub's release API lists for the asset:
#   gh api repos/Wilfred/difftastic/releases/tags/<VER> --jq '.assets[] | [.name, .digest]'
# Every download is checked against its pin before it is unpacked. Only the `difft` binary (`difft.exe` on Windows)
# is kept, unchanged and never stripped (the macOS code signature sits inside the Mach-O), as the archive's single
# root member, mode 0755. The tar is deterministic (GNU format, sorted, owner 0, a fixed mtime, gzip -n), so a rerun
# reproduces the bytes pinned in ARCHIVE_SHA256 (scripts/generate-sbom-v1.ts). The pins reproduce only with GNU tar
# and GNU gzip (not pigz or busybox).
#
# On a version bump: update VER and the five pins from the API call above, run this, then update ARCHIVE_SHA256,
# the difftastic entry's version in scripts/generate-sbom-v1.ts and the difftastic rows of
# cli/src/runtime/vendoredArchives.test.ts, and run `bun run gen:sbom`. Then re-run the 16K-page proof on a
# Raspberry Pi 5 (issue #7352's V7), because no CI job runs the arm64 Linux difft: the release cross-builds it with
# the build's selftest skipped.
#
# The two Linux rows also print the highest glibc version the binary names and stop above today's floor
# (GLIBC_2.18 arm64, GLIBC_2.34 x64), so a bump cannot raise the hosts' library requirement unseen.
#
# Exit: 0 = all five archives written · 1 = a download, digest, glibc or packaging step failed.
set -euo pipefail
echo "vendor-difftastic-archives v1"

VER=0.72.0
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
OUT="$ROOT/cli/tools/archives"
BASE="https://github.com/Wilfred/difftastic/releases/download/$VER"

# <our platform dir> <upstream asset> <upstream sha256> <glibc floor, or - when not Linux>
ASSETS=(
    "arm64-darwin difft-$VER-aarch64-apple-darwin.tar.gz 959ce3e4b661663a6bb0b79de5e03051897e521e99c1b85f3c810b54f025ec93 -"
    "arm64-linux difft-$VER-aarch64-unknown-linux-gnu.tar.gz 0993a82a6708a24adc6c6b8de366924728ed08f537a5b488940082c8edc79353 18"
    "x64-darwin difft-$VER-x86_64-apple-darwin.tar.gz 31472d5cc1d40444beb697b58e6cf83febb3c7741df4007c3039952ffc1c36c6 -"
    "x64-linux difft-$VER-x86_64-unknown-linux-gnu.tar.gz 33ea1f003081e9f2422299a434e6040c89085bd9f102b08f3fe30393720d5d4a 34"
    "x64-win32 difft-$VER-x86_64-pc-windows-msvc.zip 7b6295a9a433ba79978b02ad4b4b27f955423b8eb379927409b9ff4e5156379e -"
)

# Each unpacked binary is about 90 MB, so the work folder lives under /var/tmp, not a small /tmp.
WORK=$(mktemp -d /var/tmp/vendor-difft.XXXXXX)
trap 'rm -rf "$WORK"' EXIT

fail() { echo "vendor-difftastic-archives: $*" >&2; exit 1; }

for row in "${ASSETS[@]}"; do
    read -r platform asset want floor <<<"$row"
    dir="$WORK/$platform"
    mkdir -p "$dir/dl" "$dir/x" "$dir/pkg"
    curl -fsSL -o "$dir/dl/$asset" "$BASE/$asset" || fail "download failed: $BASE/$asset"
    got=$(sha256sum "$dir/dl/$asset" | cut -d' ' -f1)
    [ "$got" = "$want" ] || fail "digest mismatch for $asset: $got != $want"
    case "$asset" in
        *.zip)
            if command -v unzip >/dev/null; then
                unzip -q "$dir/dl/$asset" -d "$dir/x"
            else
                python3 -I -m zipfile -e "$dir/dl/$asset" "$dir/x"
            fi
            ;;
        *) tar -xzf "$dir/dl/$asset" -C "$dir/x" ;;
    esac
    bin=difft
    [ "$platform" = x64-win32 ] && bin=difft.exe
    mapfile -t found < <(find "$dir/x" -type f -name "$bin")
    [ "${#found[@]}" -eq 1 ] || fail "$asset holds ${#found[@]} files named $bin, not exactly one"
    install -m 755 "${found[0]}" "$dir/pkg/$bin"
    if [ "$floor" != - ]; then
        top=$(strings -n 6 "$dir/pkg/$bin" | grep -oE '^GLIBC_2\.[0-9]+$' | sort -t. -k2,2n -u | tail -1 || true)
        [ -n "$top" ] || fail "$asset: no GLIBC_2.N version found in $bin"
        echo "$platform needs $top (floor GLIBC_2.$floor)"
        [ "${top#GLIBC_2.}" -le "$floor" ] || fail "$asset needs $top, above the floor GLIBC_2.$floor"
    fi
    # The member is the bare file name: one root member, no folder entry, no ./ prefix.
    tar --format=gnu --sort=name --owner=0 --group=0 --numeric-owner --mtime='2026-01-01 00:00:00Z' \
        -C "$dir/pkg" -cf - "$bin" | gzip -9n > "$dir/difftastic-$platform.tar.gz"
    mv -f "$dir/difftastic-$platform.tar.gz" "$OUT/difftastic-$platform.tar.gz"
    rm -rf "$dir"
    printf '%s %s %s bytes\n' "$(sha256sum "$OUT/difftastic-$platform.tar.gz" | cut -d' ' -f1)" \
        "difftastic-$platform.tar.gz" "$(wc -c < "$OUT/difftastic-$platform.tar.gz")"
done
