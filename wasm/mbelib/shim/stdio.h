/* Minimal stdio for the WebAssembly build: mbelib only prints debug text. */
#pragma once
#define printf(...) ((void)0)
#define fprintf(...) ((void)0)
#define sprintf(...) ((void)0)
#define stderr 0
#define stdout 0
