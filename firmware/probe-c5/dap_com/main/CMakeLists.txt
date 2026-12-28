set(probe "${CMAKE_CURRENT_LIST_DIR}/../..")
set(arm "${probe}/third_party/CMSIS-DAP")
set(io "${probe}/components/probe_io")
set(dap "${probe}/components/probe_dap")
idf_component_register(
    SRCS "main.c" "rpc.c" "${io}/probe_io.c" "${dap}/probe_dap.c"
         "${arm}/Source/DAP.c" "${arm}/Source/SW_DP.c"
    PRIV_INCLUDE_DIRS "." "${io}/include" "${dap}/include" "${dap}/private" "${arm}/Include"
    PRIV_REQUIRES probe_core esp_timer esp_hw_support esp_driver_usb_serial_jtag
                  esp_driver_gpio esp_hal_wdt mbedtls)
if(NOT CONFIG_IDF_TARGET_ESP32C5 OR NOT CONFIG_APP_BUILD_TYPE_PURE_RAM_APP OR
   NOT CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_240 OR NOT CONFIG_ESP_CONSOLE_NONE OR NOT CONFIG_ESP_CONSOLE_SECONDARY_NONE)
    message(FATAL_ERROR "Direct DAP requires an ESP32-C5 pure RAM build, 240 MHz and exclusive USB serial")
endif()

# A separate local key for this build directory. Never use the production credentials.
set(key "${CMAKE_BINARY_DIR}/com.key")
if(NOT EXISTS "${key}")
    idf_build_get_property(python PYTHON)
    execute_process(COMMAND "${python}" -c "import secrets,sys; open(sys.argv[1], 'xb').write(secrets.token_bytes(32))"
                    "${key}" COMMAND_ERROR_IS_FATAL ANY)
endif()
file(SIZE "${key}" key_size)
if(NOT key_size EQUAL 32)
    message(FATAL_ERROR "Expected a 32-byte com.key in the local build directory")
endif()
target_add_binary_data(${COMPONENT_LIB} "${key}" BINARY)
