set(KCodeH_LEXER "${CMAKE_CURRENT_LIST_DIR}/../lexer")

add_library(KCodeHighlightsLexer STATIC
  "${KCodeH_LEXER}/kcode_highlights.c"
  "${KCodeH_LEXER}/Vendor/highlights/highlights.c"
  "${KCodeH_LEXER}/Vendor/wasm2c/wasm-rt-impl.c"
  "${KCodeH_LEXER}/Vendor/wasm2c/wasm-rt-mem-impl.c"
)

set_target_properties(KCodeHighlightsLexer PROPERTIES
  C_STANDARD 99
  C_EXTENSIONS ON
)

target_include_directories(KCodeHighlightsLexer
  PUBLIC "${KCodeH_LEXER}/include"
  PRIVATE
    "${KCodeH_LEXER}"
    "${KCodeH_LEXER}/Vendor"
    "${KCodeH_LEXER}/Vendor/highlights"
    "${KCodeH_LEXER}/Vendor/wasm2c"
)

# Plain malloc memory with explicit bounds checks: no guard-page signal handlers competing with ART.
target_compile_definitions(KCodeHighlightsLexer PRIVATE
  WASM_RT_USE_MMAP=0
  WASM_RT_MEMCHECK_BOUNDS_CHECK=1
  WASM_RT_SKIP_SIGNAL_RECOVERY=1
)

# Generated lexers are several times slower unoptimized, so Debug builds use -O2 too.
target_compile_options(KCodeHighlightsLexer PRIVATE -O2)

target_link_libraries(KCodeHighlights KCodeHighlightsLexer)
