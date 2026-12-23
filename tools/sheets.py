import json,math
from pathlib import Path
from PIL import Image,ImageDraw,ImageFont
items=json.loads(Path('catalog.json').read_text())
font=ImageFont.truetype('C:/Windows/Fonts/segoeui.ttf',13)
for category in ('anime','woman','action'):
 rows=[x for x in items if x['category']==category]
 cellw,cellh,cols=152,132,8
 canvas=Image.new('RGB',(cellw*cols,cellh*math.ceil(len(rows)/cols)),'#14222a')
 d=ImageDraw.Draw(canvas)
 for i,x in enumerate(rows):
  im=Image.open(Path('assets')/x['file']);im.seek(im.n_frames//2)
  im=im.convert('RGB').resize((112,112),Image.Resampling.NEAREST)
  px=(i%cols)*cellw;py=(i//cols)*cellh
  canvas.paste(im,(px+20,py))
  d.text((px+3,py+114),f"{i+1:02d} {x['title'][:19]}",font=font,fill='#e6f3ed')
 canvas.save('preview-'+category+'.jpg',quality=92)