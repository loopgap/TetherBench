idf_component_register(
    SRCS "app_main.cpp"
         "probe.c"
         "board_profile.c"
         "identity.c"
         "mgmt_link.c"
         "debug_port.c"
    INCLUDE_DIRS "."
)

target_compile_features(${COMPONENT_LIB} PRIVATE c_std_11 cxx_std_17)

# Bridge the Kconfig option (see main/Kconfig.projbuild) to the raw macro
# that board_profile.h consumes. The raw macro also works for host-side
# syntax checks without Kconfig (-DPROBE_BOARD_PROFILE_REQUIRED=0).
# TODO(board): enable CONFIG_PROBE_BOARD_PROFILE_REQUIRED once
# main/board_profile.c holds a real, identified profile (see AGENTS.md).
if(CONFIG_PROBE_BOARD_PROFILE_REQUIRED)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE PROBE_BOARD_PROFILE_REQUIRED=1)
else()
    target_compile_definitions(${COMPONENT_LIB} PRIVATE PROBE_BOARD_PROFILE_REQUIRED=0)
endif()
