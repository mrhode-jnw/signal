"""Draws the app icons: a lowercase m with a dot. Run: python3 tools/make-icons.py"""
import math
import os
import cairocffi as cairo

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "icons")
RED = (0.769, 0.071, 0.188)     # crimson, no orange in it
WHITE = (0.98, 0.97, 0.95)
BLACK = (0.06, 0.06, 0.07)


def draw(size, path, radius=0.0, inset=0.0, transparent=False):
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, size, size)
    ctx = cairo.Context(surface)
    if not transparent:
        ctx.set_source_rgb(*RED)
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
    s = size * (1 - 2 * inset)
    ctx.select_font_face("sans-serif", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
    ctx.set_font_size(s * 0.62)
    x_bearing, y_bearing, w, h = ctx.text_extents("m")[:4]
    tx = size / 2 - w / 2 - x_bearing - s * 0.05
    ty = size / 2 - h / 2 - y_bearing
    ctx.set_source_rgb(*WHITE)
    ctx.move_to(tx, ty)
    ctx.show_text("m")
    ctx.set_source_rgb(*(WHITE if transparent else BLACK))
    ctx.arc(tx + x_bearing + w + s * 0.075, ty - s * 0.045, s * 0.05, 0, 2 * math.pi)
    ctx.fill()
    surface.write_to_png(path)


os.makedirs(OUT, exist_ok=True)
draw(192, os.path.join(OUT, "icon-192.png"), radius=0.22)
draw(512, os.path.join(OUT, "icon-512.png"), radius=0.22)
draw(512, os.path.join(OUT, "icon-maskable-512.png"), inset=0.12)
draw(180, os.path.join(OUT, "apple-touch-icon.png"))
draw(96, os.path.join(OUT, "badge-96.png"), transparent=True)
print("icons written to", os.path.normpath(OUT))
