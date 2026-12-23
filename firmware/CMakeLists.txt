# The following lines of boilerplate have to be in your project's CMakeLists
# in this exact order for cmake to work correctly
cmake_minimum_required(VERSION 3.16)

# 常规 VS Code Build 固定生成 1.0.0 基线；独立测试构建可用 -D 'PROJECT_VER=1.0.1' 覆盖。
if(NOT DEFINED PROJECT_VER)
    set(PROJECT_VER "1.0.0")
endif()
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(Bluedroid_Connection)
