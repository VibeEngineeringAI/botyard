"""Render the Botyard mark with librsvg for the PWA and installed native projects."""
from pathlib import Path
import subprocess

mobile = Path(__file__).resolve().parent
icons = mobile.parent / "web/public/icons"
mark = (icons / "mark.svg").read_text()


def render(path, size, scale=1, background=None, height=None):
    height = height or size
    side = int(min(size, height) * scale)
    tile = mark.replace('viewBox=', f'x="{(size-side)/2}" y="{(height-side)/2}" width="{side}" height="{side}" viewBox=')
    base = f'<rect width="100%" height="100%" fill="{background}"/>' if background else ""
    svg = f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{height}">{base}{tile}</svg>'
    subprocess.run(["rsvg-convert", "-o", path], input=svg.encode(), check=True)


for size in (192, 512):
    render(icons / f"icon-{size}.png", size)
    render(icons / f"maskable-{size}.png", size, .85, "#14161A")
render(icons / "apple-touch-icon.png", 180, .95, "#14161A")

res = mobile / "android/app/src/main/res"
for density, ratio, portrait in [
    ("mdpi", 1, (320, 480)), ("hdpi", 1.5, (480, 800)), ("xhdpi", 2, (720, 1280)),
    ("xxhdpi", 3, (960, 1600)), ("xxxhdpi", 4, (1280, 1920)),
]:
    folder = res / f"mipmap-{density}"
    for name in ("ic_launcher", "ic_launcher_round"):
        render(folder / f"{name}.png", int(48 * ratio))
    render(folder / "ic_launcher_foreground.png", int(108 * ratio), .72)
    w, h = portrait
    render(res / f"drawable-port-{density}/splash.png", w, .22, "#F6F7F9", h)
    render(res / f"drawable-land-{density}/splash.png", h, .22, "#F6F7F9", w)
render(res / "drawable/splash.png", 480, .22, "#F6F7F9", 320)

assets = mobile / "ios/App/App/Assets.xcassets"
render(assets / "AppIcon.appiconset/AppIcon-512@2x.png", 1024, .9, "#14161A")
for path in (assets / "Splash.imageset").glob("*.png"):
    render(path, 2732, .16, "#F6F7F9")
