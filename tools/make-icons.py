"""Draws the app icons (a dot with two signal arcs). Run: python3 scripts/make-icons.py"""
import os
import sys
import cairocffi as cairo
import math

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "icons")
BG = (0.043, 0.043, 0.047)   # black
FG = (0.898, 0.196, 0.176)   # red


def draw(size, path, inset=0.0, transparent=False, radius=0.0):
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, size, size)
    ctx = cairo.Context(surface)
    if not transparent:
        ctx.set_source_rgb(*BG)
        if radius:
            r = size * radius
            ctx.new_sub_path()
            ctx.arc(size - r, r, r, -math.pi / 2, 0)
            ctx.arc(size - r, size - r, r, 0, math.pi / 2)
            ctx.arc(r, size - r, r, math.pi / 2, math.pi)
            ctx.arc(r, r, r, math.pi, 1.5 * math.pi)
            ctx.close_path()
            ctx.fill()
        else:
            ctx.paint()
    ctx.set_source_rgb(*FG)
    scale = size * (1 - 2 * inset)
    cx = size / 2 - scale * 0.13
    cy = size / 2 + scale * 0.13
    ctx.arc(cx, cy, scale * 0.085, 0, 2 * math.pi)
    ctx.fill()
    ctx.set_line_width(scale * 0.075)
    ctx.set_line_cap(cairo.LINE_CAP_ROUND)
    for r in (0.24, 0.40):
        ctx.arc(cx, cy, scale * r, -math.pi / 2, 0)
        ctx.stroke()
    surface.write_to_png(path)


os.makedirs(OUT, exist_ok=True)
draw(192, os.path.join(OUT, "icon-192.png"), radius=0.22)
draw(512, os.path.join(OUT, "icon-512.png"), radius=0.22)
draw(512, os.path.join(OUT, "icon-maskable-512.png"), inset=0.12)
draw(180, os.path.join(OUT, "apple-touch-icon.png"))
draw(96, os.path.join(OUT, "badge-96.png"), transparent=True)
print("icons written to", os.path.normpath(OUT))
