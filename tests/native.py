"""From repo root, use MSVC Developer Prompt or a C11 compiler after idf.py build."""
from pathlib import Path
import shutil, subprocess, tempfile

def run(src, *args):
    exe = work / (src+'.exe')
    files = [str(Path('tests', src+'.c').resolve())]
    if src == 'gifs':
        files.extend([str((decoder / 'gif.c').resolve()), str(Path('tests/gif_stubs.c').resolve())])
    flags = ['-I'+str(p.resolve()) for p in (work, Path('firmware/main'), decoder)]
    flags += ['-DLV_CONF_SKIP=1','-DLV_USE_GIF=1','-DLV_USE_STDLIB_STRING=LV_STDLIB_CLIB']
    if shutil.which('cl'):
        cmd = ['cl','/nologo','/utf-8','/std:c11','/Gy','/O2','/Fe:'+str(exe),*flags,*files,'/link','/OPT:REF']
    else:
        cmd = ['cc','-std=c11','-O2','-ffunction-sections','-Wl,--gc-sections',*flags,*files,'-o',str(exe)]
    subprocess.run(cmd, cwd=work, check=True)
    subprocess.run([str(exe), *args], check=True)

decoder = Path('firmware/managed_components/lvgl__lvgl/src/libs/gif')
with tempfile.TemporaryDirectory() as tmp:
    work = Path(tmp)
    (work/'freertos').mkdir()
    for h in ['esp_log','esp_timer','freertos/FreeRTOS','freertos/semphr']:
        (work/(h+'.h')).touch()
    (work/'esp_err.h').write_text('#pragma once\ntypedef int esp_err_t;\n#define ESP_OK 0\n')
    run('host')
    run('gifs', 'assets/orbit.gif', 'assets/tide.gif', 'assets/pulse.gif')
