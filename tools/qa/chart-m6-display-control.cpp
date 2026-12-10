// Standalone positive control for qualifying a hosted Windows display.
// No chart timings are measured by this program.
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wrl/client.h>
#include <cstdio>
#include <map>
#include <set>
#include <vector>

using Microsoft::WRL::ComPtr;

static void check(HRESULT hr, const char* operation) {
    std::printf("%s HRESULT=0x%08lX\n", operation, hr);
    if (FAILED(hr)) throw hr;
}

static void describeDisplay() {
    DWORD session = 0;
    ProcessIdToSessionId(GetCurrentProcessId(), &session);
    std::printf("session=%lu activeConsole=%lu\n", session, WTSGetActiveConsoleSessionId());
    UINT32 paths = 0, modes = 0;
    LONG error = GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &paths, &modes);
    std::printf("GetDisplayConfigBufferSizes=%ld paths=%u modes=%u\n", error, paths, modes);
    if (error || !paths) return;
    std::vector<DISPLAYCONFIG_PATH_INFO> pathInfo(paths);
    std::vector<DISPLAYCONFIG_MODE_INFO> modeInfo(modes);
    error = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &paths, pathInfo.data(), &modes, modeInfo.data(), nullptr);
    std::printf("QueryDisplayConfig=%ld\n", error);
    if (error) return;
    for (UINT32 i = 0; i < paths; ++i) {
        const auto& target = pathInfo[i].targetInfo;
        std::printf("active target=%u available=%d technology=%d frequency=%u/%u\n",
            target.id, target.targetAvailable, target.outputTechnology,
            target.refreshRate.Numerator, target.refreshRate.Denominator);
    }
}

int main() {
    describeDisplay();
    const auto window = CreateWindowExW(0, L"STATIC", L"DXGI display control",
        WS_VISIBLE | WS_OVERLAPPEDWINDOW, 32, 32, 640, 480, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    if (!window) return 1;
    SetForegroundWindow(window);
    try {
        ComPtr<ID3D11Device> device;
        ComPtr<ID3D11DeviceContext> context;
        HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, nullptr, 0,
            D3D11_SDK_VERSION, &device, nullptr, &context);
        std::printf("D3D11CreateDevice(default) HRESULT=0x%08lX\n", hr);
        if (FAILED(hr)) {
            check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, 0, nullptr, 0,
                D3D11_SDK_VERSION, &device, nullptr, &context), "D3D11CreateDevice(WARP)");
        }
        ComPtr<IDXGIDevice> dxgi;
        ComPtr<IDXGIAdapter> adapter;
        ComPtr<IDXGIFactory2> factory;
        check(device.As(&dxgi), "IDXGIDevice");
        check(dxgi->GetAdapter(&adapter), "GetAdapter");
        DXGI_ADAPTER_DESC hardware{};
        check(adapter->GetDesc(&hardware), "GetDesc");
        std::printf("DXGI adapter=%ls\n", hardware.Description);
        check(adapter->GetParent(IID_PPV_ARGS(&factory)), "IDXGIFactory2");
        DXGI_SWAP_CHAIN_DESC1 desc{};
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.SampleDesc.Count = 1;
        desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        desc.BufferCount = 2;
        desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
        ComPtr<IDXGISwapChain1> swap;
        check(factory->CreateSwapChainForHwnd(device.Get(), window, &desc, nullptr, nullptr, &swap), "CreateSwapChainForHwnd");
        ComPtr<ID3D11Texture2D> buffer;
        ComPtr<ID3D11RenderTargetView> view;
        check(swap->GetBuffer(0, IID_PPV_ARGS(&buffer)), "GetBuffer");
        check(device->CreateRenderTargetView(buffer.Get(), nullptr, &view), "CreateRenderTargetView");
        std::map<HRESULT, int> presents, stats;
        std::set<UINT> displayed;
        int iterations = 0;
        auto start = GetTickCount64();
        while (GetTickCount64() - start < 6500) {
            MSG message;
            while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) DispatchMessageW(&message);
            const float phase = (iterations++ % 64) / 63.0f;
            const float color[] = {phase, 0.4f, 1.0f - phase, 1};
            context->ClearRenderTargetView(view.Get(), color);
            ++presents[swap->Present(1, 0)];
            DXGI_FRAME_STATISTICS frame{};
            hr = swap->GetFrameStatistics(&frame);
            ++stats[hr];
            if (hr == S_OK && frame.SyncQPCTime.QuadPart > 0 && frame.PresentCount > 0)
                displayed.insert(frame.PresentCount);
            Sleep(4);
        }
        std::printf("foreground=%d distinctDisplayCountsWithQPC=%zu\n", GetForegroundWindow() == window, displayed.size());
        for (const auto& it : presents) std::printf("Present HRESULT=0x%08lX count=%d\n", it.first, it.second);
        for (const auto& it : stats) std::printf("GetFrameStatistics HRESULT=0x%08lX count=%d\n", it.first, it.second);
    } catch (HRESULT) { return 2; }
    DestroyWindow(window);
}
