# Havit publish output and Blazor architecture

This description covers the publish output at:

```text
artifacts/local-runtime/local-havit-coreclr-no-workload-UYIF8R/publish/
```

This is a **standalone Blazor WebAssembly app**: the server delivers files,
while the browser runs .NET, your C# components, and their UI logic. This
particular publish uses a locally built .NET 12 CoreCLR runtime, in Release
mode, without app AOT/ReadyToRun compilation.

## 1. Publish root: deployment metadata

| Item | Purpose |
|---|---|
| `wwwroot/` | The actual browser application. This is the directory to serve with `serve -s`. |
| `web.config` | IIS hosting configuration: MIME types, rewriting requests into `wwwroot`, and SPA route fallback. Node's `serve` does not use it. |
| `Havit.Blazor.Documentation.staticwebassets.endpoints.json` | Asset-serving metadata: URLs, fingerprints, compression variants, caching headers, and integrity information for ASP.NET Core static-asset hosting. A generic static server does not consume it. |
| `Havit.Blazor.Documentation.runtimeconfig.json` | Generated .NET configuration, including `net12.0`, runtime version `12.0.0-dev`, globalization, and feature switches. Browser startup configuration is also embedded in the framework loader. |
| `dotnet.js` | A runtime loader artifact without this app's embedded resource configuration. It is not the loader referenced by this page; that lives under `wwwroot/_framework/`. |

There is no ASP.NET Core server executable here. Hosting this app does not
require running `dotnet SomeApp.dll`.

## 2. wwwroot: the web frontend

| Item | Architectural role |
|---|---|
| `index.html` | HTML shell containing the loading indicator and `<div id="app">`, where Blazor mounts the UI. |
| `main.<hash>.mjs` | This repo's custom startup script. Calls `Blazor.start()`, registers JS imports, and records benchmark timestamps. |
| `_framework/` | Blazor bootstrap code, the .NET runtime, and managed assemblies. |
| `_content/<library>/` | Static assets supplied by component libraries: JavaScript, CSS, and other resources. |
| `Havit.Blazor.Documentation.styles.css`, `*.bundle.scp.css` | Generated CSS-isolation styles from `.razor.css` files and component libraries. |
| `css/`, `images/`, `Pages/`, `Shared/`, `components/` | App static resources and supporting scripts, not separately executable Razor pages. |
| Bootstrap, ECharts, Prism scripts | JavaScript libraries for UI behavior, charts, and syntax highlighting. |

The `.razor` components themselves are compiled into the app assembly, rather
than shipped as `.razor` source files.

## 3. _framework: Blazor, .NET, and the application

| Files | Role |
|---|---|
| `blazor.webassembly.js` | Blazor's browser bootstrap and JavaScript-side integration: startup, browser events, rendering integration, and interop. |
| `dotnet.<hash>.js` | .NET runtime loader, with this app's embedded resource list and boot configuration. |
| `dotnet.runtime.<hash>.js` | Runtime-side JavaScript support, including managed/JavaScript interop. |
| `dotnet.native.<hash>.js` | Generated JavaScript glue supporting the native WebAssembly runtime. |
| `dotnet.native.<hash>.wasm` | The actual CoreCLR runtime compiled to WebAssembly, including runtime services such as execution and GC. |
| `System.Private.CoreLib.<hash>.wasm`, `System.*.wasm` | .NET's managed base libraries. |
| `Microsoft.AspNetCore.Components*.wasm`, `Microsoft.JSInterop*.wasm` | Managed Blazor framework and interop libraries. |
| `Havit.Blazor.Documentation.<hash>.wasm` | The compiled application: `Program`, Razor components, services, and application logic. |
| Other `Havit.*.wasm`, `SmartComponents.*.wasm` | Managed component-library dependencies. |
| `icudt.<hash>.dat` | ICU globalization data for culture-sensitive formatting, comparison, and related operations. |

**The `.wasm` extension does not mean every assembly was AOT-compiled.** Most
assembly-named files here contain managed IL/metadata packaged in **Webcil**,
a WebAssembly-compatible container. They remain managed assemblies executed
by .NET. `dotnet.native.*.wasm` is the native runtime itself.

This newer output embeds boot configuration into `_framework/dotnet.*.js`.
That is why there is no separate `blazor.boot.json` familiar from older Blazor
versions.

## 4. How startup fits together

```text
Browser requests index.html
  |
  +-- Loads CSS and supporting JavaScript
  |
  +-- Loads _framework/blazor.webassembly.js
  |     autostart="false"
  |
  +-- Runs main.<hash>.mjs
        |
        +-- Calls Blazor.start(configureRuntime: ...)
              |
              +-- Loads .NET loader and boot configuration
              +-- Downloads runtime, assemblies, and ICU data
              +-- Initializes CoreCLR
              +-- Runs Program.Main()
                    |
                    +-- Registers services
                    +-- Mounts App into "#app"
                    +-- App's Router selects a page and layout
                    +-- Blazor renders and handles interactions
```

In this repository, [Program.cs](../src/havit-bootstrap/Program.cs) registers
Havit services and mounts `App`;
[App.razor](../src/havit-bootstrap/App.razor) supplies the router and layout
selection. Component code runs in the browser, and Blazor's JavaScript
integration applies rendered changes to the DOM.

## 5. Hashes and compressed copies

Names such as `main.u7u29nmlro.mjs` contain **content fingerprints** for cache
invalidation. `index.html` references those names and includes an import map.

The `.br` and `.gz` files are precompressed alternatives. A suitably configured
server selects one using `Accept-Encoding` and responds with the matching
`Content-Encoding`; the browser does not need all three copies.

## 6. Startup API compatibility

For an error such as `dotnet.withDotnetReady is not a function`, the relevant
boundary is `main.*.mjs` calling the runtime builder supplied by `dotnet.*.js`.
App startup code and the selected runtime's JavaScript API must agree.
