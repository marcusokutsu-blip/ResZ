#include <stdlib.h>
#include <string.h>
#include "zlib.h"

int resz_deflate_raw(const unsigned char* in, unsigned long n, int level,
                     unsigned char** out, unsigned long* out_n) {
    z_stream s;
    memset(&s, 0, sizeof(s));
    if (deflateInit2(&s, level, Z_DEFLATED, -15, 8, Z_DEFAULT_STRATEGY) != Z_OK) return -1;
    unsigned long bound = deflateBound(&s, n);
    unsigned char* buf = (unsigned char*)malloc(bound ? bound : 16);
    if (!buf) { deflateEnd(&s); return -2; }
    s.next_in = (unsigned char*)in;
    s.avail_in = (unsigned int)n;
    s.next_out = buf;
    s.avail_out = (unsigned int)bound;
    int rc = deflate(&s, Z_FINISH);
    *out_n = s.total_out;
    deflateEnd(&s);
    if (rc != Z_STREAM_END) { free(buf); return -3; }
    *out = buf;
    return 0;
}

int resz_inflate_raw(const unsigned char* in, unsigned long n,
                     unsigned char** out, unsigned long* out_n) {
    z_stream s;
    memset(&s, 0, sizeof(s));
    if (inflateInit2(&s, -15) != Z_OK) return -1;
    unsigned long cap = n * 4 + 64;
    if (cap < 256) cap = 256;
    unsigned char* buf = (unsigned char*)malloc(cap);
    if (!buf) { inflateEnd(&s); return -2; }
    s.next_in = (unsigned char*)in;
    s.avail_in = (unsigned int)n;
    s.next_out = buf;
    s.avail_out = (unsigned int)cap;
    for (;;) {
        int rc = inflate(&s, Z_NO_FLUSH);
        if (rc == Z_STREAM_END) break;
        if (rc != Z_OK && rc != Z_BUF_ERROR) {
            free(buf); inflateEnd(&s); return -3;
        }
        if (s.avail_out == 0) {
            unsigned long used = s.total_out;
            unsigned long ncap = cap * 2;
            unsigned char* nb = (unsigned char*)realloc(buf, ncap);
            if (!nb) { free(buf); inflateEnd(&s); return -2; }
            buf = nb; cap = ncap;
            s.next_out = buf + used;
            s.avail_out = (unsigned int)(cap - used);
            continue;
        }
        if (s.avail_in == 0) { free(buf); inflateEnd(&s); return -4; }
    }
    *out_n = s.total_out;
    inflateEnd(&s);
    *out = buf;
    return 0;
}

void resz_free(unsigned char* p) { free(p); }
