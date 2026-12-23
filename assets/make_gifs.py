"""Generate original 88 px loops for the round Y-Lock screen. Requires Pillow."""
from pathlib import Path
from math import cos, sin, pi
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parent
bg = '#091923'
for style in range(3):
    frames = []
    for i in range(24):
        t = i * pi / 12
        im = Image.new('RGB', (352, 352), bg)
        d = ImageDraw.Draw(im)
        def dot(x, y, r, fill):
            d.ellipse((x-r, y-r, x+r, y+r), fill)
        if style == 0:
            d.ellipse((29, 29, 323, 323), outline='#1f414a', width=5)
            for j in range(14):
                angle = t-j*.09
                dot(176+147*cos(angle), 176+147*sin(angle), 12-j*.7, '#4de1bf')
            for x,y in [(112,110), (240,110), (176,259)]:
                d.line((176,183,x,y), '#eefbf6', width=23)
                dot(x,y,11, '#eefbf6')
            dot(176,183,15,'#51edc4')
        elif style == 1:
            for j in range(12):
                angle = j*pi/6
                r = 111+24*sin(t-2*angle)
                dot(176+r*cos(angle),176+r*sin(angle),15+6*cos(t-angle),'#63d5ff')
            dot(176,176,39+15*sin(t),'#ffc06d')
        else:
            for j in range(9):
                h = 20+(1+cos(t+j*.8))*(55-abs(4-j)*8)
                x = 176+(j-4)*34
                d.rounded_rectangle((x-10,176-h,x+10,176+h),10,'#51edc4' if j%2 else '#ffbd69')
        frames.append(im.resize((88,88),Image.Resampling.LANCZOS).quantize(32))
    path = root / ['orbit.gif','tide.gif','pulse.gif'][style]
    frames[0].save(path, save_all=True, append_images=frames[1:], duration=80, loop=0, disposal=2)
    print(path.name, path.stat().st_size)
