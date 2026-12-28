#pragma once

#include <cstdint>

namespace flipfaces {

static constexpr wchar_t kSharedMemName[]      = L"Global\\FlipFacesVirtualCamFrame";
static constexpr wchar_t kLocalSharedMemName[] = L"Local\\FlipFacesVirtualCamFrame";

static constexpr uint32_t kFrameMagic        = 0x4646434D; // "FFCM"
static constexpr uint32_t kFrameVersion      = 1;
static constexpr uint32_t kFrameWidth        = 1280;
static constexpr uint32_t kFrameHeight       = 720;
static constexpr uint32_t kFrameStride       = kFrameWidth * 4;
static constexpr uint32_t kFramePayloadBytes = kFrameStride * kFrameHeight;
static constexpr uint32_t kFrameHeaderBytes  = 64;
static constexpr uint32_t kSharedMemTotalBytes = kFrameHeaderBytes + kFramePayloadBytes;

#pragma pack(push, 1)
struct SharedFrameHeader {
    uint32_t magic;
    uint32_t version;
    uint32_t state;      // 0 = idle, 1 = live
    uint32_t width;
    uint32_t height;
    uint32_t stride;
    uint64_t frameIndex;
    uint64_t timestampHns;
    uint8_t  reserved[24];
};
#pragma pack(pop)

} // namespace flipfaces
