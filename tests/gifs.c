// Decode the actual bundled files with the GIF decoder supplied by LVGL.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include "gif_check.h"
#include "AnimatedGIF.h"
static unsigned lines;
static void draw(GIFDRAW *row) {
    assert(row->iX+row->iWidth<=88 && row->iY+row->y<88);
    lines++;
}
int main(int argc, char **argv) {
    assert(argc==4);
    for(int i=1;i<argc;i++) {
        FILE *f=fopen(argv[i],"rb");
        assert(f);
        static uint8_t buf[262144];
        size_t n=fread(buf,1,sizeof buf,f);
        fclose(f);
        assert(gif_valid(buf,n) && !gif_valid(buf,n-1));
        GIFIMAGE gif;
        GIF_begin(&gif,GIF_PALETTE_RGB565_LE);
        assert(GIF_openRAM(&gif,buf,(int)n,draw));
        int ms=0;
        for(int j=0;j<24;j++) {
            lines=0;
            int result=GIF_playFrame(&gif,&ms,NULL);
            assert(result>=0 && lines>0 && ms==80);
        }
        GIF_close(&gif);
        buf[6]=97;
        assert(!gif_valid(buf,n));
        printf("%s: 24 frames OK\n",argv[i]);
    }
}
