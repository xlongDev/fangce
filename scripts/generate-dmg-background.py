#!/usr/bin/env python3
"""Generate the DMG window background from the app icon's palette.

Light canvas keeps Finder's dark icon labels readable; the arrow uses 方册's
five bar colors so the installer still reads as the same product.

Tauri copies the configured background into the DMG verbatim and hands it to
Finder, so a plain 1x PNG is upsampled on a Retina screen. Finder does pick the
right page from a multi-resolution TIFF, so the script emits a 1x/2x pair and
combines them with ``tiffutil -cathidpicheck`` (the same trick electron-builder
uses for its Retina DMG backgrounds).
"""

from pathlib import Path
import subprocess

from PIL import Image, ImageDraw, ImageFilter

WIDTH, HEIGHT = 760, 410
ROOT = Path(__file__).resolve().parent.parent
ONE_X = ROOT / "src-tauri" / "dmg-background.png"
TWO_X = ROOT / "src-tauri" / "dmg-background@2x.png"
TIFF = ROOT / "src-tauri" / "dmg-background.tiff"

BAR_COLORS = [
    (233, 161, 59),   # amber
    (232, 113, 83),   # coral
    (185, 95, 146),   # mauve
    (99, 130, 196),   # blue
    (92, 174, 158),   # teal
]

# The canvas glows stay soft; the arrow needs its own, deeper ramp so the
# glyph does not disappear into the pale card when Finder scales it up.
ARROW_COLORS = [
    (226, 141, 32),
    (218, 91, 64),
    (159, 72, 126),
    (70, 103, 181),
    (57, 151, 135),
]

# Finder centers both icons at y=170 (tauri.conf.json appPosition.y); the arrow
# must sit on that same line, not at the old card center y~204.
ARROW_Y = 170
ARROW_START = 300
SHAFT_END = 388
SHAFT_HALF = 5
HEAD_BASE = 380
HEAD_HALF = 19
ARROW_END = 425
CARD_LEFT, CARD_RIGHT = 275, 455
CARD_HALF = 26

# Everything is drawn at 4x and downsampled: the 1x file gets anti-aliased
# edges instead of PIL's single-pixel polygon staircase.
SUPERSAMPLE = 4


def box(coords, scale):
    return tuple(round(value * scale) for value in coords)


def points(coords, scale):
    return [(round(x * scale), round(y * scale)) for x, y in coords]


def arrow_mask(scale: int) -> Image.Image:
    mask = Image.new("L", (WIDTH * scale, HEIGHT * scale), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle(
        box((ARROW_START, ARROW_Y - SHAFT_HALF, SHAFT_END, ARROW_Y + SHAFT_HALF), scale),
        radius=SHAFT_HALF * scale,
        fill=255,
    )
    draw.polygon(
        points(
            (
                (HEAD_BASE, ARROW_Y - HEAD_HALF),
                (ARROW_END, ARROW_Y),
                (HEAD_BASE, ARROW_Y + HEAD_HALF),
            ),
            scale,
        ),
        fill=255,
    )
    return mask


def render(scale: int) -> Image.Image:
    width, height = WIDTH * scale, HEIGHT * scale
    image = Image.new("RGBA", (width, height), (248, 248, 246, 255))

    glows = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    glow_draw = ImageDraw.Draw(glows)
    for x, y, radius, color in [
        (120, 60, 150, BAR_COLORS[0]),
        (650, 90, 135, BAR_COLORS[1]),
        (110, 350, 130, BAR_COLORS[2]),
        (650, 340, 140, BAR_COLORS[3]),
        (380, 380, 120, BAR_COLORS[4]),
    ]:
        glow_draw.ellipse(
            box((x - radius, y - radius, x + radius, y + radius), scale),
            fill=(*color, 48),
        )
    image = Image.alpha_composite(image, glows.filter(ImageFilter.GaussianBlur(90 * scale)))

    # Hairline glass card, same rim/highlight language as the app's panels.
    # Kept a little wider than the arrow so it reads as one gesture without
    # competing with the app icon beside it.
    card = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    card_draw = ImageDraw.Draw(card)
    card_draw.rounded_rectangle(
        box((CARD_LEFT, ARROW_Y - CARD_HALF, CARD_RIGHT, ARROW_Y + CARD_HALF), scale),
        radius=CARD_HALF * scale,
        fill=(255, 255, 255, 165),
        outline=(255, 255, 255, 235),
        width=scale,
    )
    image = Image.alpha_composite(image, card)

    shadow = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    shadow_draw = ImageDraw.Draw(shadow)
    shadow_draw.rounded_rectangle(
        box((ARROW_START, ARROW_Y - 1, SHAFT_END, ARROW_Y + SHAFT_HALF + 6), scale),
        radius=SHAFT_HALF * scale,
        fill=(30, 26, 22, 90),
    )
    shadow_draw.polygon(
        points(
            (
                (HEAD_BASE, ARROW_Y - HEAD_HALF + 5),
                (ARROW_END + 4, ARROW_Y + 6),
                (HEAD_BASE, ARROW_Y + HEAD_HALF + 5),
            ),
            scale,
        ),
        fill=(30, 26, 22, 90),
    )
    image = Image.alpha_composite(image, shadow.filter(ImageFilter.GaussianBlur(6 * scale)))

    gradient = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    gradient_draw = ImageDraw.Draw(gradient)
    last = len(ARROW_COLORS) - 1
    for x in range(ARROW_START * scale, ARROW_END * scale):
        position = (x / scale - ARROW_START) / (ARROW_END - ARROW_START) * last
        index = min(int(position), last - 1)
        blend = position - index
        color = tuple(
            round(ARROW_COLORS[index][channel] * (1 - blend) + ARROW_COLORS[index + 1][channel] * blend)
            for channel in range(3)
        )
        gradient_draw.line((x, 0, x, height), fill=(*color, 255))
    image.paste(gradient, (0, 0), arrow_mask(scale))

    # A hairline rim gives the arrowhead a definite edge on pale backgrounds;
    # without it the last gradient stop reads as a soft smudge after scaling.
    # Draw the union's outside edge only: outlining the shaft's right cap here
    # leaves a dark U-shaped bump where the shaft disappears into the head.
    rim = ImageDraw.Draw(image)
    rim_color = (37, 41, 52, 96)
    rim.line(
        points(
            (
                (ARROW_START + SHAFT_HALF, ARROW_Y - SHAFT_HALF),
                (HEAD_BASE, ARROW_Y - SHAFT_HALF),
                (HEAD_BASE, ARROW_Y - HEAD_HALF),
                (ARROW_END, ARROW_Y),
                (HEAD_BASE, ARROW_Y + HEAD_HALF),
                (HEAD_BASE, ARROW_Y + SHAFT_HALF),
                (ARROW_START + SHAFT_HALF, ARROW_Y + SHAFT_HALF),
            ),
            scale,
        ),
        fill=rim_color,
        width=scale,
        joint="curve",
    )
    rim.arc(
        box(
            (
                ARROW_START,
                ARROW_Y - SHAFT_HALF,
                ARROW_START + SHAFT_HALF * 2,
                ARROW_Y + SHAFT_HALF,
            ),
            scale,
        ),
        start=90,
        end=270,
        fill=rim_color,
        width=scale,
    )
    return image


def main() -> None:
    supersampled = render(SUPERSAMPLE)
    one_x = supersampled.resize((WIDTH, HEIGHT), Image.Resampling.LANCZOS)
    two_x = supersampled.resize((WIDTH * 2, HEIGHT * 2), Image.Resampling.LANCZOS)
    one_x.convert("RGB").save(ONE_X, optimize=True, dpi=(72, 72))
    two_x.convert("RGB").save(TWO_X, optimize=True, dpi=(144, 144))

    subprocess.run(
        ["tiffutil", "-cathidpicheck", str(ONE_X), str(TWO_X), "-out", str(TIFF)],
        check=True,
    )
    print(f"wrote {ONE_X} ({WIDTH}x{HEIGHT})")
    print(f"wrote {TWO_X} ({WIDTH * 2}x{HEIGHT * 2})")
    print(f"wrote {TIFF}")


if __name__ == "__main__":
    main()
