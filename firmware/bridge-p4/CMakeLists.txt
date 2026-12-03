cmake_minimum_required(VERSION 3.22)
file(STRINGS ../../VERSION PROJECT_VER LIMIT_COUNT 1)

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
idf_build_set_property(MINIMAL_BUILD ON)
project(tetherbench_bridge_p4)
