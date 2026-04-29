# Chromelike Browser

Chromelike Browser is a Chrome-like development browser inside VS Code. It opens localhost apps with a familiar browser toolbar, bookmark folders, auto-reload, a local proxy for iframe-blocked pages, and lightweight DevTools panels for console, network, DOM, and cookie inspection.

Publisher: Gangyeol Kim

## Requirements

- Node.js 20 or newer is recommended.
- VS Code 1.90 or newer is required by the extension manifest.
- Dependencies are installed with npm.

## Development

Install dependencies:

```sh
npm install
```

Compile TypeScript into `out/`:

```sh
npm run compile
```

`npm run build` is an alias for the compile step:

```sh
npm run build
```

Package the extension as a VSIX:

```sh
npm run package
```

The VSIX is written to `dist/`:

```text
dist/chromelike-browser-<version>.vsix
```

Install the locally built VSIX into VS Code:

```sh
code --install-extension dist/chromelike-browser-<version>.vsix --force
```

Useful verification commands:

```sh
npm run compile
unzip -t dist/chromelike-browser-<version>.vsix
code --list-extensions --show-versions | rg 'gangyeol-kim\.chromelike-browser'
```

## Project Structure

- `src/extension.ts`: extension host code, local proxy, WebView HTML, and injected browser bridge.
- `media/`: Activity Bar and extension icons.
- `out/`: compiled JavaScript output.
- `dist/`: packaged VSIX output from `npm run package`.
- `.vscodeignore`: files excluded from the VSIX package.
- `.gitignore`: local dependencies, compiled output, and packaged artifacts excluded from git.

## Usage

1. Install the VSIX.
2. Click the Chromelike Browser Activity Bar icon, or run `Chromelike Browser: Open` from the Command Palette.
3. Use the toolbar for address entry, back, forward, reload, home, and DevTools.
4. Use the bookmarks bar under the address bar to save frequent pages, create folders with the built-in dialog, and open saved pages quickly.
5. Toggle the toolbar `DevTools` button to inspect diagnostics, network requests, DOM elements, and cookies in the docked side panel.

The target URL can be changed with the `localhostBrowser.url` setting. The setting prefix remains `localhostBrowser.*` for compatibility with earlier builds.

## Local proxy

Localhost pages are opened through a VS Code-managed loopback proxy by default. This removes `X-Frame-Options` and `Content-Security-Policy: frame-ancestors` from local development responses so pages that reject iframes can still render inside Chromelike Browser.

The injected bridge also rewrites loopback absolute requests such as `http://localhost:3000/api/...` and `http://localhost:30000/api/...`, plus `XMLHttpRequest`, WebSocket, and EventSource calls, back through the local proxy. This keeps API calls, cookies, and HMR closer to the behavior of a normal browser tab opened at the app origin while still supporting a separate localhost API port.

This can be disabled with `localhostBrowser.useLocalProxy`.

## Hybrid rendering

Chromelike Browser keeps the running app inside a proxied iframe so localhost cookies, relative assets, history, HMR, fetch, and WebSocket behavior stay close to a real browser. The browser chrome, bookmarks, history controls, and DevTools panels are rendered as native WebView DOM outside that iframe, then synchronized through a small injected bridge.

## DevTools panel

The toolbar `DevTools` panel includes:

- `요소`: a Chrome-like expandable DOM tree with colored tags/attributes, DOM search with result navigation that keeps the search input focused while typing, Chrome-style arrow-key navigation that updates selection without scrolling the markup pane, a fixed `추적하기` toolbar, collapsed-by-default nodes that expand only from the disclosure triangle, blue hover previews between the markup tree and rendered page, and green selection with inspect mode stopping when an inspected page element is clicked. Inspect clicks refresh deep DOM capture, reveal the selected line by opening ancestor nodes, and keep the selected Elements tree active for keyboard expand/collapse.
- `콘솔`: app `console.log/info/warn/error/debug`, uncaught errors, unhandled promise rejections, filtering, clearing, preserve log, and a sticky toolbar.
- `네트워크`: Chrome-like request table with preserve log, disable cache, filtering, type filters, a resizable name column, fixed toolbar/header/detail panes, a scrollable request list, and a right-side request/response detail pane for headers, payload, preview, and raw response.
- `쿠키`: origin cookies captured through the local proxy, with table-based lookup, add, edit, delete, HttpOnly/Secure/SameSite fields, and refresh.
- `진단`: load status, localhost connection checks, and iframe blocking hints.

The DevTools panel is docked to the right side like Chrome DevTools, with a pinned tab bar and a draggable left edge for resizing.

These tools are lightweight helpers for local development, not a full replacement for Chrome DevTools.

## Auto reload

When `localhostBrowser.autoReload` is enabled, Chromelike Browser watches common Next.js source folders and reloads the current localhost page after changes.

Watched by default:

- `app`
- `pages`
- `src`
- `components`
- `styles`
- `public`

The watched patterns can be changed with `localhostBrowser.autoReloadGlobs`.
