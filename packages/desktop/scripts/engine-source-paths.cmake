# Keep the useful source suffix in __FILE__ without the builder's private path.
include_guard(GLOBAL)
add_compile_options("-ffile-prefix-map=${CMAKE_SOURCE_DIR}=llama.cpp")
