#pragma once

#include <windows.h>
#include <ks.h>
#include <ksproxy.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mferror.h>
#include <mfobjects.h>
#include <wrl/client.h>
#include <atomic>
#include <cstdint>
#include <mutex>
#include "SharedFrameBuffer.h"

namespace flipfaces {

// {9B3E5E72-4C1A-4D89-B2F1-7A6E3D9C1045}
static const CLSID CLSID_FlipFacesVirtualCamera = {
    0x9b3e5e72, 0x4c1a, 0x4d89, { 0xb2, 0xf1, 0x7a, 0x6e, 0x3d, 0x9c, 0x10, 0x45 }
};

static constexpr wchar_t kCameraFriendlyName[] = L"FlipFaces Camera";

class VirtualCameraSource;

class VirtualCameraStream final : public IMFMediaStream2 {
public:
    explicit VirtualCameraStream(VirtualCameraSource* parent);
    ~VirtualCameraStream();

    HRESULT Initialize();
    HRESULT Start(LONGLONG startTimeHns = 0);
    HRESULT Stop();
    HRESULT Shutdown();
    HRESULT GetAttributes(IMFAttributes** ppAttributes);

    // IUnknown
    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override;
    STDMETHODIMP_(ULONG) AddRef() override;
    STDMETHODIMP_(ULONG) Release() override;

    // IMFMediaEventGenerator
    STDMETHODIMP GetEvent(DWORD dwFlags, IMFMediaEvent** ppEvent) override;
    STDMETHODIMP BeginGetEvent(IMFAsyncCallback* pCallback, IUnknown* punkState) override;
    STDMETHODIMP EndGetEvent(IMFAsyncResult* pResult, IMFMediaEvent** ppEvent) override;
    STDMETHODIMP QueueEvent(MediaEventType met, REFGUID guidExtendedType, HRESULT hrStatus, const PROPVARIANT* pvValue) override;

    // IMFMediaStream
    STDMETHODIMP GetMediaSource(IMFMediaSource** ppMediaSource) override;
    STDMETHODIMP GetStreamDescriptor(IMFStreamDescriptor** ppDescriptor) override;
    STDMETHODIMP RequestSample(IUnknown* pToken) override;

    // IMFMediaStream2
    STDMETHODIMP SetStreamState(MF_STREAM_STATE value) override;
    STDMETHODIMP GetStreamState(MF_STREAM_STATE* value) override;

private:
    void EnsureSharedMemoryOpen();
    void FillIdleSlate(uint8_t* dstBgra, uint32_t stride);
    void FillIdleSlateNv12(uint8_t* dstNv12);
    void ConvertBgraToNv12(const uint8_t* srcBgra, uint8_t* dstNv12);
    HRESULT DeliverNextSample(IUnknown* pToken);

    std::atomic<ULONG> refCount_{1};
    VirtualCameraSource* parent_ = nullptr;
    std::mutex lock_;
    bool isRunning_ = false;
    bool isShutdown_ = false;
    bool isNv12_ = true;
    LONGLONG sampleTimeHns_ = 0;
    LONGLONG lastDeliverHns_ = 0;
    uint64_t lastDeliveredIndex_ = 0;

    HANDLE hMap_ = nullptr;
    const uint8_t* mappedView_ = nullptr;

    Microsoft::WRL::ComPtr<IMFMediaEventQueue> eventQueue_;
    Microsoft::WRL::ComPtr<IMFStreamDescriptor> streamDesc_;
    Microsoft::WRL::ComPtr<IMFAttributes> streamAttributes_;
};

class VirtualCameraSource final : public IMFMediaSourceEx, public IMFGetService, public IMFActivate, public IKsControl {
public:
    VirtualCameraSource();
    ~VirtualCameraSource();

    HRESULT Initialize();

    // IUnknown
    STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override;
    STDMETHODIMP_(ULONG) AddRef() override;
    STDMETHODIMP_(ULONG) Release() override;

    // IMFMediaEventGenerator
    STDMETHODIMP GetEvent(DWORD dwFlags, IMFMediaEvent** ppEvent) override;
    STDMETHODIMP BeginGetEvent(IMFAsyncCallback* pCallback, IUnknown* punkState) override;
    STDMETHODIMP EndGetEvent(IMFAsyncResult* pResult, IMFMediaEvent** ppEvent) override;
    STDMETHODIMP QueueEvent(MediaEventType met, REFGUID guidExtendedType, HRESULT hrStatus, const PROPVARIANT* pvValue) override;

    // IMFMediaSource
    STDMETHODIMP GetCharacteristics(DWORD* pdwCharacteristics) override;
    STDMETHODIMP CreatePresentationDescriptor(IMFPresentationDescriptor** ppPresentationDescriptor) override;
    STDMETHODIMP Start(IMFPresentationDescriptor* pPresentationDescriptor, const GUID* pguidTimeFormat, const PROPVARIANT* pvarStartPosition) override;
    STDMETHODIMP Stop() override;
    STDMETHODIMP Pause() override;
    STDMETHODIMP Shutdown() override;

    // IMFMediaSourceEx
    STDMETHODIMP GetSourceAttributes(IMFAttributes** ppAttributes) override;
    STDMETHODIMP GetStreamAttributes(DWORD dwStreamIdentifier, IMFAttributes** ppAttributes) override;
    STDMETHODIMP SetD3DManager(IUnknown* pManager) override;

    // IMFGetService
    STDMETHODIMP GetService(REFGUID guidService, REFIID riid, LPVOID* ppvObject) override;

    // IMFActivate
    STDMETHODIMP ActivateObject(REFIID riid, void** ppv) override;
    STDMETHODIMP ShutdownObject() override;
    STDMETHODIMP DetachObject() override;

    // IKsControl
    STDMETHODIMP KsProperty(PKSPROPERTY Property, ULONG PropertyLength, LPVOID PropertyData, ULONG DataLength, ULONG* BytesReturned) override;
    STDMETHODIMP KsMethod(PKSMETHOD Method, ULONG MethodLength, LPVOID MethodData, ULONG DataLength, ULONG* BytesReturned) override;
    STDMETHODIMP KsEvent(PKSEVENT Event, ULONG EventLength, LPVOID EventData, ULONG DataLength, ULONG* BytesReturned) override;

    // IMFAttributes (delegated to sourceAttributes_)
    STDMETHODIMP GetItem(REFGUID guidKey, PROPVARIANT* pValue) override { return sourceAttributes_->GetItem(guidKey, pValue); }
    STDMETHODIMP GetItemType(REFGUID guidKey, MF_ATTRIBUTE_TYPE* pType) override { return sourceAttributes_->GetItemType(guidKey, pType); }
    STDMETHODIMP CompareItem(REFGUID guidKey, REFPROPVARIANT Value, BOOL* pbResult) override { return sourceAttributes_->CompareItem(guidKey, Value, pbResult); }
    STDMETHODIMP Compare(IMFAttributes* pTheirs, MF_ATTRIBUTES_MATCH_TYPE MatchType, BOOL* pbResult) override { return sourceAttributes_->Compare(pTheirs, MatchType, pbResult); }
    STDMETHODIMP GetUINT32(REFGUID guidKey, UINT32* punValue) override { return sourceAttributes_->GetUINT32(guidKey, punValue); }
    STDMETHODIMP GetUINT64(REFGUID guidKey, UINT64* punValue) override { return sourceAttributes_->GetUINT64(guidKey, punValue); }
    STDMETHODIMP GetDouble(REFGUID guidKey, double* pfValue) override { return sourceAttributes_->GetDouble(guidKey, pfValue); }
    STDMETHODIMP GetGUID(REFGUID guidKey, GUID* pguidValue) override { return sourceAttributes_->GetGUID(guidKey, pguidValue); }
    STDMETHODIMP GetStringLength(REFGUID guidKey, UINT32* pcchLength) override { return sourceAttributes_->GetStringLength(guidKey, pcchLength); }
    STDMETHODIMP GetString(REFGUID guidKey, LPWSTR pwszValue, UINT32 cchBufSize, UINT32* pcchLength) override { return sourceAttributes_->GetString(guidKey, pwszValue, cchBufSize, pcchLength); }
    STDMETHODIMP GetAllocatedString(REFGUID guidKey, LPWSTR* ppwszValue, UINT32* pcchLength) override { return sourceAttributes_->GetAllocatedString(guidKey, ppwszValue, pcchLength); }
    STDMETHODIMP GetBlobSize(REFGUID guidKey, UINT32* pcbBlobSize) override { return sourceAttributes_->GetBlobSize(guidKey, pcbBlobSize); }
    STDMETHODIMP GetBlob(REFGUID guidKey, UINT8* pBuf, UINT32 cbBufSize, UINT32* pcbBlobSize) override { return sourceAttributes_->GetBlob(guidKey, pBuf, cbBufSize, pcbBlobSize); }
    STDMETHODIMP GetAllocatedBlob(REFGUID guidKey, UINT8** ppBuf, UINT32* pcbSize) override { return sourceAttributes_->GetAllocatedBlob(guidKey, ppBuf, pcbSize); }
    STDMETHODIMP GetUnknown(REFGUID guidKey, REFIID riid, LPVOID* ppv) override { return sourceAttributes_->GetUnknown(guidKey, riid, ppv); }
    STDMETHODIMP SetItem(REFGUID guidKey, REFPROPVARIANT Value) override { return sourceAttributes_->SetItem(guidKey, Value); }
    STDMETHODIMP DeleteItem(REFGUID guidKey) override { return sourceAttributes_->DeleteItem(guidKey); }
    STDMETHODIMP DeleteAllItems() override { return sourceAttributes_->DeleteAllItems(); }
    STDMETHODIMP SetUINT32(REFGUID guidKey, UINT32 unValue) override { return sourceAttributes_->SetUINT32(guidKey, unValue); }
    STDMETHODIMP SetUINT64(REFGUID guidKey, UINT64 unValue) override { return sourceAttributes_->SetUINT64(guidKey, unValue); }
    STDMETHODIMP SetDouble(REFGUID guidKey, double fValue) override { return sourceAttributes_->SetDouble(guidKey, fValue); }
    STDMETHODIMP SetGUID(REFGUID guidKey, REFGUID guidValue) override { return sourceAttributes_->SetGUID(guidKey, guidValue); }
    STDMETHODIMP SetString(REFGUID guidKey, LPCWSTR wszValue) override { return sourceAttributes_->SetString(guidKey, wszValue); }
    STDMETHODIMP SetBlob(REFGUID guidKey, const UINT8* pBuf, UINT32 cbBufSize) override { return sourceAttributes_->SetBlob(guidKey, pBuf, cbBufSize); }
    STDMETHODIMP SetUnknown(REFGUID guidKey, IUnknown* pUnknown) override { return sourceAttributes_->SetUnknown(guidKey, pUnknown); }
    STDMETHODIMP LockStore() override { return sourceAttributes_->LockStore(); }
    STDMETHODIMP UnlockStore() override { return sourceAttributes_->UnlockStore(); }
    STDMETHODIMP GetCount(UINT32* pcItems) override { return sourceAttributes_->GetCount(pcItems); }
    STDMETHODIMP GetItemByIndex(UINT32 unIndex, GUID* pguidKey, PROPVARIANT* pValue) override { return sourceAttributes_->GetItemByIndex(unIndex, pguidKey, pValue); }
    STDMETHODIMP CopyAllItems(IMFAttributes* pDest) override { return sourceAttributes_->CopyAllItems(pDest); }

private:
    std::atomic<ULONG> refCount_{1};
    std::mutex lock_;
    bool isShutdown_ = false;
    bool streamCreated_ = false;

    Microsoft::WRL::ComPtr<IMFMediaEventQueue> eventQueue_;
    Microsoft::WRL::ComPtr<IMFPresentationDescriptor> presentationDesc_;
    Microsoft::WRL::ComPtr<IMFAttributes> sourceAttributes_;
    Microsoft::WRL::ComPtr<VirtualCameraStream> stream_;
};

} // namespace flipfaces
