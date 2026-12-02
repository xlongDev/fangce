#!/usr/bin/env python3
"""Generate the DMG window background from the app icon's palette.

Light canvas keeps Finder's dark icon labels readable; the arrow uses 方册's
five bar colors so the installer still reads as the same product.
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

WIDTH, HEIGHT = 760, 410
OUTPUT = Path(__file__).resolve().parent.parent / "src-tauri" / "dmg-background.png"
BAR_COLORS = [
    (233, 161, 59),   # amber
    (232, 113, 83),   # coral
    (185, 95, 146),   # mauve
    (99, 130, 196),   # blue
    (92, 174, 158),   # teal
]


# Finder centers both icons at y=170 (tauri.conf.json appPosition.y); the arrow
# must sit on that same line, not at the old card center y~204.
ARROW_Y = 170


def arrow_mask() -> Image.Image:
    mask = Image.new("L", (WIDTH, HEIGHT), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((288, ARROW_Y - 4, 420, ARROW_Y + 4), radius=4, fill=255)
    draw.polygon(((410, ARROW_Y - 18), (448, ARROW_Y), (410, ARROW_Y + 18)), fill=255)
    return mask


def main() -> None:
    image = Image.new("RGBA", (WIDTH, HEIGHT), (248, 248, 246, 255))

    glows = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 0))
    glow_draw = ImageDraw.Draw(glows)
    for x, y, radius, color in [
        (120, 60, 150, BAR_COLORS[0]),
        (650, 90, 135, BAR_COLORS[1]),
        (110, 350, 130, BAR_COLORS[2]),
        (650, 340, 140, BAR_COLORS[3]),
        (380, 380, 120, BAR_COLORS[4]),
    ]:
        glow_draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=(*color, 48))
    image = Image.alpha_composite(image, glows.filter(ImageFilter.GaussianBlur(90)))

    # Hairline glass card, same rim/highlight language as the app's panels.
    card = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 0))
    card_draw = ImageDraw.Draw(card)
    card_draw.rounded_rectangle(
        (268, ARROW_Y - 24, 462, ARROW_Y + 24),
        radius=24,
        fill=(255, 255, 255, 130),
        outline=(255, 255, 255, 220),
    )
    image = Image.alpha_composite(image, card)

    shadow = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 0))
    shadow_draw = ImageDraw.Draw(shadow)
    shadow_draw.rounded_rectangle(
        (288, ARROW_Y - 1, 420, ARROW_Y + 7), radius=4, fill=(30, 26, 22, 70)
    )
    shadow_draw.polygon(
        ((410, ARROW_Y - 13), (448, ARROW_Y + 5), (410, ARROW_Y + 23)), fill=(30, 26, 22, 70)
    )
    image = Image.alpha_composite(image, shadow.filter(ImageFilter.GaussianBlur(6)))

    gradient = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 0))
    gradient_draw = ImageDraw.Draw(gradient)
    start, end = 288, 448
    last = len(BAR_COLORS) - 1
    for x in range(start, end):
        position = (x - start) / (end - start) * last
        index = min(int(position), last - 1)
        blend = position - index
        color = tuple(
            round(BAR_COLORS[index][channel] * (1 - blend) + BAR_COLORS[index + 1][channel] * blend)
            for channel in range(3)
        )
        gradient_draw.line((x, 0, x, HEIGHT), fill=(*color, 255))
    image.paste(gradient, (0, 0), arrow_mask())

    image.convert("RGB").save(OUTPUT, optimize=True)
    print(f"wrote {OUTPUT} ({WIDTH}x{HEIGHT})")


if __name__ == "__main__":
    main()
