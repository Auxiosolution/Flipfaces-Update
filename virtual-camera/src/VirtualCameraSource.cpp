#include "VirtualCamera.h"
#include <new>

namespace flipfaces {

VirtualCameraSource::VirtualCameraSource() = default;
VirtualCameraSource::~VirtualCameraSource() { Shutdown(); }

HRESULT VirtualCameraSource::Initialize() {
    HRESULT hr = MFCreateEventQueue(&eventQueue_);
    if (FAILED(hr)) return hr;

    hr = MFCreateAttributes(&sourceAttributes_, 2);
    if (FAILED(hr)) return hr;

    stream_.Attach(new (std::nothrow) VirtualCameraStream(this));
    if (!stream_) return E_OUTOFMEMORY;

    hr = stream_->Initialize();
    if (FAILED(hr)) return hr;

    Microsoft::WRL::ComPtr<IMFStreamDescriptor> sd;
    hr = stream_->GetStreamDescriptor(&sd);
    if (FAILED(hr)) return hr;

    IMFStreamDescriptor* streams[1] = { sd.Get() };
    hr = MFCreatePresentationDescriptor(1, streams, &presentationDesc_);
    if (FAILED(hr)) return hr;

    return presentationDesc_->SelectStream(0);
}

STDMETHODIMP VirtualCameraSource::QueryInterface(REFIID riid, void** ppv) {
    if (!ppv) return E_POINTER;

    if (riid == IID_IUnknown ||
        riid == IID_IMFMediaEventGenerator ||
        riid == IID_IMFMediaSource ||
        riid == IID_IMFMediaSourceEx) {
        *ppv = static_cast<IMFMediaSourceEx*>(this);
        AddRef();
        return S_OK;
    }

    if (riid == IID_IMFGetService) {
        *ppv = static_cast<IMFGetService*>(this);
        AddRef();
        return S_OK;
    }

    if (riid == IID_IMFAttributes || riid == IID_IMFActivate) {
        *ppv = static_cast<IMFActivate*>(this);
        AddRef();
        return S_OK;
    }

    if (riid == __uuidof(IKsControl)) {
        *ppv = static_cast<IKsControl*>(this);
        AddRef();
        return S_OK;
    }

    *ppv = nullptr;
    return E_NOINTERFACE;
}

STDMETHODIMP_(ULONG) VirtualCameraSource::AddRef() { return ++refCount_; }
STDMETHODIMP_(ULONG) VirtualCameraSource::Release() {
    ULONG count = --refCount_;
    if (count == 0) delete this;
    return count;
}

STDMETHODIMP VirtualCameraSource::GetEvent(DWORD dwFlags, IMFMediaEvent** ppEvent) {
    return eventQueue_ ? eventQueue_->GetEvent(dwFlags, ppEvent) : MF_E_SHUTDOWN;
}
STDMETHODIMP VirtualCameraSource::BeginGetEvent(IMFAsyncCallback* pCallback, IUnknown* punkState) {
    return eventQueue_ ? eventQueue_->BeginGetEvent(pCallback, punkState) : MF_E_SHUTDOWN;
}
STDMETHODIMP VirtualCameraSource::EndGetEvent(IMFAsyncResult* pResult, IMFMediaEvent** ppEvent) {
    return eventQueue_ ? eventQueue_->EndGetEvent(pResult, ppEvent) : MF_E_SHUTDOWN;
}
STDMETHODIMP VirtualCameraSource::QueueEvent(MediaEventType met, REFGUID guidExtendedType, HRESULT hrStatus, const PROPVARIANT* pvValue) {
    return eventQueue_ ? eventQueue_->QueueEventParamVar(met, guidExtendedType, hrStatus, pvValue) : MF_E_SHUTDOWN;
}

STDMETHODIMP VirtualCameraSource::GetCharacteristics(DWORD* pdwCharacteristics) {
    if (!pdwCharacteristics) return E_POINTER;
    *pdwCharacteristics = MFMEDIASOURCE_IS_LIVE;
    return S_OK;
}

STDMETHODIMP VirtualCameraSource::CreatePresentationDescriptor(IMFPresentationDescriptor** ppPresentationDescriptor) {
    if (!ppPresentationDescriptor) return E_POINTER;
    std::lock_guard<std::mutex> guard(lock_);
    if (isShutdown_) return MF_E_SHUTDOWN;
    return presentationDesc_->Clone(ppPresentationDescriptor);
}

STDMETHODIMP VirtualCameraSource::Start(IMFPresentationDescriptor* pPresentationDescriptor, const GUID* pguidTimeFormat, const PROPVARIANT* pvarStartPosition) {
    if (!pPresentationDescriptor || !pvarStartPosition) return E_INVALIDARG;
    if (pguidTimeFormat && *pguidTimeFormat != GUID_NULL) return MF_E_UNSUPPORTED_TIME_FORMAT;

    std::lock_guard<std::mutex> guard(lock_);
    if (isShutdown_) return MF_E_SHUTDOWN;

    BOOL selected = FALSE;
    Microsoft::WRL::ComPtr<IMFStreamDescriptor> sd;
    HRESULT hr = pPresentationDescriptor->GetStreamDescriptorByIndex(0, &selected, &sd);
    if (FAILED(hr)) return hr;

    const LONGLONG startTimeHns = MFGetSystemTime();

    PROPVARIANT varTime;
    PropVariantInit(&varTime);
    varTime.vt = VT_I8;
    varTime.hVal.QuadPart = startTimeHns;

    hr = QueueEvent(MESourceStarted, GUID_NULL, S_OK, &varTime);
    PropVariantClear(&varTime);
    if (FAILED(hr)) return hr;

    if (!selected) {
        return S_OK;
    }

    Microsoft::WRL::ComPtr<IUnknown> unkStream;
    stream_.As(&unkStream);

    PROPVARIANT varStream;
    PropVariantInit(&varStream);
    varStream.vt = VT_UNKNOWN;
    varStream.punkVal = unkStream.Get();
    varStream.punkVal->AddRef();

    const MediaEventType streamEvent = streamCreated_ ? MEUpdatedStream : MENewStream;
    hr = eventQueue_->QueueEventParamVar(streamEvent, GUID_NULL, S_OK, &varStream);
    PropVariantClear(&varStream);
    if (FAILED(hr)) return hr;

    streamCreated_ = true;
    return stream_->Start(startTimeHns);
}

STDMETHODIMP VirtualCameraSource::Stop() {
    std::lock_guard<std::mutex> guard(lock_);
    if (isShutdown_) return MF_E_SHUTDOWN;
    stream_->Stop();
    return QueueEvent(MESourceStopped, GUID_NULL, S_OK, nullptr);
}

STDMETHODIMP VirtualCameraSource::Pause() {
    return MF_E_INVALID_STATE_TRANSITION;
}

STDMETHODIMP VirtualCameraSource::Shutdown() {
    std::lock_guard<std::mutex> guard(lock_);
    if (isShutdown_) return S_OK;
    isShutdown_ = true;
    if (stream_) stream_->Shutdown();
    if (eventQueue_) eventQueue_->Shutdown();
    return S_OK;
}

STDMETHODIMP VirtualCameraSource::GetSourceAttributes(IMFAttributes** ppAttributes) {
    if (!ppAttributes) return E_POINTER;
    *ppAttributes = sourceAttributes_.Get();
    (*ppAttributes)->AddRef();
    return S_OK;
}

STDMETHODIMP VirtualCameraSource::GetStreamAttributes(DWORD dwStreamIdentifier, IMFAttributes** ppAttributes) {
    if (dwStreamIdentifier != 0) return MF_E_INVALIDSTREAMNUMBER;
    return stream_->GetAttributes(ppAttributes);
}

STDMETHODIMP VirtualCameraSource::SetD3DManager(IUnknown*) {
    return S_OK;
}

STDMETHODIMP VirtualCameraSource::GetService(REFGUID guidService, REFIID riid, LPVOID* ppvObject) {
    if (!ppvObject) return E_POINTER;
    *ppvObject = nullptr;
    return MF_E_UNSUPPORTED_SERVICE;
}

STDMETHODIMP VirtualCameraSource::ActivateObject(REFIID riid, void** ppv) {
    std::lock_guard<std::mutex> guard(lock_);
    if (isShutdown_) return MF_E_SHUTDOWN;
    return QueryInterface(riid, ppv);
}

STDMETHODIMP VirtualCameraSource::ShutdownObject() {
    return Shutdown();
}

STDMETHODIMP VirtualCameraSource::DetachObject() {
    return S_OK;
}

STDMETHODIMP VirtualCameraSource::KsProperty(PKSPROPERTY Property, ULONG PropertyLength, LPVOID, ULONG, ULONG* BytesReturned) {
    if (BytesReturned) *BytesReturned = 0;
    if (!Property || PropertyLength < sizeof(KSPROPERTY)) return E_INVALIDARG;
    return HRESULT_FROM_WIN32(ERROR_SET_NOT_FOUND);
}

STDMETHODIMP VirtualCameraSource::KsMethod(PKSMETHOD, ULONG, LPVOID, ULONG, ULONG* BytesReturned) {
    if (BytesReturned) *BytesReturned = 0;
    return E_NOTIMPL;
}

STDMETHODIMP VirtualCameraSource::KsEvent(PKSEVENT, ULONG, LPVOID, ULONG, ULONG* BytesReturned) {
    if (BytesReturned) *BytesReturned = 0;
    return E_NOTIMPL;
}

} // namespace flipfaces
