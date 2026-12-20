/* Math for the WebAssembly build: square roots are native, the rest comes from JavaScript's Math. */
#pragma once
#define WASM_IMPORT(name) __attribute__((import_module("env"), import_name(name)))
WASM_IMPORT("cos") double js_cos(double);
WASM_IMPORT("sin") double js_sin(double);
WASM_IMPORT("exp") double js_exp(double);
WASM_IMPORT("log") double js_log(double);
WASM_IMPORT("pow") double js_pow(double, double);
#define M_PI 3.14159265358979323846
#define M_E 2.7182818284590452354
#define M_SQRT2 1.41421356237309504880
#define cosf(x) ((float)js_cos(x))
#define cos(x) js_cos(x)
#define sinf(x) ((float)js_sin(x))
#define sin(x) js_sin(x)
#define expf(x) ((float)js_exp(x))
#define exp(x) js_exp(x)
#define logf(x) ((float)js_log(x))
#define log(x) js_log(x)
#define powf(x, y) ((float)js_pow((x), (y)))
#define pow(x, y) js_pow((x), (y))
#define sqrtf(x) __builtin_sqrtf(x)
#define sqrt(x) __builtin_sqrt(x)
#define fabsf(x) __builtin_fabsf(x)
#define fabs(x) __builtin_fabs(x)
