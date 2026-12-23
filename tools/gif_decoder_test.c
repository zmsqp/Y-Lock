#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <gif_check.h>
#include "AnimatedGIF.h"
static unsigned rows;
static void render_line(GIFDRAW *line)
{
    assert(line->iCanvasWidth==96 && line->iY+line->y<96);
    assert(line->iWidth>0 && line->iX+line->iWidth<=96);
    rows++;
}
int main(int argc,char **argv)
{
    assert(argc>=2);
    for(int a=1;a<argc;a++) {
        FILE *file=fopen(argv[a],"rb"); assert(file);
        static uint8_t data[262144];
        size_t n=fread(data,1,sizeof data,file);
        assert(!ferror(file) && !fclose(file));
        assert(gif_valid(data,n) && !gif_valid(data,n-1));
        GIFIMAGE image; GIFINFO info;
        GIF_begin(&image,GIF_PALETTE_RGB565_LE);
        assert(GIF_openRAM(&image,data,(int)n,render_line));
        assert(GIF_getInfo(&image,&info) && info.iFrameCount>=4 && info.iFrameCount<=24);
        assert(image.iCanvasWidth==96 && image.iCanvasHeight==96 && GIF_getLoopCount(&image)==0);
        int delay=0;
        for(int f=0;f<info.iFrameCount;f++) {
            rows=0;
            assert(GIF_playFrame(&image,&delay,NULL)>=0);
            assert(rows>0 && delay>=10 && delay<=500);
        }
        GIF_close(&image);
        printf("%s %d frames %d ms/frame, LVGL decoder OK\n",argv[a],info.iFrameCount,delay);
    }
}