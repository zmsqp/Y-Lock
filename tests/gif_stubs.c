// RAM GIF tests use libc and leave the optional LVGL filesystem unavailable.
#include <string.h>
#include "AnimatedGIF.h"
#include "../../stdlib/lv_string.h"
void *lv_memcpy(void *d,const void *s,size_t n){return memcpy(d,s,n);}
void *lv_memmove(void *d,const void *s,size_t n){return memmove(d,s,n);}
void lv_memset(void *d,uint8_t c,size_t n){memset(d,c,n);}
int lv_memcmp(const void *a,const void *b,size_t n){return memcmp(a,b,n);}
lv_fs_res_t lv_fs_open(lv_fs_file_t *a,const char *b,lv_fs_mode_t c){return LV_FS_RES_NOT_IMP;}
lv_fs_res_t lv_fs_close(lv_fs_file_t *a){return LV_FS_RES_NOT_IMP;}
lv_fs_res_t lv_fs_read(lv_fs_file_t *a,void*b,uint32_t c,uint32_t*d){return LV_FS_RES_NOT_IMP;}
lv_fs_res_t lv_fs_seek(lv_fs_file_t *a,uint32_t c,lv_fs_whence_t d){return LV_FS_RES_NOT_IMP;}
lv_fs_res_t lv_fs_tell(lv_fs_file_t *a,uint32_t*b){return LV_FS_RES_NOT_IMP;}
