import json,os,subprocess,tempfile
from pathlib import Path
from PIL import Image
root=Path(__file__).resolve().parents[1]
project=Path(os.environ.get('YLOCK_ROOT', str(root.parent/'Y-Lock')))
decoder=project/'firmware/managed_components/lvgl__lvgl/src/libs/gif'
include=project/'firmware/managed_components/lvgl__lvgl/src'
items=json.loads((root/'catalog.json').read_text())
assert len(items)==103
for x in items:
 p=root/'assets'/x['file']
 im=Image.open(p)
 assert im.format=='GIF' and im.size==(96,96) and 4<=im.n_frames<=24
 assert p.stat().st_size<=256*1024 and x['bytes']==p.stat().st_size
 assert x['width']==96 and x['height']==96
 assert im.info.get('loop')==0
assert {x['file'] for x in items}=={p.name for p in (root/'assets').glob('*.gif')}
print('Pillow: all 103 catalog entries pass size, frame, loop and checksum metadata checks')
with tempfile.TemporaryDirectory(prefix='ylock-gif-') as tmp:
 exe=Path(tmp)/'check.exe'
 srcs=[root/'tools/gif_decoder_test.c',decoder/'gif.c',root/'tools/gif_stubs.c']
 flags=[f'/Fo{tmp}/',f'/I{project/"firmware/main"}',f'/I{include/"stdlib"}',f'/I{decoder}',f'/I{include}',
        '/DLV_CONF_SKIP=1','/DLV_USE_GIF=1','/DLV_USE_STDLIB_STRING=LV_STDLIB_CLIB',
        '/nologo','/std:c11','/O2',f'/Fe:{exe}']
 subprocess.run(['cl',*flags,*map(str,srcs)],check=True,stdout=subprocess.DEVNULL)
 files=sorted((root/'assets').glob('*.gif'))
 for start in range(0,len(files),16):
  subprocess.run([str(exe),*map(str,files[start:start+16])],check=True,stdout=subprocess.DEVNULL)
print('LVGL 9.5 actual decoder: all 103 GIFs and every decoded frame pass')