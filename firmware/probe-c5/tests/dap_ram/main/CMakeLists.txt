set(probe "${CMAKE_CURRENT_LIST_DIR}/../../..")
set(arm "${probe}/third_party/CMSIS-DAP")
idf_component_register(
    SRCS "../../dap_test.c" "../../dap_swd_model.c" "${probe}/components/probe_core/probe_core.c"
         "${arm}/Source/DAP.c" "${arm}/Source/SW_DP.c"
    INCLUDE_DIRS "../.." "${probe}/components/probe_core/include" "${probe}/components/probe_dap/include"
                 "${probe}/components/probe_dap/private" "${arm}/Include" "${probe}/dap_com/main"
    PRIV_REQUIRES esp_hal_wdt)
if(NOT CONFIG_IDF_TARGET_ESP32C5 OR NOT CONFIG_APP_BUILD_TYPE_PURE_RAM_APP OR CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_DISABLE)
    message(FATAL_ERROR "The DAP self-test requires ESP32-C5, pure RAM and enabled assertions")
endif()
# The model owns every simulated line, including nRESET.
target_compile_definitions(${COMPONENT_LIB} PRIVATE TB_HOST_TEST TB_HOST_EXPIRE_TEST)
