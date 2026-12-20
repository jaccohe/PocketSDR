/*
 * Small interface to mbelib for PocketSDR: decodes one AMBE+2 (3600x2450)
 * frame, as used by DMR and dPMR, into 160 samples at 8 kHz.
 */
#include <stddef.h>
#include "mbelib.h"

void *memcpy(void *d, const void *s, size_t n) {
  char *a = d;
  const char *b = s;
  while (n--) *a++ = *b++;
  return d;
}
void *memset(void *d, int c, size_t n) {
  char *a = d;
  while (n--) *a++ = (char)c;
  return d;
}
static unsigned int seed = 1;
int rand(void) {
  seed = seed * 1103515245u + 12345u;
  return (seed >> 16) & 0x7fff;
}

static mbe_parms cur, prev, prev_enh;
static char ambe_d[49];

/* Filled by JavaScript before each call. */
char frame[4][24];
float audio[160];
int errors[2];

void reset(void) { mbe_initMbeParms(&cur, &prev, &prev_enh); }

/* quality: 1..64, how hard mbelib smooths unvoiced sound (DSD uses 3). */
void decode(int quality) {
  char err_str[64];
  int e1 = 0, e2 = 0;
  mbe_processAmbe3600x2450Framef(audio, &e1, &e2, err_str, frame, ambe_d, &cur, &prev, &prev_enh, quality);
  errors[0] = e1;
  errors[1] = e2;
}

char *frame_ptr(void) { return &frame[0][0]; }
float *audio_ptr(void) { return audio; }
int *errors_ptr(void) { return errors; }
