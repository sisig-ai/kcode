#!/bin/sh
# Generate AppIcon.icns with macOS tools only (python3 stdlib PNG writer,
# sips, iconutil). No extra dependencies, no copied artwork: a lime
# terminal-prompt chevron and underscore on a dark navy field, drawn
# from fixed geometry so the output is reproducible.
#
# Usage: scripts/make-app-icon.sh <output.icns>
set -eu

if [ "$#" -ne 1 ]; then
  echo "usage: scripts/make-app-icon.sh <output.icns>" >&2
  exit 2
fi
OUT=$1

for tool in python3 sips iconutil; do
  command -v "$tool" >/dev/null 2>&1 || { echo "make-app-icon: required tool not found: $tool" >&2; exit 1; }
done

TMPDIR_NORM=${TMPDIR:-/tmp}
case "$TMPDIR_NORM" in
  */) ;;
  *) TMPDIR_NORM="$TMPDIR_NORM/" ;;
esac
WORK=$(mktemp -d "${TMPDIR_NORM}kcode-gpui-icon.XXXXXX")
cleanup() {
  case "$WORK" in
    "${TMPDIR_NORM}"kcode-gpui-icon.*) rm -rf "$WORK" ;;
    *) echo "make-app-icon: refusing cleanup outside temp dir: $WORK" >&2 ;;
  esac
}
trap cleanup EXIT

MASTER="$WORK/master.png"
python3 - "$MASTER" <<'PY'
import struct
import sys
import zlib

size = 1024
path = sys.argv[1]

# Chevron ribbon: centerline A(280,288) -> B(720,512) -> C(280,736),
# uniform perpendicular stroke of 120px with a mitered tip. The hexagon
# is the centerline offset by +/-60px along each arm's normal; the tip
# and inner notch are the intersections of the offset edge lines.
import math

A = (280.0, 288.0)
B = (720.0, 512.0)
C = (280.0, 736.0)
D = 60.0


def unit(p, q):
    dx, dy = q[0] - p[0], q[1] - p[1]
    m = math.hypot(dx, dy)
    return (dx / m, dy / m)


def offset(p, n, d):
    return (p[0] + n[0] * d, p[1] + n[1] * d)


def intersect(p, d1, q, d2):
    denom = d1[0] * d2[1] - d1[1] * d2[0]
    t = ((q[0] - p[0]) * d2[1] - (q[1] - p[1]) * d2[0]) / denom
    return (p[0] + t * d1[0], p[1] + t * d1[1])


u1 = unit(A, B)
u2 = unit(B, C)
n1 = (-u1[1], u1[0])  # outer normal of the upper arm
n2 = (-u2[1], u2[0])  # outer normal of the lower arm
CHEVRON = [
    offset(A, n1, D),
    intersect(offset(A, n1, D), u1, offset(C, n2, D), u2),
    offset(C, n2, D),
    offset(C, n2, -D),
    intersect(offset(A, n1, -D), u1, offset(C, n2, -D), u2),
    offset(A, n1, -D),
]
ux0, ux1, uy0, uy1 = 596, 836, 668, 756  # underscore cursor
top = (22, 38, 59)     # dark navy gradient, top
bottom = (9, 19, 32)   # dark navy gradient, bottom
fg = bytes((178, 242, 79, 255))  # lime


def chunk(tag, data):
    return (
        struct.pack(">I", len(data))
        + tag
        + data
        + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    )


raw = bytearray()
for y in range(size):
    t = y / (size - 1)
    bg = tuple(int(a + (b - a) * t) for a, b in zip(top, bottom))
    row = bytearray(bytes((bg[0], bg[1], bg[2], 255)) * size)
    yc = y + 0.5
    xs = []
    for i in range(len(CHEVRON)):
        p = CHEVRON[i]
        q = CHEVRON[(i + 1) % len(CHEVRON)]
        if (p[1] <= yc < q[1]) or (q[1] <= yc < p[1]):
            t = (yc - p[1]) / (q[1] - p[1])
            xs.append(p[0] + t * (q[0] - p[0]))
    xs.sort()
    for i in range(0, len(xs) - 1, 2):
        x0 = max(0, int(round(xs[i])))
        x1 = min(size - 1, int(round(xs[i + 1])))
        if x1 >= x0:
            row[x0 * 4 : x1 * 4 + 4] = fg * (x1 - x0 + 1)
    if uy0 <= y <= uy1:
        row[ux0 * 4 : ux1 * 4 + 4] = fg * (ux1 - ux0 + 1)
    raw += b"\x00" + row

png = (
    b"\x89PNG\r\n\x1a\n"
    + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
    + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    + chunk(b"IEND", b"")
)
with open(path, "wb") as f:
    f.write(png)
PY

ICONSET="$WORK/AppIcon.iconset"
mkdir -p "$ICONSET"
make_size() {
  # $1 = iconset file name, $2 = pixel height = pixel width
  sips -z "$2" "$2" "$MASTER" --out "$ICONSET/$1" >/dev/null
}
make_size icon_16x16.png 16
make_size icon_16x16@2x.png 32
make_size icon_32x32.png 32
make_size icon_32x32@2x.png 64
make_size icon_128x128.png 128
make_size icon_128x128@2x.png 256
make_size icon_256x256.png 256
make_size icon_256x256@2x.png 512
make_size icon_512x512.png 512
make_size icon_512x512@2x.png 1024

mkdir -p "$(dirname "$OUT")"
# iconutil requires the output name to end in .icns; build in $WORK first.
iconutil -c icns "$ICONSET" -o "$WORK/AppIcon.icns"
mv "$WORK/AppIcon.icns" "$OUT"
echo "wrote $OUT"
