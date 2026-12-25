idf_component_register(SRCS "main.c" "bridge_frame.c" "bridge_link.c"
    INCLUDE_DIRS "." "../../../contracts/include"
    REQUIRES esp_tinyusb esp_driver_spi esp_driver_gpio esp_hw_support freertos esp_timer)
target_compile_features(${COMPONENT_LIB} PRIVATE c_std_11)
target_compile_definitions(${COMPONENT_LIB} PRIVATE TB_LINK_USE_ESP_ROM_CRC32)

if(TB_BRIDGE_NATIVE_DAP AND CONFIG_TINYUSB_VENDOR_COUNT EQUAL 1)
    target_sources(${COMPONENT_LIB} PRIVATE native_usb.c native_rpc.c)
elseif(TB_BRIDGE_NATIVE_DAP OR CONFIG_TINYUSB_VENDOR_COUNT)
    message(FATAL_ERROR "Native DAP requires one vendor interface. Check sdkconfig.native-dap and the selected build directory.")
endif()

if(DEFINED TB_BRIDGE_USB_PORT AND NOT TB_BRIDGE_USB_PORT STREQUAL "high")
    message(FATAL_ERROR "P4 business transport requires High-Speed USB; full-speed is reserved for programming and board debug")
endif()
