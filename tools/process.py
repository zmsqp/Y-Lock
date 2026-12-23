"""Optimize selected short loops for the Y-Lock 96-pixel LVGL viewport."""
import hashlib,json,sys
from pathlib import Path
from PIL import Image
import imageio_ffmpeg as ff
ROOT=Path(__file__).resolve().parents[1]
RAW=ROOT/'.work'; OUT=ROOT/'assets'; OUT.mkdir(exist_ok=True)

CURATION=[
('anime','gif','anime-fight',[0,5,7,8,22,32,41,44],['fiery-duel','blue-power','psychic-impact','hero-punch','night-battle','power-aura','golden-transformation','final-clash']),
('anime','gif','anime-sword',[15,24,30],['shadow-warrior','drawn-blade','sword-clash']),
('anime','gif','anime-action',[8,9,15,17,31],['ocean-burst','cybernetic-pursuit','spell-ignition','skyward-surge','pilot-action']),
('anime','gif','anime-cyberpunk',[2,7,13,17,21,31,35,47],['neon-city','future-runner','city-at-night','electric-skyline','neon-heroine','night-chase','red-neon-eyes','electric-duel']),
('anime','gif','anime-oc',[12,15,19],['fantasy-portrait','night-heroine','red-eye-closeup']),
('anime','gif','anime-pixel-art',[0],['pixel-dragon']),
('anime','gif','anime-scenery',[3,4,7,10,13,21,22,29,32],['moonlit-shore','violet-avenue','sky-blue-city','cherry-street','aurora-night','sunset-city','blue-starlight','rainy-skyline','anime-city']),
('anime','gif','anime-lofi',[3,10,12,14,19,23,29,35],['quiet-neon','retro-sunset','dusk-reader','rainy-downtown','city-walk','sunset-railway','late-night-drive','falling-snow']),
('woman','mp4','beautiful-woman',[2,5],['midnight-driver','cinematic-portrait']),
('woman','mp4','model',[0,2,5,6,11,21],['neon-couture','stage-dancer','winter-portrait','night-club-portrait','desert-editorial','red-car-portrait']),
('woman','mp4','woman-dancing',[0,1,3,4,6],['smoke-dance','club-motion','studio-spin','night-dance','ballet-silhouette']),
('woman','mp4','neon',[2,4,8,9],['neon-dancer','electric-dance','spotlight-dancer','club-performance']),
('action','mp4','boxing',[14],['female-kickboxing']),
('action','mp4','motorcycle',[3,5,10],['tunnel-racer','desert-rider','cyberpunk-biker']),
('action','mp4','drift',[4,6,12,15,17,20,25,28],['night-drift','coastal-drift','blue-drift','tunnel-drift','race-circuit','rally-snow','neon-drift','motorway-race']),
('action','gif','fire-dragon',[2,6,10,11,13,16,18,20,30],['dragon-attack','fiery-flight','dragon-surge','dragon-flame','winged-blaze','blue-dragon','inferno','fire-breath','golden-dragon']),
('action','gif','lightning',[1,3,6,7,10,15,18,29],['storm-strike','electric-speed','forked-lightning','thunder-sky','lightning-storm','bolt-impact','blue-flash','lightning-bolt']),
('action','gif','synthwave',[1,3,7,9,10,12,15,21,27,29,35],['retro-pulse','violet-drive','sunset-racer','neon-sunset','retro-sun','night-express','city-glow','blue-skyline','outrun-drive','purple-highway','neon-boulevard']),
('woman','mp4','woman-smiling',[0,9,10,16],['smiling-closeup','mature-smile','confetti-portrait','smile-to-camera']),
('woman','mp4','face',[5],['portrait-smile']),
('woman','mp4','fashion',[8,9],['studio-fashion','black-dress-model']),
('woman','mp4','female-model',[4,6,13,16],['editorial-portrait','fashion-closeup','cyborg-portrait','winter-model']),
('woman','mp4','women',[1,10,13],['rooftop-sunset','ocean-walk','sunset-silhouette']),
('woman','mp4','bride',[11],['wedding-portrait'])]

def crop(frame,cy):
    frame=frame.convert('RGB'); w,h=frame.size; side=min(w,h)
    x=(w-side)//2; y=max(0,min(h-side,round((h-side)*cy)))
    return frame.crop((x,y,x+side,y+side)).resize((96,96),Image.Resampling.LANCZOS)
def sample_gif(path,cy):
    im=Image.open(path); durations=[]
    for i in range(im.n_frames):
        im.seek(i); durations.append(max(30,int(im.info.get('duration',100))))
    total=sum(durations); clip=min(total,2400); points=list(range(0,clip,110)); frames=[]
    for point in points:
        acc=0
        for i,d in enumerate(durations):
            if acc+d>point:
                im.seek(i); frames.append(crop(im.copy(),cy)); break
            acc+=d
    return frames,[110]*len(frames),total,im.size
def sample_mp4(path,cy):
    it=ff.read_frames(str(path),pix_fmt='rgb24'); meta=next(it)
    w,h=meta['size']; fps=float(meta['fps']); start=int(.65*fps)
    stride=max(1,round(fps/9)); frames=[]
    try:
        for i,data in enumerate(it):
            if i>=start and (i-start)%stride==0:
                frames.append(crop(Image.frombytes('RGB',(w,h),data),cy))
                if len(frames)>=21:break
    finally:it.close()
    return frames,[110]*len(frames),2310,(w,h)
def save(frames,durations,dest):
    if len(frames)<4:raise ValueError('less than four frames')
    palette=frames[0].quantize(colors=48,method=Image.Quantize.FASTOCTREE)
    palette.info.pop('transparency',None)
    indexed=[f.quantize(palette=palette,dither=Image.Dither.NONE) for f in frames]
    for frame in indexed:frame.info.pop('transparency',None)
    indexed[0].save(dest,save_all=True,append_images=indexed[1:],duration=durations,loop=0,optimize=True,disposal=2)
    im=Image.open(dest)
    if im.size!=(96,96) or im.n_frames>24 or dest.stat().st_size>256*1024:
        raise ValueError(f'{im.size} {im.n_frames} frames {dest.stat().st_size} bytes')
for stale in OUT.glob('*.gif'):
    stale.unlink()
results=[]
for cat,typ,group,indices,names in CURATION:
    rows=json.loads((RAW/(group+'.json')).read_text())
    for index,title in zip(indices,names):
        stem=f'{group}_{index}'; raw=RAW/(stem+'.'+typ)
        if not raw.exists():print('missing',stem,flush=True);continue
        source=rows[index]
        try:
            cy=.36 if cat=='woman' else .5
            frames,duration,total,original=(sample_gif(raw,cy) if typ=='gif' else sample_mp4(raw,cy))
            if total<500:print('short',stem,total,flush=True);continue
            filename=f'{cat}-{title}.gif'; dest=OUT/filename; save(frames,duration,dest)
            results.append(dict(file=filename,category=cat,title=title.replace('-',' '),width=96,height=96,
               frames=len(frames),duration_ms=sum(duration),loop='infinite',bytes=dest.stat().st_size,
               source_type=typ,source_url=source['src'],source_page=source['page'],
               source_description=source['desc'],original_resolution=list(original),
               source_sha256=hashlib.sha256(raw.read_bytes()).hexdigest(),
               rights_note='Private local derivative. Consult the linked source page and current license before redistribution.'))
            print(filename,len(frames),dest.stat().st_size//1024,'KiB',flush=True)
        except Exception as e:print('skip',stem,str(e)[:140],flush=True)
(ROOT/'catalog.json').write_text(json.dumps(results,ensure_ascii=False,indent=2))
print('TOTAL',len(results),sum(x['bytes'] for x in results)//1024,'KiB')
