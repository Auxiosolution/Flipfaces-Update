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

    Microsoft::WRL::ComPtr<IMFMediaType> mediaType;
    hr = MFCreateMediaType(&mediaType);
    if (FAILED(hr)) return hr;

    mediaType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    mediaType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_RGB32);
    mediaType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    mediaType->SetUINT32(MF_MT_ALL_SAMPLES_INDEPENDENT, TRUE);
    mediaType->SetUINT32(MF_MT_DEFAULT_STRIDE, kFrameStride);
    MFSetAttributeSize(mediaType.Get(), MF_MT_FRAME_SIZE, kFrameWidth, kFrameHeight);
    MFSetAttributeRatio(mediaType.Get(), MF_MT_FRAME_RATE, 30, 1);
    MFSetAttributeRatio(mediaType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);

    IMFMediaType* types[1] = { mediaType.Get() };
    hr = MFCreateStreamDescriptor(0, 1, types, &streamDesc_);
    if (FAILED(hr)) return hr;

    streamDesc_->SetGUID(MF_DEVICESTREAM_STREAM_CATEGORY, kPinNameVideoCapture);
    streamDesc_->SetUINT32(MF_DEVICESTREAM_STREAM_ID, 0);

    Microsoft::WRL::ComPtr<IMFMediaTypeHandler> handler;
    hr = streamDesc_->GetMediaTypeHandler(&handler);
    if (FAILED(hr)) return hr;

    return handler->SetCurrentMediaType(mediaType.Get());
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
    EnsureSharedMemoryOpen();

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
    Microsoft::WRL::ComPtr<IMFMediaBuffer> buffer;
    HRESULT hr = MFCreateMemoryBuffer(kFramePayloadBytes, &buffer);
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
            std::memcpy(dst, mappedView_ + kFrameHeaderBytes, kFramePayloadBytes);
            lastDeliveredIndex_ = hdr->frameIndex;
            copiedLive = true;
        }
    }

    if (!copiedLive) {
        FillIdleSlate(dst, kFrameStride);
    }

    buffer->Unlock();
    buffer->SetCurrentLength(kFramePayloadBytes);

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
