cmake_minimum_required(VERSION 3.20)
project(FlipFacesCamera LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

add_library(FlipFacesCamera SHARED
    src/dllmain.cpp
    src/VirtualCameraSource.cpp
    src/VirtualCameraStream.cpp
    src/VirtualCamera.h
    src/SharedFrameBuffer.h
    FlipFacesCamera.def
)

target_include_directories(FlipFacesCamera PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/src"
    "${CMAKE_CURRENT_SOURCE_DIR}"
)

target_link_libraries(FlipFacesCamera PRIVATE
    mfplat
    mfuuid
    mfsensorgroup
    ole32
    oleaut32
    advapi32
)
