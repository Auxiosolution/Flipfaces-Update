#include "VirtualCamera.h"
#include <sddl.h>
#include <cstring>
#include <new>

#pragma comment(lib, "advapi32.lib")

namespace flipfaces {

static constexpr LONGLONG kFrameDurationHns = 333333; // 30 fps (10,000,000 / 30)

// PINNAME_VIDEO_CAPTURE ({fb6c4281-0353-11d1-905f-0000c0cc16ba})
static constexpr GUID kPinNameVideoCapture = {
    0xfb6c4281, 0x0353, 0x11d1, { 0x90, 0x5f, 0x00, 0x00, 0xc0, 0xcc, 0x16, 0xba }
};

VirtualCameraStream::VirtualCameraStream(VirtualCameraSource* parent) : parent_(parent) {}
VirtualCameraStream::~VirtualCameraStream() { Shutdown(); }

HRESULT VirtualCameraStream::Initialize() {
    HRESULT hr = MFCreateEventQueue(&eventQueue_);
    if (FAILED(hr)) return hr;

    hr = MFCreateAttributes(&streamAttributes_, 2);
    if (FAILED(hr)) return hr;

    streamAttributes_->SetGUID(MF_DEVICESTREAM_STREAM_CATEGORY, kPinNameVideoCapture);
    streamAttributes_->SetUINT32(MF_DEVICESTREAM_STREAM_ID, 0);

    EnsureSharedMemoryOpen();

    Microsoft::WRL::ComPtr<IMFMediaType> nv12Type;
    hr = MFCreateMediaType(&nv12Type);
    if (FAILED(hr)) return hr;

    nv12Type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    nv12Type->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    nv12Type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    nv12Type->SetUINT32(MF_MT_ALL_SAMPLES_INDEPENDENT, TRUE);
    nv12Type->SetUINT32(MF_MT_DEFAULT_STRIDE, kFrameWidth);
    nv12Type->SetUINT32(MF_MT_SAMPLE_SIZE, kFrameWidth * kFrameHeight * 3 / 2);
    MFSetAttributeSize(nv12Type.Get(), MF_MT_FRAME_SIZE, kFrameWidth, kFrameHeight);
    MFSetAttributeRatio(nv12Type.Get(), MF_MT_FRAME_RATE, 30, 1);
    MFSetAttributeRatio(nv12Type.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);

    Microsoft::WRL::ComPtr<IMFMediaType> rgb32Type;
    hr = MFCreateMediaType(&rgb32Type);
    if (FAILED(hr)) return hr;

    rgb32Type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    rgb32Type->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_RGB32);
    rgb32Type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    rgb32Type->SetUINT32(MF_MT_ALL_SAMPLES_INDEPENDENT, TRUE);
    rgb32Type->SetUINT32(MF_MT_DEFAULT_STRIDE, kFrameStride);
    rgb32Type->SetUINT32(MF_MT_SAMPLE_SIZE, kFramePayloadBytes);
    MFSetAttributeSize(rgb32Type.Get(), MF_MT_FRAME_SIZE, kFrameWidth, kFrameHeight);
    MFSetAttributeRatio(rgb32Type.Get(), MF_MT_FRAME_RATE, 30, 1);
    MFSetAttributeRatio(rgb32Type.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);

    IMFMediaType* types[2] = { nv12Type.Get(), rgb32Type.Get() };
    hr = MFCreateStreamDescriptor(0, 2, types, &streamDesc_);
    if (FAILED(hr)) return hr;

    streamDesc_->SetGUID(MF_DEVICESTREAM_STREAM_CATEGORY, kPinNameVideoCapture);
    streamDesc_->SetUINT32(MF_DEVICESTREAM_STREAM_ID, 0);

    Microsoft::WRL::ComPtr<IMFMediaTypeHandler> handler;
    hr = streamDesc_->GetMediaTypeHandler(&handler);
    if (FAILED(hr)) return hr;

    isNv12_ = true;
    return handler->SetCurrentMediaType(nv12Type.Get());
}

STDMETHODIMP VirtualCameraStream::QueryInterface(REFIID riid, void** ppv) {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IMFMediaEventGenerator || riid == IID_IMFMediaStream || riid == IID_IMFMediaStream2) {
        *ppv = static_cast<IMFMediaStream2*>(this);
        AddRef();
        return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
}

STDMETHODIMP_(ULONG) VirtualCameraStream::AddRef() { return ++refCount_; }
STDMETHODIMP_(ULONG) VirtualCameraStream::Release() {
    ULONG count = --refCount_;
    if (count == 0) delete this;
    return count;
}

STDMETHODIMP VirtualCameraStream::GetEvent(DWORD dwFlags, IMFMediaEvent** ppEvent) {
    return eventQueue_ ? eventQueue_->GetEvent(dwFlags, ppEvent) : MF_E_SHUTDOWN;
}
STDMETHODIMP VirtualCameraStream::BeginGetEvent(IMFAsyncCallback* pCallback, IUnknown* punkState) {
    return eventQueue_ ? eventQueue_->BeginGetEvent(pCallback, punkState) : MF_E_SHUTDOWN;
}
STDMETHODIMP VirtualCameraStream::EndGetEvent(IMFAsyncResult* pResult, IMFMediaEvent** ppEvent) {
    return eventQueue_ ? eventQueue_->EndGetEvent(pResult, ppEvent) : MF_E_SHUTDOWN;
}
STDMETHODIMP VirtualCameraStream::QueueEvent(MediaEventType met, REFGUID guidExtendedType, HRESULT hrStatus, const PROPVARIANT* pvValue) {
    return eventQueue_ ? eventQueue_->QueueEventParamVar(met, guidExtendedType, hrStatus, pvValue) : MF_E_SHUTDOWN;
}

STDMETHODIMP VirtualCameraStream::GetMediaSource(IMFMediaSource** ppMediaSource) {
    if (!ppMediaSource) return E_POINTER;
    if (!parent_) return MF_E_SHUTDOWN;
    *ppMediaSource = parent_;
    (*ppMediaSource)->AddRef();
    return S_OK;
}

HRESULT VirtualCameraStream::GetStreamDescriptor(IMFStreamDescriptor** ppDescriptor) {
    if (!ppDescriptor) return E_POINTER;
    *ppDescriptor = streamDesc_.Get();
    (*ppDescriptor)->AddRef();
    return S_OK;
}

HRESULT VirtualCameraStream::GetAttributes(IMFAttributes** ppAttributes) {
    if (!ppAttributes) return E_POINTER;
    *ppAttributes = streamAttributes_.Get();
    (*ppAttributes)->AddRef();
    return S_OK;
}

HRESULT VirtualCameraStream::Start(LONGLONG startTimeHns) {
    std::lock_guard<std::mutex> guard(lock_);
    if (isShutdown_) return MF_E_SHUTDOWN;
    isRunning_ = true;
    sampleTimeHns_ = (startTimeHns > 0) ? startTimeHns : MFGetSystemTime();
    lastDeliverHns_ = 0;
    EnsureSharedMemoryOpen();

    if (streamDesc_) {
        Microsoft::WRL::ComPtr<IMFMediaTypeHandler> handler;
        if (SUCCEEDED(streamDesc_->GetMediaTypeHandler(&handler)) && handler) {
            Microsoft::WRL::ComPtr<IMFMediaType> curType;
            GUID subtype = GUID_NULL;
            if (SUCCEEDED(handler->GetCurrentMediaType(&curType)) && curType &&
                SUCCEEDED(curType->GetGUID(MF_MT_SUBTYPE, &subtype))) {
                isNv12_ = (subtype == MFVideoFormat_NV12);
            }
        }
    }

    PROPVARIANT varTime;
    PropVariantInit(&varTime);
    varTime.vt = VT_I8;
    varTime.hVal.QuadPart = sampleTimeHns_;
    HRESULT hr = QueueEvent(MEStreamStarted, GUID_NULL, S_OK, &varTime);
    PropVariantClear(&varTime);
    return hr;
}

HRESULT VirtualCameraStream::Stop() {
    std::lock_guard<std::mutex> guard(lock_);
    if (isShutdown_) return MF_E_SHUTDOWN;
    isRunning_ = false;
    return QueueEvent(MEStreamStopped, GUID_NULL, S_OK, nullptr);
}

HRESULT VirtualCameraStream::Shutdown() {
    std::lock_guard<std::mutex> guard(lock_);
    if (isShutdown_) return S_OK;
    isShutdown_ = true;
    isRunning_ = false;
    parent_ = nullptr;
    if (mappedView_) {
        UnmapViewOfFile(mappedView_);
        mappedView_ = nullptr;
    }
    if (hMap_) {
        CloseHandle(hMap_);
        hMap_ = nullptr;
    }
    if (eventQueue_) eventQueue_->Shutdown();
    return S_OK;
}

void VirtualCameraStream::EnsureSharedMemoryOpen() {
    if (mappedView_) return;

    hMap_ = OpenFileMappingW(FILE_MAP_READ, FALSE, kSharedMemName);
    if (!hMap_) {
        // FrameServer runs as LOCAL SERVICE (System integrity); explicit Medium integrity
        // label (ML;;NW;;;ME) allows the standard-user Electron app to open for write.
        SECURITY_ATTRIBUTES sa = {};
        sa.nLength = sizeof(sa);
        sa.bInheritHandle = FALSE;
        const BOOL hasSd =
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                L"D:(A;;GRGW;;;WD)S:(ML;;NW;;;ME)", SDDL_REVISION_1, &sa.lpSecurityDescriptor, nullptr) ||
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                L"D:(A;;GRGW;;;WD)", SDDL_REVISION_1, &sa.lpSecurityDescriptor, nullptr);
        if (hasSd) {
            hMap_ = CreateFileMappingW(
                INVALID_HANDLE_VALUE, &sa, PAGE_READWRITE, 0, kSharedMemTotalBytes, kSharedMemName
            );
            LocalFree(sa.lpSecurityDescriptor);
        }
    }
    if (!hMap_) {
        hMap_ = OpenFileMappingW(FILE_MAP_READ, FALSE, kLocalSharedMemName);
        if (!hMap_) {
            hMap_ = CreateFileMappingW(
                INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0, kSharedMemTotalBytes, kLocalSharedMemName
            );
        }
    }

    if (hMap_) {
        mappedView_ = static_cast<const uint8_t*>(
            MapViewOfFile(hMap_, FILE_MAP_READ, 0, 0, kSharedMemTotalBytes)
        );
        if (!mappedView_) {
            CloseHandle(hMap_);
            hMap_ = nullptr;
        }
    }
}

void VirtualCameraStream::FillIdleSlate(uint8_t* dstBgra, uint32_t stride) {
    for (uint32_t y = 0; y < kFrameHeight; ++y) {
        uint32_t* row = reinterpret_cast<uint32_t*>(dstBgra + y * stride);
        const bool isBar = (y >= kFrameHeight / 2 - 3 && y <= kFrameHeight / 2 + 3);
        for (uint32_t x = 0; x < kFrameWidth; ++x) {
            if (isBar && x >= kFrameWidth / 2 - 120 && x <= kFrameWidth / 2 + 120) {
                row[x] = 0xFF48B2B0;
            } else {
                row[x] = 0xFF0F172A;
            }
        }
    }
}

void VirtualCameraStream::FillIdleSlateNv12(uint8_t* dstNv12) {
    const uint32_t ySize = kFrameWidth * kFrameHeight;
    uint8_t* yPlane = dstNv12;
    uint8_t* uvPlane = dstNv12 + ySize;

    std::memset(yPlane, 23, ySize);
    for (uint32_t i = 0; i < ySize / 2; i += 2) {
        uvPlane[i] = 139;
        uvPlane[i + 1] = 123;
    }

    const uint32_t barYStart = kFrameHeight / 2 - 3;
    const uint32_t barYEnd = kFrameHeight / 2 + 3;
    const uint32_t barXStart = kFrameWidth / 2 - 120;
    const uint32_t barXEnd = kFrameWidth / 2 + 120;

    for (uint32_t y = barYStart; y <= barYEnd; ++y) {
        std::memset(yPlane + y * kFrameWidth + barXStart, 143, barXEnd - barXStart + 1);
        if ((y & 1) == 0) {
            uint8_t* uvRow = uvPlane + (y / 2) * kFrameWidth;
            for (uint32_t x = barXStart; x <= barXEnd; x += 2) {
                uvRow[x] = 137;
                uvRow[x + 1] = 87;
            }
        }
    }
}

static inline uint8_t ClampByte(int v) {
    return static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v));
}

void VirtualCameraStream::ConvertBgraToNv12(const uint8_t* srcBgra, uint8_t* dstNv12) {
    uint8_t* yPlane = dstNv12;
    uint8_t* uvPlane = dstNv12 + kFrameWidth * kFrameHeight;

    for (uint32_t y = 0; y < kFrameHeight; y += 2) {
        const uint8_t* srcRow0 = srcBgra + y * kFrameStride;
        const uint8_t* srcRow1 = srcRow0 + kFrameStride;
        uint8_t* yRow0 = yPlane + y * kFrameWidth;
        uint8_t* yRow1 = yRow0 + kFrameWidth;
        uint8_t* uvRow = uvPlane + (y / 2) * kFrameWidth;

        for (uint32_t x = 0; x < kFrameWidth; x += 2) {
            const uint8_t* p00 = srcRow0 + x * 4;
            const uint8_t* p01 = p00 + 4;
            const uint8_t* p10 = srcRow1 + x * 4;
            const uint8_t* p11 = p10 + 4;

            const int b00 = p00[0], g00 = p00[1], r00 = p00[2];
            const int b01 = p01[0], g01 = p01[1], r01 = p01[2];
            const int b10 = p10[0], g10 = p10[1], r10 = p10[2];
            const int b11 = p11[0], g11 = p11[1], r11 = p11[2];

            yRow0[x]     = ClampByte(((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16);
            yRow0[x + 1] = ClampByte(((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16);
            yRow1[x]     = ClampByte(((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16);
            yRow1[x + 1] = ClampByte(((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16);

            const int r = (r00 + r01 + r10 + r11) >> 2;
            const int g = (g00 + g01 + g10 + g11) >> 2;
            const int b = (b00 + b01 + b10 + b11) >> 2;
            uvRow[x]     = ClampByte(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
            uvRow[x + 1] = ClampByte(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
        }
    }
}

STDMETHODIMP VirtualCameraStream::RequestSample(IUnknown* pToken) {
    std::lock_guard<std::mutex> guard(lock_);
    if (isShutdown_) return MF_E_SHUTDOWN;
    if (!isRunning_) return MF_E_INVALIDREQUEST;
    return DeliverNextSample(pToken);
}

STDMETHODIMP VirtualCameraStream::SetStreamState(MF_STREAM_STATE value) {
    if (value == MF_STREAM_STATE_RUNNING) return Start(MFGetSystemTime());
    if (value == MF_STREAM_STATE_STOPPED) return Stop();
    if (value == MF_STREAM_STATE_PAUSED) return MF_E_INVALID_STATE_TRANSITION;
    return E_INVALIDARG;
}

STDMETHODIMP VirtualCameraStream::GetStreamState(MF_STREAM_STATE* value) {
    if (!value) return E_POINTER;
    std::lock_guard<std::mutex> guard(lock_);
    if (isShutdown_) return MF_E_SHUTDOWN;
    *value = isRunning_ ? MF_STREAM_STATE_RUNNING : MF_STREAM_STATE_STOPPED;
    return S_OK;
}

HRESULT VirtualCameraStream::DeliverNextSample(IUnknown* pToken) {
    // Pace live frame delivery at ~30 fps so pull-mode consumers don't spin at 100% CPU.
    if (lastDeliverHns_ > 0) {
        const LONGLONG now = MFGetSystemTime();
        const LONGLONG elapsedHns = now - lastDeliverHns_;
        if (elapsedHns >= 0 && elapsedHns < kFrameDurationHns) {
            const DWORD sleepMs = static_cast<DWORD>((kFrameDurationHns - elapsedHns) / 10000);
            if (sleepMs > 0) {
                Sleep(sleepMs);
            }
        }
    }
    lastDeliverHns_ = MFGetSystemTime();

    const uint32_t outBytes = isNv12_ ? (kFrameWidth * kFrameHeight * 3 / 2) : kFramePayloadBytes;
    Microsoft::WRL::ComPtr<IMFMediaBuffer> buffer;
    HRESULT hr = MFCreateMemoryBuffer(outBytes, &buffer);
    if (FAILED(hr)) return hr;

    BYTE* dst = nullptr;
    hr = buffer->Lock(&dst, nullptr, nullptr);
    if (FAILED(hr)) return hr;

    EnsureSharedMemoryOpen();
    bool copiedLive = false;

    if (mappedView_) {
        const auto* hdr = reinterpret_cast<const SharedFrameHeader*>(mappedView_);
        if (hdr->magic == kFrameMagic && hdr->version == kFrameVersion &&
            hdr->state == 1 && hdr->width == kFrameWidth && hdr->height == kFrameHeight &&
            hdr->stride == kFrameStride) {
            const uint8_t* srcBgra = mappedView_ + kFrameHeaderBytes;
            if (isNv12_) {
                ConvertBgraToNv12(srcBgra, dst);
            } else {
                std::memcpy(dst, srcBgra, kFramePayloadBytes);
            }
            lastDeliveredIndex_ = hdr->frameIndex;
            copiedLive = true;
        }
    }

    if (!copiedLive) {
        if (isNv12_) {
            FillIdleSlateNv12(dst);
        } else {
            FillIdleSlate(dst, kFrameStride);
        }
    }

    buffer->Unlock();
    buffer->SetCurrentLength(outBytes);

    Microsoft::WRL::ComPtr<IMFSample> sample;
    hr = MFCreateSample(&sample);
    if (FAILED(hr)) return hr;

    const LONGLONG nowHns = MFGetSystemTime();
    if (nowHns > sampleTimeHns_) {
        sampleTimeHns_ = nowHns;
    }
    sample->AddBuffer(buffer.Get());
    sample->SetSampleTime(sampleTimeHns_);
    sample->SetSampleDuration(kFrameDurationHns);
    sampleTimeHns_ += kFrameDurationHns;

    if (pToken) {
        sample->SetUnknown(MFSampleExtension_Token, pToken);
    }

    return eventQueue_->QueueEventParamUnk(MEMediaSample, GUID_NULL, S_OK, sample.Get());
}

} // namespace flipfaces
