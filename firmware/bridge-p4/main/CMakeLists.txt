idf_component_register(SRCS "main.c" "bridge_frame.c" "bridge_link.c"
    INCLUDE_DIRS "." "../../../contracts/include"
    REQUIRES esp_tinyusb esp_driver_spi esp_driver_gpio freertos esp_timer)
target_compile_features(${COMPONENT_LIB} PRIVATE c_std_11)

if(DEFINED TB_BRIDGE_USB_PORT AND NOT TB_BRIDGE_USB_PORT STREQUAL "high")
    message(FATAL_ERROR "P4 business transport requires High-Speed USB; full-speed is reserved for programming and board debug")
endif()
