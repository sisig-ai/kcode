set(KCODE_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../../../..")
set(KCODE_GHOSTTY_JNILIBS "${KCODE_REPO_ROOT}/apps/mobile/modules/kcode-terminal/android/src/main/jniLibs")

add_library(kcode-ghostty-vt SHARED IMPORTED)
set_target_properties(
  kcode-ghostty-vt
  PROPERTIES IMPORTED_LOCATION "${KCODE_GHOSTTY_JNILIBS}/${ANDROID_ABI}/libghostty-vt.so"
)

target_include_directories(
  KCodeTerminal
  PRIVATE "${KCODE_REPO_ROOT}/native/libghostty-vt/include"
)

target_link_libraries(KCodeTerminal kcode-ghostty-vt log)

# KCodeTerminal is linked into NitroUIRuntime as a STATIC archive without --whole-archive,
# so lld drops KCodeTerminalJni.cpp.o because its Java_* JNI exports are only resolved via dlsym.
target_sources(
  NitroUIRuntime
  PRIVATE "${CMAKE_CURRENT_LIST_DIR}/src/main/cpp/KCodeTerminalJni.cpp"
)
target_include_directories(
  NitroUIRuntime
  PRIVATE "${KCODE_REPO_ROOT}/native/libghostty-vt/include"
)
target_link_libraries(NitroUIRuntime PRIVATE kcode-ghostty-vt log)
