import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as stream from "node:stream";
import * as tls from "node:tls";
import * as vscode from "vscode";
import * as zlib from "node:zlib";
import { URL } from "node:url";

const DEFAULT_URL = "http://localhost:3000";
const BROWSER_NAME = "Chromelike Browser";
const VIEW_TYPE = "localhostBrowser.view";
const DEFAULT_AUTO_RELOAD_DEBOUNCE_MS = 300;
const DEFAULT_AUTO_RELOAD_GLOBS = [
  "app/**/*.{js,jsx,ts,tsx,css,scss,sass,less,md,mdx,json}",
  "pages/**/*.{js,jsx,ts,tsx,css,scss,sass,less,md,mdx,json}",
  "src/**/*.{js,jsx,ts,tsx,css,scss,sass,less,md,mdx,json}",
  "components/**/*.{js,jsx,ts,tsx,css,scss,sass,less,md,mdx,json}",
  "styles/**/*.{css,scss,sass,less}",
  "public/**/*",
];
const BOOKMARKS_STATE_KEY = "localhostBrowser.bookmarks";
const CROSS_ORIGIN_PROXY_PATH = "/__kky_browser_proxy__";
const NETWORK_PREVIEW_LIMIT_BYTES = 256 * 1024;

const browserWebviews = new Set<vscode.Webview>();
let nextNetworkRequestId = 1;
let localProxyCacheDisabled = false;

function postToBrowserWebviews(message: unknown): void {
  for (const webview of browserWebviews) {
    void webview.postMessage(message);
  }
}

export function activate(context: vscode.ExtensionContext) {
  const autoReloadManager = new AutoReloadManager(browserWebviews);
  const localProxyManager = new LocalProxyManager();

  context.subscriptions.push(
    autoReloadManager,
    localProxyManager,
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("localhostBrowser")) {
        autoReloadManager.reconfigure();
      }
    }),
    vscode.window.registerWebviewViewProvider(
      VIEW_TYPE,
      new LocalhostBrowserViewProvider(context, localProxyManager)
    )
  );

  const disposable = vscode.commands.registerCommand("localhostBrowser.open", () => {
    const targetUrl = getConfiguredUrl();

    const panel = vscode.window.createWebviewPanel(
      "localhostBrowser",
      BROWSER_NAME,
      vscode.ViewColumn.Two,
      {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")],
        retainContextWhenHidden: true,
      }
    );

    panel.webview.html = getWebviewHtml(
      panel.webview,
      targetUrl,
      getStoredBookmarks(context, targetUrl)
    );
    registerPanelWebview(panel, localProxyManager, context);
  });

  context.subscriptions.push(disposable);
}

export function deactivate() {}

class LocalhostBrowserViewProvider implements vscode.WebviewViewProvider {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly localProxyManager: LocalProxyManager
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
    };

    webviewView.title = BROWSER_NAME;
    const targetUrl = getConfiguredUrl();

    webviewView.webview.html = getWebviewHtml(
      webviewView.webview,
      targetUrl,
      getStoredBookmarks(this.context, targetUrl)
    );
    browserWebviews.add(webviewView.webview);
    webviewView.webview.onDidReceiveMessage(
      (message) =>
        handleWebviewMessage(message, webviewView.webview, this.localProxyManager, this.context),
      undefined,
      this.context.subscriptions
    );
  }
}

class AutoReloadManager implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private reloadTimer: NodeJS.Timeout | undefined;

  constructor(private readonly webviews: Set<vscode.Webview>) {
    this.reconfigure();
  }

  reconfigure(): void {
    this.clearWatchers();

    const configuration = vscode.workspace.getConfiguration("localhostBrowser");
    const enabled = configuration.get<boolean>("autoReload", true);

    if (!enabled) {
      return;
    }

    for (const globPattern of getAutoReloadGlobs()) {
      const watcher = vscode.workspace.createFileSystemWatcher(globPattern, false, false, false);
      watcher.onDidCreate((uri) => this.scheduleReload(uri), undefined, this.disposables);
      watcher.onDidChange((uri) => this.scheduleReload(uri), undefined, this.disposables);
      watcher.onDidDelete((uri) => this.scheduleReload(uri), undefined, this.disposables);
      this.disposables.push(watcher);
    }
  }

  dispose(): void {
    this.clearWatchers();
  }

  private clearWatchers(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = undefined;
    }

    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }

  private scheduleReload(uri: vscode.Uri): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
    }

    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      this.reload(uri);
    }, getAutoReloadDebounceMs());
  }

  private reload(uri: vscode.Uri): void {
    const changedPath = vscode.workspace.asRelativePath(uri, false);

    for (const webview of this.webviews) {
      void webview.postMessage({
        type: "autoReload",
        changedPath,
        timestamp: Date.now(),
      });
    }
  }
}

class LocalProxyManager implements vscode.Disposable {
  private readonly servers = new Map<string, Promise<LocalProxyServer>>();
  private readonly cookieJars = new Map<string, CookieJar>();

  async getProxyUrl(targetUrl: URL): Promise<string> {
    const server = await this.getServer(targetUrl.origin);
    return server.toProxyUrl(targetUrl);
  }

  listCookies(value: string): StoredCookie[] {
    const targetUrl = normalizeUrl(value);
    return this.getCookieJar(targetUrl.origin).list(targetUrl);
  }

  setCookie(value: string, input: CookieInput): StoredCookie[] {
    const targetUrl = normalizeUrl(value);
    const cookieJar = this.getCookieJar(targetUrl.origin);
    cookieJar.setFromInput(targetUrl, input);
    return cookieJar.list(targetUrl);
  }

  deleteCookie(value: string, input: CookieDeleteInput): StoredCookie[] {
    const targetUrl = normalizeUrl(value);
    const cookieJar = this.getCookieJar(targetUrl.origin);
    cookieJar.delete(input.name, input.domain || targetUrl.hostname, input.path || "/");
    return cookieJar.list(targetUrl);
  }

  dispose(): void {
    for (const serverPromise of this.servers.values()) {
      void serverPromise.then((server) => server.dispose());
    }

    this.servers.clear();
  }

  private getServer(origin: string): Promise<LocalProxyServer> {
    const existingServer = this.servers.get(origin);

    if (existingServer) {
      return existingServer;
    }

    const serverPromise = LocalProxyServer.create(origin, this.getCookieJar(origin));
    this.servers.set(origin, serverPromise);
    return serverPromise;
  }

  private getCookieJar(origin: string): CookieJar {
    const existingJar = this.cookieJars.get(origin);

    if (existingJar) {
      return existingJar;
    }

    const cookieJar = new CookieJar();
    this.cookieJars.set(origin, cookieJar);
    return cookieJar;
  }
}

class LocalProxyServer implements vscode.Disposable {
  private constructor(
    private readonly targetOrigin: URL,
    private readonly cookieJar: CookieJar,
    private readonly server: http.Server,
    private readonly port: number
  ) {}

  static create(origin: string, cookieJar: CookieJar): Promise<LocalProxyServer> {
    const targetOrigin = new URL(origin);
    const server = http.createServer();

    return new Promise((resolve, reject) => {
      const handleError = (error: Error) => reject(error);

      server.once("error", handleError);
      server.on("request", (request, response) =>
        LocalProxyServer.handleRequest(targetOrigin, cookieJar, request, response)
      );
      server.on("upgrade", (request, socket, head) =>
        LocalProxyServer.handleUpgrade(targetOrigin, cookieJar, request, socket, head)
      );
      server.listen(0, "127.0.0.1", () => {
        server.off("error", handleError);
        const address = server.address();

        if (!address || typeof address === "string") {
          reject(new Error("Failed to allocate local proxy port."));
          return;
        }

        resolve(new LocalProxyServer(targetOrigin, cookieJar, server, address.port));
      });
    });
  }

  toProxyUrl(targetUrl: URL): string {
    if (targetUrl.origin !== this.targetOrigin.origin) {
      throw new Error("Target URL does not match this proxy origin.");
    }

    return `http://127.0.0.1:${this.port}${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`;
  }

  dispose(): void {
    this.server.close();
  }

  private static handleRequest(
    targetOrigin: URL,
    cookieJar: CookieJar,
    request: http.IncomingMessage,
    response: http.ServerResponse
  ): void {
    let resolvedTarget: ProxyTargetResolution;

    try {
      resolvedTarget = resolveProxyTargetUrl(request.url, targetOrigin);
    } catch (error) {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      response.end(`KKY browser proxy target error: ${formatProbeError(error instanceof Error ? error : new Error(String(error)))}`);
      return;
    }

    const { targetUrl, crossOriginProxy } = resolvedTarget;

    if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      response.end(`KKY browser proxy does not support ${targetUrl.protocol} over HTTP requests.`);
      return;
    }

    if (!crossOriginProxy) {
      cookieJar.storeFromCookieHeader(getHeaderValue(request.headers.cookie), targetUrl);
    }

    const client = targetUrl.protocol === "https:" ? https : http;
    const requestId = String(nextNetworkRequestId++);
    const startedAt = Date.now();
    const method = request.method || "GET";
    const proxyRequestHeaders = getProxyRequestHeaders(request, targetUrl, cookieJar);
    const requestBodyChunks: Buffer[] = [];
    let requestBodyBytes = 0;
    let requestBodyTruncated = false;
    let responseBytes = 0;

    postToBrowserWebviews({
      type: "networkRequest",
      phase: "start",
      id: requestId,
      method,
      url: targetUrl.toString(),
      path: `${targetUrl.pathname}${targetUrl.search}`,
      domain: targetUrl.hostname,
      resourceType: classifyRequestType(request, targetUrl),
      initiator: getRequestInitiator(request),
      requestHeaders: serializeHeaders(proxyRequestHeaders),
      timestamp: startedAt,
    });

    const proxyRequest = client.request(
      targetUrl,
      {
        method,
        headers: proxyRequestHeaders,
        rejectUnauthorized: false,
      },
      (proxyResponse) => {
        cookieJar.storeFromSetCookie(proxyResponse.headers["set-cookie"], targetUrl);
        postToBrowserWebviews({
          type: "cookies",
          url: targetUrl.toString(),
          cookies: cookieJar.list(targetUrl),
        });

        const statusCode = proxyResponse.statusCode ?? 502;
        const statusMessage = proxyResponse.statusMessage || "";
        const injectDevtools =
          !crossOriginProxy &&
          targetUrl.origin === targetOrigin.origin &&
          shouldInjectDevtoolsIntoResponse(proxyResponse.headers);

        postToBrowserWebviews({
          type: "networkRequest",
          phase: "headers",
          id: requestId,
          statusCode,
          statusText: statusMessage,
          resourceType: classifyResponseType(proxyResponse.headers, request, targetUrl),
          sizeBytes: getContentLength(proxyResponse.headers),
          responseHeaders: serializeHeaders(proxyResponse.headers),
          durationMs: Date.now() - startedAt,
        });

        if (injectDevtools) {
          const chunks: Buffer[] = [];

          proxyResponse.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
          proxyResponse.on("end", () => {
            const headers = sanitizeProxyResponseHeaders(
              proxyResponse.headers,
              targetOrigin,
              targetUrl,
              crossOriginProxy
            );
            const rawBody = Buffer.concat(chunks);
            responseBytes = rawBody.byteLength;
            let sourceHtml: string;

            try {
              sourceHtml = decodeResponseBody(
                rawBody,
                getHeaderValue(proxyResponse.headers["content-encoding"])
              ).toString("utf8");
            } catch (error) {
              postToBrowserWebviews({
                type: "diagnostic",
                level: "warning",
                message: "압축 HTML 해제 실패로 요소 검사 스크립트를 주입하지 못했습니다.",
                detail: formatProbeError(error instanceof Error ? error : new Error(String(error))),
              });
              response.writeHead(statusCode, statusMessage, headers);
              response.end(rawBody);
              return;
            }

            stripHeadersForHtmlInjection(headers);
            const injectedHtml = injectDevtoolsIntoHtml(sourceHtml, targetOrigin);
            const body = Buffer.from(injectedHtml, "utf8");

            headers["content-length"] = String(body.byteLength);
            response.writeHead(statusCode, statusMessage, headers);
            response.end(body, () => {
              postToBrowserWebviews({
                type: "diagnostic",
                level: "info",
                message: "요소 검사 스크립트 주입됨",
                detail: targetUrl.toString(),
              });
              postToBrowserWebviews({
                type: "networkRequest",
                phase: "done",
                id: requestId,
                sizeBytes: responseBytes,
                requestBodyPreview: makeNetworkBodyPreview(
                  requestBodyChunks,
                  getOutgoingHeaderValue(proxyRequestHeaders["content-type"])
                ),
                requestBodyTruncated,
                durationMs: Date.now() - startedAt,
              });
            });
          });
          proxyResponse.on("error", (error) => {
            postToBrowserWebviews({
              type: "networkRequest",
              phase: "error",
              id: requestId,
              error: formatProbeError(error),
              durationMs: Date.now() - startedAt,
            });
            response.destroy(error);
          });
          return;
        }

        if (isLikelyHtmlResponse(proxyResponse.headers)) {
          postToBrowserWebviews({
            type: "diagnostic",
            level: "warning",
            message: "요소 검사 스크립트를 주입하지 못했습니다.",
            detail: `content-type=${getHeaderValue(proxyResponse.headers["content-type"]) || ""}, content-encoding=${getHeaderValue(proxyResponse.headers["content-encoding"]) || "none"}`,
          });
        }

        response.writeHead(
          statusCode,
          statusMessage,
          sanitizeProxyResponseHeaders(proxyResponse.headers, targetOrigin, targetUrl, crossOriginProxy)
        );
        const responsePreviewChunks: Buffer[] = [];
        let responsePreviewTruncated = false;
        const captureResponsePreview = shouldPreviewNetworkBody(proxyResponse.headers);

        proxyResponse.on("data", (chunk: Buffer) => {
          responseBytes += chunk.byteLength;
          if (captureResponsePreview) {
            responsePreviewTruncated = capturePreviewChunk(
              responsePreviewChunks,
              chunk,
              responseBytes,
              responsePreviewTruncated
            );
          }
          response.write(chunk);
        });
        proxyResponse.on("end", () => {
          response.end();
          postToBrowserWebviews({
            type: "networkRequest",
            phase: "done",
            id: requestId,
            sizeBytes: responseBytes,
            responsePreview: captureResponsePreview
              ? makeNetworkBodyPreview(
                  responsePreviewChunks,
                  getHeaderValue(proxyResponse.headers["content-type"]),
                  proxyResponse.headers
                )
              : undefined,
            responsePreviewTruncated,
            requestBodyPreview: makeNetworkBodyPreview(
              requestBodyChunks,
              getOutgoingHeaderValue(proxyRequestHeaders["content-type"])
            ),
            requestBodyTruncated,
            durationMs: Date.now() - startedAt,
          });
        });
        proxyResponse.on("error", (error) => {
          postToBrowserWebviews({
            type: "networkRequest",
            phase: "error",
            id: requestId,
            error: formatProbeError(error),
            durationMs: Date.now() - startedAt,
          });
          response.destroy(error);
        });
      }
    );

    proxyRequest.on("error", (error) => {
      postToBrowserWebviews({
        type: "networkRequest",
        phase: "error",
        id: requestId,
        error: formatProbeError(error),
        durationMs: Date.now() - startedAt,
      });

      if (!response.headersSent) {
        response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      }

      response.end(`KKY browser proxy error: ${formatProbeError(error)}`);
    });

    request.on("data", (chunk: Buffer) => {
      requestBodyBytes += chunk.byteLength;
      requestBodyTruncated = capturePreviewChunk(
        requestBodyChunks,
        chunk,
        requestBodyBytes,
        requestBodyTruncated
      );
      proxyRequest.write(chunk);
    });
    request.on("end", () => {
      proxyRequest.end();
    });
    request.on("error", (error) => {
      proxyRequest.destroy(error);
    });
  }

  private static handleUpgrade(
    targetOrigin: URL,
    cookieJar: CookieJar,
    request: http.IncomingMessage,
    socket: stream.Duplex,
    head: Buffer
  ): void {
    let resolvedTarget: ProxyTargetResolution;

    try {
      resolvedTarget = resolveProxyTargetUrl(request.url, targetOrigin);
    } catch {
      socket.destroy();
      return;
    }

    const { targetUrl, crossOriginProxy } = resolvedTarget;

    if (!crossOriginProxy) {
      cookieJar.storeFromCookieHeader(getHeaderValue(request.headers.cookie), targetUrl);
    }

    const targetPort = Number(targetUrl.port || (isSecureProxyProtocol(targetUrl.protocol) ? 443 : 80));
    const targetHost = normalizeNetworkHost(targetUrl.hostname);
    const proxyRequestHeaders = getProxyRequestHeaders(request, targetUrl, cookieJar);
    const requestId = String(nextNetworkRequestId++);
    const startedAt = Date.now();

    postToBrowserWebviews({
      type: "networkRequest",
      phase: "start",
      id: requestId,
      method: request.method || "GET",
      url: targetUrl.toString(),
      path: `${targetUrl.pathname}${targetUrl.search}`,
      domain: targetUrl.hostname,
      resourceType: "ws",
      initiator: getRequestInitiator(request),
      requestHeaders: serializeHeaders(proxyRequestHeaders),
      timestamp: startedAt,
      upgrade: true,
    });

    const connect = () => {
      const requestPath = `${targetUrl.pathname}${targetUrl.search}`;
      const headers = getRawProxyHeaders(proxyRequestHeaders);
      const requestHead = [
        `${request.method || "GET"} ${requestPath} HTTP/${request.httpVersion}`,
        ...headers,
        "",
        "",
      ].join("\r\n");

      return requestHead;
    };

    const upstream =
      isSecureProxyProtocol(targetUrl.protocol)
        ? tls.connect(
            {
              host: targetHost,
              port: targetPort,
              rejectUnauthorized: false,
              servername: stripIpv6Brackets(targetUrl.hostname),
            },
            () => {
              upstream.write(connect());
              upstream.write(head);
              postToBrowserWebviews({
                type: "networkRequest",
                phase: "headers",
                id: requestId,
                statusCode: 101,
                statusText: "Switching Protocols",
                durationMs: Date.now() - startedAt,
              });
              socket.pipe(upstream).pipe(socket);
            }
          )
        : net.connect({ host: targetHost, port: targetPort }, () => {
            upstream.write(connect());
            upstream.write(head);
            postToBrowserWebviews({
              type: "networkRequest",
              phase: "headers",
              id: requestId,
              statusCode: 101,
              statusText: "Switching Protocols",
              durationMs: Date.now() - startedAt,
            });
            socket.pipe(upstream).pipe(socket);
          });

    upstream.on("error", (error) => {
      postToBrowserWebviews({
        type: "networkRequest",
        phase: "error",
        id: requestId,
        error: formatProbeError(error),
        durationMs: Date.now() - startedAt,
      });
      socket.destroy();
    });
    socket.on("error", () => upstream.destroy());
  }
}

function registerPanelWebview(
  panel: vscode.WebviewPanel,
  localProxyManager: LocalProxyManager,
  context: vscode.ExtensionContext
): void {
  const disposables: vscode.Disposable[] = [];

  browserWebviews.add(panel.webview);
  disposables.push(
    panel.webview.onDidReceiveMessage((message) =>
      handleWebviewMessage(message, panel.webview, localProxyManager, context)
    )
  );

  panel.onDidDispose(() => {
    browserWebviews.delete(panel.webview);

    for (const disposable of disposables) {
      disposable.dispose();
    }
  });
}

function getConfiguredUrl(): URL {
  const configuredUrl = vscode.workspace
    .getConfiguration("localhostBrowser")
    .get<string>("url", DEFAULT_URL);

  return normalizeUrl(configuredUrl);
}

function getAutoReloadGlobs(): string[] {
  const configuredGlobs = vscode.workspace
    .getConfiguration("localhostBrowser")
    .get<string[]>("autoReloadGlobs", DEFAULT_AUTO_RELOAD_GLOBS);

  const globs = configuredGlobs.map((glob) => glob.trim()).filter(Boolean);

  return globs.length > 0 ? globs : DEFAULT_AUTO_RELOAD_GLOBS;
}

function getAutoReloadDebounceMs(): number {
  const configuredValue = vscode.workspace
    .getConfiguration("localhostBrowser")
    .get<number>("autoReloadDebounceMs", DEFAULT_AUTO_RELOAD_DEBOUNCE_MS);

  if (!Number.isFinite(configuredValue)) {
    return DEFAULT_AUTO_RELOAD_DEBOUNCE_MS;
  }

  return Math.max(0, configuredValue);
}

function getAutoReloadLocalOnly(): boolean {
  return vscode.workspace
    .getConfiguration("localhostBrowser")
    .get<boolean>("autoReloadLocalOnly", true);
}

function getUseLocalProxy(): boolean {
  return vscode.workspace
    .getConfiguration("localhostBrowser")
    .get<boolean>("useLocalProxy", true);
}

function getStoredBookmarks(
  context: vscode.ExtensionContext,
  targetUrl: URL
): StoredBookmarkItem[] {
  const storedBookmarks = context.globalState.get<StoredBookmarkItem[]>(BOOKMARKS_STATE_KEY);

  if (Array.isArray(storedBookmarks)) {
    return normalizeStoredBookmarks(storedBookmarks);
  }

  return [
    {
      id: "bookmark-home",
      type: "bookmark",
      title: targetUrl.host,
      url: targetUrl.toString(),
    },
  ];
}

function normalizeStoredBookmarks(items: StoredBookmarkItem[]): StoredBookmarkItem[] {
  const normalizedItems: StoredBookmarkItem[] = [];

  for (const item of items) {
    if (!item || typeof item !== "object") {
      continue;
    }

    if (item.type === "folder") {
      normalizedItems.push({
        id: typeof item.id === "string" && item.id ? item.id : undefined,
        type: "folder",
        title: typeof item.title === "string" && item.title ? item.title : "새 폴더",
        children: normalizeStoredBookmarks(Array.isArray(item.children) ? item.children : []),
      });
      continue;
    }

    if (item.type === "bookmark" && typeof item.url === "string" && item.url) {
      normalizedItems.push({
        id: typeof item.id === "string" && item.id ? item.id : undefined,
        type: "bookmark",
        title: typeof item.title === "string" && item.title ? item.title : item.url,
        url: item.url,
      });
    }
  }

  return normalizedItems;
}

function normalizeUrl(value: string): URL {
  try {
    return new URL(value || DEFAULT_URL);
  } catch {
    void vscode.window.showWarningMessage(
      `Invalid localhostBrowser.url setting. Falling back to ${DEFAULT_URL}.`
    );
    return new URL(DEFAULT_URL);
  }
}

type WebviewMessage = {
  type?: string;
  url?: string;
  requestId?: string;
  disabled?: boolean;
  cookie?: CookieInput;
  name?: string;
  domain?: string;
  path?: string;
  bookmarks?: StoredBookmarkItem[];
};

type StoredBookmarkItem = {
  id?: string;
  type?: string;
  title?: string;
  url?: string;
  children?: StoredBookmarkItem[];
};

type StoredCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
  hostOnly: boolean;
  source: string;
};

type CookieInput = Partial<StoredCookie> & {
  name: string;
  value: string;
};

type CookieDeleteInput = {
  name: string;
  domain?: string;
  path?: string;
};

type ProxyTargetResolution = {
  targetUrl: URL;
  crossOriginProxy: boolean;
};

type DiagnosticLevel = "info" | "warning" | "error";

type UrlProbeResult = {
  level: DiagnosticLevel;
  message: string;
  detail: string;
};

function handleWebviewMessage(
  message: WebviewMessage,
  webview: vscode.Webview,
  localProxyManager: LocalProxyManager,
  context: vscode.ExtensionContext
): void {
  if (message.type === "saveBookmarks" && Array.isArray(message.bookmarks)) {
    const bookmarks = normalizeStoredBookmarks(message.bookmarks);
    void context.globalState.update(BOOKMARKS_STATE_KEY, bookmarks).then(() => {
      postToBrowserWebviews({ type: "bookmarks", bookmarks });
    });
    return;
  }

  if (message.type === "setDisableCache") {
    localProxyCacheDisabled = Boolean(message.disabled);
    void webview.postMessage({
      type: "diagnostic",
      level: "info",
      message: localProxyCacheDisabled ? "네트워크 캐시 사용 중지" : "네트워크 캐시 사용",
      detail: "로컬 프록시 요청/응답 헤더에 적용됩니다.",
    });
    return;
  }

  if (message.type === "getCookies" && typeof message.url === "string") {
    void webview.postMessage({
      type: "cookies",
      url: message.url,
      cookies: localProxyManager.listCookies(message.url),
    });
    return;
  }

  if (message.type === "setCookie" && typeof message.url === "string" && message.cookie) {
    void webview.postMessage({
      type: "cookies",
      url: message.url,
      cookies: localProxyManager.setCookie(message.url, message.cookie),
    });
    return;
  }

  if (message.type === "deleteCookie" && typeof message.url === "string" && message.name) {
    void webview.postMessage({
      type: "cookies",
      url: message.url,
      cookies: localProxyManager.deleteCookie(message.url, {
        name: message.name,
        domain: message.domain,
        path: message.path,
      }),
    });
    return;
  }

  if (typeof message.url !== "string") {
    return;
  }

  if (message.type === "openExternal") {
    const targetUrl = normalizeUrl(message.url);
    void vscode.env.openExternal(vscode.Uri.parse(targetUrl.toString()));
    return;
  }

  if (message.type === "probeUrl") {
    void probeUrl(message.url, shouldProxyUrl(message.url)).then((result) => {
      void webview.postMessage({
        type: "diagnostic",
        ...result,
      });
    });
    return;
  }

  if (message.type === "resolveFrameUrl") {
    void resolveFrameUrl(message.url, localProxyManager)
      .then((result) => {
        void webview.postMessage({
          type: "frameUrl",
          requestId: message.requestId,
          ...result,
        });
      })
      .catch((error: Error) => {
        void webview.postMessage({
          type: "frameUrl",
          requestId: message.requestId,
          url: message.url,
          proxied: false,
        });
        void webview.postMessage({
          type: "diagnostic",
          level: "error",
          message: "로컬 프록시 준비 실패",
          detail: formatProbeError(error),
        });
      });
  }
}

async function resolveFrameUrl(
  value: string,
  localProxyManager: LocalProxyManager
): Promise<{ url: string; proxied: boolean; detail?: string }> {
  const targetUrl = normalizeUrl(value);

  if (!shouldProxyParsedUrl(targetUrl)) {
    return { url: targetUrl.toString(), proxied: false };
  }

  return {
    url: await localProxyManager.getProxyUrl(targetUrl),
    proxied: true,
    detail: `${targetUrl.origin} 응답에서 iframe 차단 헤더를 제거합니다.`,
  };
}

function shouldProxyUrl(value: string): boolean {
  try {
    return shouldProxyParsedUrl(new URL(value));
  } catch {
    return false;
  }
}

function shouldProxyParsedUrl(targetUrl: URL): boolean {
  return getUseLocalProxy() && isLoopbackUrl(targetUrl);
}

function isLoopbackUrl(targetUrl: URL): boolean {
  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
    return false;
  }

  const hostname = stripIpv6Brackets(targetUrl.hostname.toLowerCase());

  return (
    hostname === "localhost" ||
    hostname === "0.0.0.0" ||
    hostname === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname)
  );
}

function isLoopbackProxyTargetUrl(targetUrl: URL): boolean {
  if (
    targetUrl.protocol !== "http:" &&
    targetUrl.protocol !== "https:" &&
    targetUrl.protocol !== "ws:" &&
    targetUrl.protocol !== "wss:"
  ) {
    return false;
  }

  const hostname = stripIpv6Brackets(targetUrl.hostname.toLowerCase());

  return (
    hostname === "localhost" ||
    hostname === "0.0.0.0" ||
    hostname === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname)
  );
}

function resolveProxyTargetUrl(
  requestUrl: string | undefined,
  targetOrigin: URL
): ProxyTargetResolution {
  const rawRequestUrl = requestUrl || "/";
  const proxyRequestUrl = new URL(rawRequestUrl, "http://127.0.0.1");

  if (proxyRequestUrl.pathname !== CROSS_ORIGIN_PROXY_PATH) {
    return {
      targetUrl: new URL(rawRequestUrl, targetOrigin),
      crossOriginProxy: false,
    };
  }

  const encodedTargetUrl = proxyRequestUrl.searchParams.get("url");

  if (!encodedTargetUrl) {
    throw new Error("Missing proxied target URL.");
  }

  const targetUrl = new URL(encodedTargetUrl);

  if (!isLoopbackProxyTargetUrl(targetUrl)) {
    throw new Error(`Only loopback API proxy targets are allowed: ${targetUrl.toString()}`);
  }

  return {
    targetUrl,
    crossOriginProxy: true,
  };
}

function probeUrl(value: string, proxyActive: boolean): Promise<UrlProbeResult> {
  let targetUrl: URL;

  try {
    targetUrl = new URL(value);
  } catch (error) {
    return Promise.resolve({
      level: "error",
      message: "잘못된 URL입니다.",
      detail: String(error),
    });
  }

  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
    return Promise.resolve({
      level: "error",
      message: "지원하지 않는 URL 프로토콜입니다.",
      detail: targetUrl.toString(),
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    const client = targetUrl.protocol === "https:" ? https : http;
    const request = client.request(
      targetUrl,
      {
        method: "HEAD",
        timeout: 3000,
      },
      (response) => {
        response.resume();

        const statusCode = response.statusCode ?? 0;
        const frameBlockingHeader = getFrameBlockingHeader(response.headers);
        let level: DiagnosticLevel = statusCode >= 400 ? "warning" : "info";
        let message = `접속 확인: HTTP ${statusCode || "unknown"}`;
        let detail = response.statusMessage || targetUrl.toString();

        if (frameBlockingHeader) {
          level = proxyActive ? "info" : "warning";
          message = proxyActive
            ? "원본 iframe 차단 헤더 감지됨; 로컬 프록시가 제거합니다."
            : "접속은 되지만 iframe 렌더링이 차단될 수 있습니다.";
          detail = frameBlockingHeader;
        }

        finish({ level, message, detail });
      }
    );

    request.on("timeout", () => {
      request.destroy(new Error("Connection timed out after 3000ms"));
    });

    request.on("error", (error) => {
      finish({
        level: "error",
        message: "접속 검사 실패",
        detail: `${targetUrl.toString()} - ${formatProbeError(error)}`,
      });
    });

    request.end();

    function finish(result: UrlProbeResult): void {
      if (settled) {
        return;
      }

      settled = true;
      resolve(result);
    }
  });
}

function getFrameBlockingHeader(headers: http.IncomingHttpHeaders): string | undefined {
  const xFrameOptions = getHeaderValue(headers["x-frame-options"]);

  if (xFrameOptions) {
    return `X-Frame-Options: ${xFrameOptions}`;
  }

  const contentSecurityPolicy = getHeaderValue(headers["content-security-policy"]);

  if (contentSecurityPolicy?.toLowerCase().includes("frame-ancestors")) {
    return `Content-Security-Policy: ${contentSecurityPolicy}`;
  }

  return undefined;
}

function getHeaderValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value.join(", ");
  }

  return value;
}

function getOutgoingHeaderValue(value: http.OutgoingHttpHeader | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value.map(String).join(", ");
  }

  if (value === undefined) {
    return undefined;
  }

  return String(value);
}

function formatProbeError(error: Error): string {
  const code = "code" in error && typeof error.code === "string" ? ` (${error.code})` : "";
  return `${error.message}${code}`;
}

class CookieJar {
  private readonly cookies = new Map<string, StoredCookie>();
  private readonly deletedCookieKeys = new Set<string>();

  storeFromSetCookie(value: string | string[] | undefined, targetUrl: URL): void {
    const values = Array.isArray(value) ? value : value ? [value] : [];

    for (const setCookie of values) {
      const cookie = parseSetCookie(setCookie, targetUrl);

      if (!cookie) {
        continue;
      }

      if (cookie.expires !== undefined && cookie.expires <= Date.now()) {
        this.delete(cookie.name, cookie.domain, cookie.path);
        continue;
      }

      const key = getCookieKey(cookie.name, cookie.domain, cookie.path);
      this.deletedCookieKeys.delete(key);
      this.cookies.set(key, cookie);
    }
  }

  storeFromCookieHeader(value: string | undefined, targetUrl: URL): void {
    if (!value) {
      return;
    }

    for (const part of value.split(";")) {
      const [rawName, ...rawValueParts] = part.trim().split("=");
      const name = rawName?.trim();

      if (!name) {
        continue;
      }

      if (this.isDeletedCookieForRequest(name, targetUrl)) {
        continue;
      }

      const existingCookie = this.findCookieForRequest(name, targetUrl);
      const key = existingCookie
        ? getCookieKey(existingCookie.name, existingCookie.domain, existingCookie.path)
        : getCookieKey(name, targetUrl.hostname, "/");
      const cookie: StoredCookie = {
        ...(existingCookie || {}),
        name,
        value: rawValueParts.join("="),
        domain: existingCookie?.domain || targetUrl.hostname,
        path: existingCookie?.path || "/",
        httpOnly: existingCookie?.httpOnly ?? false,
        secure: existingCookie?.secure ?? false,
        sameSite: existingCookie?.sameSite || "",
        hostOnly: existingCookie?.hostOnly ?? true,
        source: existingCookie?.source || "client",
      };

      this.cookies.set(key, cookie);
    }
  }

  setFromInput(targetUrl: URL, input: CookieInput): void {
    const domain = normalizeCookieDomain(input.domain || targetUrl.hostname);
    const cookie: StoredCookie = {
      name: input.name.trim(),
      value: input.value ?? "",
      domain,
      path: input.path || "/",
      expires: normalizeCookieExpires(input.expires),
      httpOnly: Boolean(input.httpOnly),
      secure: Boolean(input.secure),
      sameSite: input.sameSite || "",
      hostOnly: input.hostOnly ?? domain === targetUrl.hostname,
      source: "manual",
    };

    if (!cookie.name) {
      return;
    }

    const key = getCookieKey(cookie.name, cookie.domain, cookie.path);
    this.deletedCookieKeys.delete(key);
    this.cookies.set(key, cookie);
  }

  delete(name: string, domain: string, path: string): void {
    const key = getCookieKey(name, normalizeCookieDomain(domain), path || "/");
    this.cookies.delete(key);
    this.deletedCookieKeys.add(key);
  }

  getCookieHeader(targetUrl: URL): string {
    const now = Date.now();
    const values = this.list(targetUrl)
      .filter((cookie) => cookie.expires === undefined || cookie.expires > now)
      .filter((cookie) => !cookie.secure || targetUrl.protocol === "https:")
      .sort((a, b) => b.path.length - a.path.length)
      .map((cookie) => `${cookie.name}=${cookie.value}`);

    return values.join("; ");
  }

  list(targetUrl?: URL): StoredCookie[] {
    const now = Date.now();
    const values = Array.from(this.cookies.values()).filter((cookie) => {
      if (cookie.expires !== undefined && cookie.expires <= now) {
        return false;
      }

      if (!targetUrl) {
        return true;
      }

      return domainMatches(targetUrl.hostname, cookie) && pathMatches(targetUrl.pathname, cookie.path);
    });

    for (const [key, cookie] of this.cookies.entries()) {
      if (cookie.expires !== undefined && cookie.expires <= now) {
        this.cookies.delete(key);
      }
    }

    return values.map((cookie) => ({ ...cookie }));
  }

  private findCookieForRequest(name: string, targetUrl: URL): StoredCookie | undefined {
    return Array.from(this.cookies.values())
      .filter((cookie) => cookie.name === name)
      .filter((cookie) => domainMatches(targetUrl.hostname, cookie))
      .filter((cookie) => pathMatches(targetUrl.pathname, cookie.path))
      .sort((a, b) => b.path.length - a.path.length)[0];
  }

  private isDeletedCookieForRequest(name: string, targetUrl: URL): boolean {
    for (const key of this.deletedCookieKeys) {
      const [domain, path, cookieName] = key.split("\t");

      if (cookieName !== name) {
        continue;
      }

      if (
        domainMatches(targetUrl.hostname, {
          name: cookieName,
          value: "",
          domain,
          path,
          httpOnly: false,
          secure: false,
          sameSite: "",
          hostOnly: false,
          source: "deleted",
        }) &&
        pathMatches(targetUrl.pathname, path)
      ) {
        return true;
      }
    }

    return false;
  }
}

function parseSetCookie(value: string, targetUrl: URL): StoredCookie | undefined {
  const parts = value.split(";").map((part) => part.trim());
  const [rawName, ...rawValueParts] = (parts.shift() || "").split("=");
  const name = rawName?.trim();

  if (!name) {
    return undefined;
  }

  const cookie: StoredCookie = {
    name,
    value: rawValueParts.join("="),
    domain: targetUrl.hostname,
    path: getDefaultCookiePath(targetUrl.pathname),
    httpOnly: false,
    secure: false,
    sameSite: "",
    hostOnly: true,
    source: "response",
  };

  for (const part of parts) {
    const [rawAttributeName, ...rawAttributeValueParts] = part.split("=");
    const attributeName = rawAttributeName.trim().toLowerCase();
    const attributeValue = rawAttributeValueParts.join("=").trim();

    if (attributeName === "domain" && attributeValue) {
      cookie.domain = normalizeCookieDomain(attributeValue);
      cookie.hostOnly = false;
      continue;
    }

    if (attributeName === "path" && attributeValue) {
      cookie.path = attributeValue;
      continue;
    }

    if (attributeName === "expires" && attributeValue) {
      const expires = Date.parse(attributeValue);

      if (Number.isFinite(expires)) {
        cookie.expires = expires;
      }

      continue;
    }

    if (attributeName === "max-age" && attributeValue) {
      const maxAge = Number(attributeValue);

      if (Number.isFinite(maxAge)) {
        cookie.expires = Date.now() + maxAge * 1000;
      }

      continue;
    }

    if (attributeName === "httponly") {
      cookie.httpOnly = true;
      continue;
    }

    if (attributeName === "secure") {
      cookie.secure = true;
      continue;
    }

    if (attributeName === "samesite") {
      cookie.sameSite = attributeValue || "";
    }
  }

  return cookie;
}

function getCookieKey(name: string, domain: string, path: string): string {
  return `${normalizeCookieDomain(domain)}\t${path || "/"}\t${name}`;
}

function normalizeCookieDomain(value: string): string {
  return value.trim().replace(/^\./, "").toLowerCase();
}

function normalizeCookieExpires(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }

  const parsed = Date.parse(String(value));

  return Number.isFinite(parsed) ? parsed : undefined;
}

function getDefaultCookiePath(pathname: string): string {
  if (!pathname || !pathname.startsWith("/")) {
    return "/";
  }

  if (pathname === "/") {
    return "/";
  }

  const slashIndex = pathname.lastIndexOf("/");

  return slashIndex <= 0 ? "/" : pathname.slice(0, slashIndex);
}

function domainMatches(hostname: string, cookie: StoredCookie): boolean {
  const normalizedHostname = normalizeCookieDomain(hostname);
  const normalizedDomain = normalizeCookieDomain(cookie.domain);

  if (cookie.hostOnly) {
    return normalizedHostname === normalizedDomain;
  }

  return normalizedHostname === normalizedDomain || normalizedHostname.endsWith(`.${normalizedDomain}`);
}

function pathMatches(pathname: string, cookiePath: string): boolean {
  const normalizedPathname = pathname || "/";
  const normalizedCookiePath = cookiePath || "/";

  return (
    normalizedPathname === normalizedCookiePath ||
    normalizedPathname.startsWith(
      normalizedCookiePath.endsWith("/") ? normalizedCookiePath : `${normalizedCookiePath}/`
    )
  );
}

function getRequestInitiator(request: http.IncomingMessage): string {
  const referer = getHeaderValue(request.headers.referer);

  if (!referer) {
    return "";
  }

  try {
    const refererUrl = new URL(referer);
    return `${refererUrl.pathname}${refererUrl.search}`;
  } catch {
    return referer;
  }
}

function getContentLength(headers: http.IncomingHttpHeaders): number | undefined {
  const contentLength = getHeaderValue(headers["content-length"]);

  if (!contentLength) {
    return undefined;
  }

  const parsed = Number(contentLength);

  return Number.isFinite(parsed) ? parsed : undefined;
}

function classifyRequestType(request: http.IncomingMessage, targetUrl: URL): string {
  const upgrade = getHeaderValue(request.headers.upgrade)?.toLowerCase();

  if (upgrade === "websocket") {
    return "ws";
  }

  const secFetchDest = getHeaderValue(request.headers["sec-fetch-dest"])?.toLowerCase();

  if (secFetchDest && secFetchDest !== "empty") {
    return normalizeResourceType(secFetchDest);
  }

  const accept = getHeaderValue(request.headers.accept)?.toLowerCase() || "";
  const pathname = targetUrl.pathname.toLowerCase();

  if (accept.includes("text/html")) {
    return "document";
  }

  if (pathname.endsWith(".css")) {
    return "css";
  }

  if (pathname.endsWith(".js") || pathname.endsWith(".mjs") || pathname.endsWith(".ts")) {
    return "js";
  }

  if (/\.(png|jpg|jpeg|gif|svg|webp|ico|avif)$/.test(pathname)) {
    return "image";
  }

  if (/\.(woff|woff2|ttf|otf|eot)$/.test(pathname)) {
    return "font";
  }

  if (/\.(mp4|webm|mp3|wav|ogg)$/.test(pathname)) {
    return "media";
  }

  return "other";
}

function classifyResponseType(
  headers: http.IncomingHttpHeaders,
  request: http.IncomingMessage,
  targetUrl: URL
): string {
  const contentType = getHeaderValue(headers["content-type"])?.toLowerCase() || "";

  if (contentType.includes("text/html")) {
    return "document";
  }

  if (contentType.includes("text/css")) {
    return "css";
  }

  if (
    contentType.includes("javascript") ||
    contentType.includes("ecmascript") ||
    contentType.includes("typescript")
  ) {
    return "js";
  }

  if (contentType.startsWith("image/")) {
    return "image";
  }

  if (contentType.startsWith("font/")) {
    return "font";
  }

  if (contentType.startsWith("audio/") || contentType.startsWith("video/")) {
    return "media";
  }

  if (contentType.includes("json")) {
    return "fetch";
  }

  return classifyRequestType(request, targetUrl);
}

function normalizeResourceType(value: string): string {
  switch (value) {
    case "script":
      return "js";
    case "style":
      return "css";
    case "img":
      return "image";
    case "font":
    case "document":
    case "image":
    case "media":
      return value;
    default:
      return "other";
  }
}

function getProxyRequestHeaders(
  request: http.IncomingMessage,
  targetUrl: URL,
  cookieJar?: CookieJar
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = { ...request.headers };

  headers.host = targetUrl.host;

  if (typeof headers.origin === "string") {
    headers.origin = getHttpOriginForTargetUrl(targetUrl);
  }

  if (typeof headers.referer === "string") {
    headers.referer = rewriteProxyRequestReference(headers.referer, targetUrl);
  }

  if (cookieJar) {
    const cookieHeader = cookieJar.getCookieHeader(targetUrl);

    if (cookieHeader) {
      headers.cookie = cookieHeader;
    } else {
      deleteHeaderCaseInsensitive(headers, "cookie");
    }
  }

  deleteHeaderCaseInsensitive(headers, "accept-encoding");

  if (localProxyCacheDisabled) {
    deleteHeaderCaseInsensitive(headers, "if-none-match");
    deleteHeaderCaseInsensitive(headers, "if-modified-since");
    deleteHeaderCaseInsensitive(headers, "if-range");
    headers["cache-control"] = "no-cache, no-store, max-age=0";
    headers.pragma = "no-cache";
  }

  return headers;
}

function getRawProxyHeaders(headers: http.OutgoingHttpHeaders): string[] {
  return Object.entries(headers).flatMap(([name, value]) => {
    if (value === undefined) {
      return [];
    }

    if (Array.isArray(value)) {
      return value.map((entry) => `${name}: ${entry}`);
    }

    return [`${name}: ${value}`];
  });
}

function rewriteProxyRequestReference(value: string, targetUrl: URL): string {
  try {
    const parsedValue = new URL(value);
    parsedValue.protocol = getHttpProtocolForTargetUrl(targetUrl);
    parsedValue.host = targetUrl.host;
    return parsedValue.toString();
  } catch {
    return value;
  }
}

function getHttpProtocolForTargetUrl(targetUrl: URL): string {
  if (targetUrl.protocol === "wss:") {
    return "https:";
  }

  if (targetUrl.protocol === "ws:") {
    return "http:";
  }

  return targetUrl.protocol;
}

function getHttpOriginForTargetUrl(targetUrl: URL): string {
  const originUrl = new URL(targetUrl.toString());
  originUrl.protocol = getHttpProtocolForTargetUrl(targetUrl);
  originUrl.pathname = "/";
  originUrl.search = "";
  originUrl.hash = "";
  return originUrl.origin;
}

function sanitizeProxyResponseHeaders(
  headers: http.IncomingHttpHeaders,
  targetOrigin: URL,
  responseUrl: URL = targetOrigin,
  crossOriginProxy = false
): http.OutgoingHttpHeaders {
  const sanitizedHeaders: http.OutgoingHttpHeaders = {};

  for (const [name, value] of Object.entries(headers)) {
    const lowerName = name.toLowerCase();

    if (lowerName === "x-frame-options") {
      continue;
    }

    if (
      lowerName === "content-security-policy" ||
      lowerName === "content-security-policy-report-only"
    ) {
      const strippedValue = stripFrameAncestorsDirective(value);

      if (strippedValue) {
        sanitizedHeaders[name] = strippedValue;
      }

      continue;
    }

    if (lowerName === "location") {
      sanitizedHeaders[name] = rewriteProxyLocationHeader(value, targetOrigin, responseUrl, crossOriginProxy);
      continue;
    }

    if (lowerName === "set-cookie") {
      sanitizedHeaders[name] = rewriteSetCookieForProxy(value);
      continue;
    }

    sanitizedHeaders[name] = value;
  }

  if (localProxyCacheDisabled) {
    deleteHeaderCaseInsensitive(sanitizedHeaders, "etag");
    deleteHeaderCaseInsensitive(sanitizedHeaders, "last-modified");
    sanitizedHeaders["cache-control"] = "no-store, no-cache, must-revalidate, max-age=0";
    sanitizedHeaders.pragma = "no-cache";
    sanitizedHeaders.expires = "0";
  }

  return sanitizedHeaders;
}

function stripFrameAncestorsDirective(
  value: string | string[] | undefined
): string | string[] | undefined {
  if (Array.isArray(value)) {
    return value.map(stripFrameAncestorsDirectiveFromString).filter(Boolean);
  }

  if (typeof value === "string") {
    return stripFrameAncestorsDirectiveFromString(value) || undefined;
  }

  return value;
}

function stripFrameAncestorsDirectiveFromString(value: string): string {
  return value
    .split(";")
    .map((directive) => directive.trim())
    .filter((directive) => directive && !directive.toLowerCase().startsWith("frame-ancestors"))
    .join("; ");
}

function rewriteProxyLocationHeader(
  value: string | string[] | undefined,
  targetOrigin: URL,
  responseUrl: URL,
  crossOriginProxy: boolean
): string | string[] | undefined {
  if (Array.isArray(value)) {
    return value.map((entry) =>
      rewriteProxyLocationHeaderValue(entry, targetOrigin, responseUrl, crossOriginProxy)
    );
  }

  if (typeof value === "string") {
    return rewriteProxyLocationHeaderValue(value, targetOrigin, responseUrl, crossOriginProxy);
  }

  return value;
}

function rewriteProxyLocationHeaderValue(
  value: string,
  targetOrigin: URL,
  responseUrl: URL,
  crossOriginProxy: boolean
): string {
  try {
    const redirectUrl = new URL(value, responseUrl);

    if (redirectUrl.origin === targetOrigin.origin) {
      return `${redirectUrl.pathname}${redirectUrl.search}${redirectUrl.hash}`;
    }

    if (
      (crossOriginProxy && isLoopbackProxyTargetUrl(redirectUrl)) ||
      redirectUrl.origin === responseUrl.origin
    ) {
      return encodeCrossOriginProxyUrl(redirectUrl);
    }

    return value;
  } catch {
    return value;
  }
}

function encodeCrossOriginProxyUrl(targetUrl: URL): string {
  return `${CROSS_ORIGIN_PROXY_PATH}?url=${encodeURIComponent(targetUrl.toString())}`;
}

function rewriteSetCookieForProxy(
  value: string | string[] | undefined
): string | string[] | undefined {
  if (Array.isArray(value)) {
    return value.map(rewriteSetCookieValueForProxy);
  }

  if (typeof value === "string") {
    return rewriteSetCookieValueForProxy(value);
  }

  return value;
}

function rewriteSetCookieValueForProxy(value: string): string {
  return value
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      const attributeName = part.split("=")[0]?.trim().toLowerCase();
      return attributeName !== "domain" && attributeName !== "secure";
    })
    .join("; ");
}

function serializeHeaders(
  headers: http.IncomingHttpHeaders | http.OutgoingHttpHeaders
): Array<{ name: string; value: string }> {
  return Object.entries(headers)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => ({
      name,
      value: Array.isArray(value) ? value.join("\n") : String(value),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function shouldPreviewNetworkBody(headers: http.IncomingHttpHeaders): boolean {
  const contentType = getHeaderValue(headers["content-type"])?.toLowerCase() || "";

  return (
    contentType.includes("json") ||
    contentType.includes("text/") ||
    contentType.includes("javascript") ||
    contentType.includes("xml") ||
    contentType.includes("x-www-form-urlencoded")
  );
}

function capturePreviewChunk(
  chunks: Buffer[],
  chunk: Buffer,
  totalBytes: number,
  alreadyTruncated: boolean
): boolean {
  if (alreadyTruncated) {
    return true;
  }

  const currentBytes = chunks.reduce((sum, value) => sum + value.byteLength, 0);
  const remainingBytes = NETWORK_PREVIEW_LIMIT_BYTES - currentBytes;

  if (remainingBytes <= 0) {
    return true;
  }

  if (chunk.byteLength <= remainingBytes) {
    chunks.push(Buffer.from(chunk));
    return totalBytes > NETWORK_PREVIEW_LIMIT_BYTES;
  }

  chunks.push(Buffer.from(chunk.subarray(0, remainingBytes)));
  return true;
}

function makeNetworkBodyPreview(
  chunks: Buffer[],
  contentType: string | undefined,
  headers?: http.IncomingHttpHeaders
): string | undefined {
  if (chunks.length === 0) {
    return undefined;
  }

  let body: Buffer<ArrayBufferLike> = Buffer.concat(chunks);

  if (headers) {
    try {
      body = decodeResponseBody(body, getHeaderValue(headers["content-encoding"]));
    } catch {
      // Keep the raw preview when decoding is not possible.
    }
  }

  const charset = /charset=([^;]+)/i.exec(contentType || "")?.[1]?.trim().toLowerCase();

  if (charset && charset !== "utf-8" && charset !== "utf8") {
    return body.toString("latin1");
  }

  return body.toString("utf8");
}

function normalizeNetworkHost(hostname: string): string {
  return stripIpv6Brackets(hostname);
}

function isSecureProxyProtocol(protocol: string): boolean {
  return protocol === "https:" || protocol === "wss:";
}

function stripIpv6Brackets(value: string): string {
  return value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
}

function shouldInjectDevtoolsIntoResponse(headers: http.IncomingHttpHeaders): boolean {
  const contentType = getHeaderValue(headers["content-type"])?.toLowerCase() || "";
  const contentEncoding = getHeaderValue(headers["content-encoding"]);

  return contentType.includes("text/html") && isSupportedHtmlEncoding(contentEncoding);
}

function isLikelyHtmlResponse(headers: http.IncomingHttpHeaders): boolean {
  const contentType = getHeaderValue(headers["content-type"])?.toLowerCase() || "";

  return contentType.includes("text/html");
}

function stripHeadersForHtmlInjection(headers: http.OutgoingHttpHeaders): void {
  deleteHeaderCaseInsensitive(headers, "content-length");
  deleteHeaderCaseInsensitive(headers, "transfer-encoding");
  deleteHeaderCaseInsensitive(headers, "content-encoding");
  deleteHeaderCaseInsensitive(headers, "content-security-policy");
  deleteHeaderCaseInsensitive(headers, "content-security-policy-report-only");
}

function isSupportedHtmlEncoding(contentEncoding: string | undefined): boolean {
  if (!contentEncoding) {
    return true;
  }

  const encoding = contentEncoding.toLowerCase().trim();

  return encoding === "gzip" || encoding === "x-gzip" || encoding === "deflate" || encoding === "br";
}

function decodeResponseBody(body: Buffer, contentEncoding: string | undefined): Buffer {
  if (!contentEncoding) {
    return body;
  }

  const encoding = contentEncoding.toLowerCase().trim();

  if (encoding === "gzip" || encoding === "x-gzip") {
    return zlib.gunzipSync(body);
  }

  if (encoding === "deflate") {
    return zlib.inflateSync(body);
  }

  if (encoding === "br") {
    return zlib.brotliDecompressSync(body);
  }

  throw new Error(`Unsupported content encoding: ${contentEncoding}`);
}

function deleteHeaderCaseInsensitive(headers: http.OutgoingHttpHeaders, headerName: string): void {
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === headerName) {
      delete headers[name];
    }
  }
}

function injectDevtoolsIntoHtml(sourceHtml: string, targetOrigin: URL): string {
  const script = getInjectedDevtoolsScript(targetOrigin);
  const html = stripHtmlCspMeta(sourceHtml);
  const headOpenPattern = /<head\b[^>]*>/i;
  const bodyClosePattern = /<\/body\s*>/i;
  const htmlClosePattern = /<\/html\s*>/i;

  if (headOpenPattern.test(html)) {
    return html.replace(headOpenPattern, `$&${script}`);
  }

  if (bodyClosePattern.test(html)) {
    return html.replace(bodyClosePattern, `${script}$&`);
  }

  if (htmlClosePattern.test(html)) {
    return html.replace(htmlClosePattern, `${script}$&`);
  }

  return `${html}${script}`;
}

function stripHtmlCspMeta(sourceHtml: string): string {
  return sourceHtml.replace(
    /<meta\b[^>]*http-equiv=["']?content-security-policy["']?[^>]*>/gi,
    ""
  );
}

function getInjectedDevtoolsScript(targetOrigin: URL): string {
  const targetOriginJson = escapeScriptJson(targetOrigin.origin);
  const crossOriginProxyPathJson = escapeScriptJson(CROSS_ORIGIN_PROXY_PATH);

  return `<script>
(() => {
  if (window.__KKY_BROWSER_DEVTOOLS__) {
    return;
  }

  window.__KKY_BROWSER_DEVTOOLS__ = true;
  let selectedElement = null;
  let outlineElement = null;
  let inspectModeEnabled = false;
  let inspectSelectionPinned = false;
  let nextElementId = 1;
  let lastHoverNodeId = "";
  const kkyTargetOrigin = ${targetOriginJson};
  const kkyCrossOriginProxyPath = ${crossOriginProxyPathJson};
  const elementIds = new WeakMap();
  const elementsById = new Map();
  const nativeConsoleWarn = console && typeof console.warn === "function"
    ? console.warn.bind(console)
    : () => {};

  const post = (payload) => {
    try {
      window.parent.postMessage({ source: "kky-browser-devtools", ...payload }, "*");
    } catch (error) {
      nativeConsoleWarn("Chromelike Browser postMessage failed", error);
    }
  };

  const parseTargetOrigin = () => {
    try {
      return new URL(kkyTargetOrigin);
    } catch {
      return null;
    }
  };

  const kkyTargetOriginUrl = parseTargetOrigin();
  let lastPostedLocationHref = "";

  const getTargetHref = () => {
    if (!kkyTargetOriginUrl) {
      return window.location.href;
    }

    try {
      const current = new URL(window.location.href);

      if (current.pathname === kkyCrossOriginProxyPath) {
        return current.searchParams.get("url") || window.location.href;
      }

      const targetUrl = new URL(kkyTargetOriginUrl.toString());
      targetUrl.pathname = current.pathname;
      targetUrl.search = current.search;
      targetUrl.hash = current.hash;
      return targetUrl.toString();
    } catch {
      return window.location.href;
    }
  };

  const postLocationChanged = (reason, replaceHistory) => {
    const href = getTargetHref();

    if (href === lastPostedLocationHref && reason !== "ready") {
      return;
    }

    lastPostedLocationHref = href;
    post({
      type: "locationChanged",
      href,
      rawHref: window.location.href,
      reason,
      replaceHistory: Boolean(replaceHistory),
      timestamp: Date.now(),
    });
  };

  const patchHistoryNavigation = () => {
    try {
      const originalPushState = history.pushState;
      const originalReplaceState = history.replaceState;

      history.pushState = function patchedPushState(...args) {
        const result = originalPushState.apply(this, args);
        window.setTimeout(() => postLocationChanged("pushState", false), 0);
        return result;
      };

      history.replaceState = function patchedReplaceState(...args) {
        const result = originalReplaceState.apply(this, args);
        window.setTimeout(() => postLocationChanged("replaceState", true), 0);
        return result;
      };
    } catch (error) {
      post({
        type: "devtoolsWarning",
        message: "History 패치 실패",
        detail: error && error.message ? error.message : String(error),
      });
    }

    window.addEventListener("popstate", () => postLocationChanged("popstate", true));
    window.addEventListener("hashchange", () => postLocationChanged("hashchange", false));
    window.addEventListener("pageshow", () => postLocationChanged("pageshow", true));
    window.setInterval(() => postLocationChanged("poll", true), 750);
  };

  const isLoopbackHostname = (hostname) => {
    const value = String(hostname || "").replace(/^\\[|\\]$/g, "").toLowerCase();
    return value === "localhost" ||
      value === "0.0.0.0" ||
      value === "::1" ||
      /^127(?:\\.\\d{1,3}){3}$/.test(value);
  };

  const getEffectivePort = (protocol, port) => {
    if (port) {
      return String(port);
    }

    if (protocol === "https:" || protocol === "wss:") {
      return "443";
    }

    if (protocol === "http:" || protocol === "ws:") {
      return "80";
    }

    return "";
  };

  const getTargetProtocol = (transport) => {
    if (transport === "websocket") {
      return kkyTargetOriginUrl && kkyTargetOriginUrl.protocol === "https:" ? "wss:" : "ws:";
    }

    return kkyTargetOriginUrl ? kkyTargetOriginUrl.protocol : "";
  };

  const isSameTargetUrl = (url, transport) => {
    if (!kkyTargetOriginUrl) {
      return false;
    }

    const targetProtocol = getTargetProtocol(transport);
    const sameProtocol = url.protocol === targetProtocol;
    const samePort =
      getEffectivePort(url.protocol, url.port) ===
      getEffectivePort(targetProtocol, kkyTargetOriginUrl.port);
    const sameHost =
      url.hostname === kkyTargetOriginUrl.hostname ||
      (isLoopbackHostname(url.hostname) && isLoopbackHostname(kkyTargetOriginUrl.hostname));

    return sameProtocol && samePort && sameHost;
  };

  const isProxyableLoopbackUrl = (url, transport) => {
    if (!isLoopbackHostname(url.hostname)) {
      return false;
    }

    if (transport === "websocket") {
      return url.protocol === "ws:" || url.protocol === "wss:";
    }

    return url.protocol === "http:" || url.protocol === "https:";
  };

  const toCrossOriginProxyUrl = (url, transport) => {
    const proxyUrl = new URL(window.location.href);

    if (transport === "websocket") {
      proxyUrl.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    }

    proxyUrl.pathname = kkyCrossOriginProxyPath;
    proxyUrl.search = "?url=" + encodeURIComponent(url.toString());
    proxyUrl.hash = "";

    if (transport === "websocket") {
      return proxyUrl.toString();
    }

    return proxyUrl.pathname + proxyUrl.search;
  };

  const rewriteTargetUrl = (value, transport) => {
    if (!kkyTargetOriginUrl || value === undefined || value === null) {
      return value;
    }

    try {
      const parsedUrl = new URL(String(value), window.location.href);

      if (parsedUrl.origin === window.location.origin) {
        return value;
      }

      if (!isProxyableLoopbackUrl(parsedUrl, transport)) {
        return value;
      }

      if (!isSameTargetUrl(parsedUrl, transport)) {
        return toCrossOriginProxyUrl(parsedUrl, transport);
      }

      if (transport === "websocket" || parsedUrl.protocol === "ws:" || parsedUrl.protocol === "wss:") {
        const proxyUrl = new URL(window.location.href);
        proxyUrl.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        proxyUrl.pathname = parsedUrl.pathname;
        proxyUrl.search = parsedUrl.search;
        proxyUrl.hash = parsedUrl.hash;
        return proxyUrl.toString();
      }

      return parsedUrl.pathname + parsedUrl.search + parsedUrl.hash;
    } catch {
      return value;
    }
  };

  const serializeConsoleValue = (value) => {
    const type = typeof value;

    if (value instanceof Error) {
      return { type: "error", value: value.stack || value.message || String(value) };
    }

    if (typeof Element !== "undefined" && value instanceof Element) {
      let label = "<" + value.tagName.toLowerCase();

      if (value.id) {
        label += "#" + value.id;
      }

      if (value.classList && value.classList.length > 0) {
        label += "." + Array.from(value.classList).slice(0, 4).join(".");
      }

      label += ">";
      return { type: "element", value: label };
    }

    if (type === "string" || type === "number" || type === "boolean" || value === null || value === undefined) {
      return { type, value: String(value) };
    }

    if (type === "bigint") {
      return { type, value: String(value) + "n" };
    }

    if (type === "function") {
      return { type, value: value.name ? "[Function " + value.name + "]" : "[Function]" };
    }

    try {
      const seen = new WeakSet();
      const json = JSON.stringify(
        value,
        (_key, nextValue) => {
          if (typeof nextValue === "bigint") {
            return String(nextValue) + "n";
          }

          if (typeof nextValue === "object" && nextValue !== null) {
            if (seen.has(nextValue)) {
              return "[Circular]";
            }

            seen.add(nextValue);
          }

          return nextValue;
        },
        2
      );

      return { type: "object", value: json || String(value) };
    } catch {
      return { type: "object", value: String(value) };
    }
  };

  const postConsoleEntry = (level, args) => {
    post({
      type: "consoleEntry",
      level,
      args: Array.from(args || []).map(serializeConsoleValue),
      href: getTargetHref(),
      rawHref: window.location.href,
      timestamp: Date.now(),
    });
  };

  const postProxyRewriteNotice = (kind, fromUrl, toUrl) => {
    if (fromUrl === toUrl) {
      return;
    }

    postConsoleEntry("info", [
      "Chromelike Browser",
      kind + " URL을 로컬 프록시로 보정했습니다.",
      String(fromUrl),
      "->",
      String(toUrl),
    ]);
  };

  try {
    for (const level of ["log", "info", "warn", "error", "debug"]) {
      const original = console[level];

      if (typeof original !== "function") {
        continue;
      }

      console[level] = function patchedConsoleMethod(...args) {
        postConsoleEntry(level, args);
        return original.apply(console, args);
      };
    }
  } catch (error) {
    nativeConsoleWarn("Chromelike Browser console patch failed", error);
  }

  window.addEventListener("error", (event) => {
    const detail = event.filename
      ? event.filename + ":" + (event.lineno || 0) + ":" + (event.colno || 0)
      : "";
    postConsoleEntry("error", [event.message || "Uncaught error", detail, event.error || ""]);
  });

  window.addEventListener("unhandledrejection", (event) => {
    postConsoleEntry("error", ["Unhandled Promise rejection", event.reason || ""]);
  });

  patchHistoryNavigation();
  post({ type: "devtoolsReady", href: getTargetHref(), rawHref: window.location.href });
  postLocationChanged("ready", false);

  const getElementId = (element) => {
    if (!elementIds.has(element)) {
      const id = "node-" + nextElementId++;
      elementIds.set(element, id);
      elementsById.set(id, element);
    }

    return elementIds.get(element);
  };

  const cssPath = (element) => {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) {
      return "";
    }

    const parts = [];
    let current = element;

    while (current && current.nodeType === Node.ELEMENT_NODE && parts.length < 8) {
      let selector = current.tagName.toLowerCase();

      if (current.id) {
        selector += "#" + current.id;
        parts.unshift(selector);
        break;
      }

      const className = Array.from(current.classList || []).slice(0, 3).join(".");

      if (className) {
        selector += "." + className;
      }

      const parent = current.parentElement;

      if (parent) {
        const siblings = Array.from(parent.children).filter((child) => child.tagName === current.tagName);

        if (siblings.length > 1) {
          selector += ":nth-of-type(" + (siblings.indexOf(current) + 1) + ")";
        }
      }

      parts.unshift(selector);
      current = parent;
    }

    return parts.join(" > ");
  };

  const describeElement = (element) => {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) {
      return null;
    }

    const rect = element.getBoundingClientRect();
    const nodeId = getElementId(element);

    return {
      nodeId,
      tag: element.tagName.toLowerCase(),
      id: element.id || "",
      classes: Array.from(element.classList || []),
      path: cssPath(element),
      text: (element.innerText || element.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 160),
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      attributes: Array.from(element.attributes || []).slice(0, 20).map((attribute) => ({
        name: attribute.name,
        value: attribute.value,
      })),
    };
  };

  const nodeToTree = (node, depth = 0) => {
    if (!node || depth > 80 || lastDomNodeCount > 15000) {
      return null;
    }

    lastDomNodeCount += 1;

    if (node.nodeType === Node.DOCUMENT_TYPE_NODE) {
      return {
        type: "doctype",
        name: node.name || "html",
        publicId: node.publicId || "",
        systemId: node.systemId || "",
        children: [],
      };
    }

    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent || "").trim().replace(/\\s+/g, " ");
      return text ? { type: "text", text: text.slice(0, 140), children: [] } : null;
    }

    if (node.nodeType === Node.COMMENT_NODE) {
      const text = (node.textContent || "").trim().replace(/\\s+/g, " ");
      return text ? { type: "comment", text: text.slice(0, 140), children: [] } : null;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return null;
    }

    const element = node;
    const children = Array.from(element.childNodes)
      .map((child) => {
        try {
          return nodeToTree(child, depth + 1);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .slice(0, 220);

    return {
      type: "element",
      nodeId: getElementId(element),
      tag: element.tagName.toLowerCase(),
      id: element.id || "",
      classes: Array.from(element.classList || []).slice(0, 8),
      path: cssPath(element),
      attributes: Array.from(element.attributes || []).slice(0, 30).map((attribute) => ({
        name: attribute.name,
        value: attribute.value,
      })),
      children,
    };
  };

  const ensureOutline = () => {
    if (outlineElement) {
      return outlineElement;
    }

    outlineElement = document.createElement("div");
    outlineElement.style.position = "fixed";
    outlineElement.style.zIndex = "2147483647";
    outlineElement.style.pointerEvents = "none";
    outlineElement.style.border = "2px solid #1f8fff";
    outlineElement.style.background = "rgba(31, 143, 255, 0.12)";
    outlineElement.style.display = "none";
    document.documentElement.appendChild(outlineElement);
    return outlineElement;
  };

  const updateOutline = (element) => {
    const outline = ensureOutline();

    if (!element) {
      outline.style.display = "none";
      return;
    }

    const rect = element.getBoundingClientRect();
    outline.style.display = "block";
    outline.style.left = rect.left + "px";
    outline.style.top = rect.top + "px";
    outline.style.width = rect.width + "px";
    outline.style.height = rect.height + "px";
  };

  const clearOutline = () => {
    selectedElement = null;
    inspectSelectionPinned = false;
    lastHoverNodeId = "";

    if (outlineElement) {
      outlineElement.style.display = "none";
    }
  };

  const clearPreviewOutline = () => {
    lastHoverNodeId = "";

    if (inspectSelectionPinned && selectedElement) {
      updateOutline(selectedElement);
      return;
    }

    if (outlineElement) {
      selectedElement = null;
      outlineElement.style.display = "none";
    }
  };

  const setInspectMode = (enabled) => {
    inspectModeEnabled = Boolean(enabled);
    inspectSelectionPinned = false;

    if (!inspectModeEnabled) {
      clearOutline();
    }
  };

  let lastDomNodeCount = 0;

  const sendDomTree = () => {
    try {
      lastDomNodeCount = 0;
      const children = [];

      if (document.doctype) {
        children.push(nodeToTree(document.doctype));
      }

      if (document.documentElement) {
        children.push(nodeToTree(document.documentElement));
      }

      post({
        type: "domTree",
        tree: { type: "document", children: children.filter(Boolean) },
        nodeCount: lastDomNodeCount,
        href: getTargetHref(),
        rawHref: window.location.href,
      });
    } catch (error) {
      post({
        type: "devtoolsWarning",
        message: "DOM 트리 수집 실패",
        detail: error && error.message ? error.message : String(error),
      });
    }
  };

  const scheduleDomTreeSends = () => {
    sendDomTree();

    for (const delay of [100, 350, 1000, 2500]) {
      window.setTimeout(sendDomTree, delay);
    }
  };

  const readClientCookies = () => {
    return (document.cookie || "")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name, ...valueParts] = part.split("=");
        return {
          name,
          value: valueParts.join("="),
          domain: window.location.hostname,
          path: "/",
          httpOnly: false,
          secure: window.location.protocol === "https:",
          sameSite: "",
          hostOnly: true,
          source: "document",
        };
      });
  };

  const sendClientCookies = () => {
    post({ type: "clientCookies", cookies: readClientCookies(), href: getTargetHref(), rawHref: window.location.href });
  };

  const formatClientCookieString = (cookie) => {
    const parts = [
      encodeURIComponent(cookie.name) + "=" + encodeURIComponent(cookie.value || ""),
      "path=" + (cookie.path || "/"),
    ];

    if (cookie.expires) {
      parts.push("expires=" + new Date(cookie.expires).toUTCString());
    }

    if (cookie.sameSite) {
      parts.push("SameSite=" + cookie.sameSite);
    }

    if (cookie.secure) {
      parts.push("Secure");
    }

    return parts.join("; ");
  };

  let networkSequence = 0;

  const postNetwork = (payload) => {
    post({ type: "networkRequest", ...payload });
  };

  const getRequestUrl = (input) => {
    if (typeof input === "string") {
      return input;
    }

    if (input && typeof input.url === "string") {
      return input.url;
    }

    return String(input || "");
  };

  const getRequestMethod = (input, init) => {
    return (init && init.method) || (input && input.method) || "GET";
  };

  const getRequestDomain = (url) => {
    try {
      return new URL(url, window.location.href).hostname;
    } catch {
      return window.location.hostname;
    }
  };

  const rewriteFetchInput = (input) => {
    const originalUrl = getRequestUrl(input);
    const rewrittenUrl = rewriteTargetUrl(originalUrl, "http");

    if (String(rewrittenUrl) === String(originalUrl)) {
      return {
        input,
        url: originalUrl,
        originalUrl,
        rewritten: false,
      };
    }

    if (typeof Request === "function" && input instanceof Request) {
      try {
        return {
          input: new Request(rewrittenUrl, input),
          url: String(rewrittenUrl),
          originalUrl,
          rewritten: true,
        };
      } catch {
        return {
          input,
          url: originalUrl,
          originalUrl,
          rewritten: false,
        };
      }
    }

    return {
      input: rewrittenUrl,
      url: String(rewrittenUrl),
      originalUrl,
      rewritten: true,
    };
  };

  try {
    if (typeof window.fetch === "function") {
      const originalFetch = window.fetch.bind(window);

      window.fetch = (...args) => {
        const input = args[0];
        const init = args[1] || {};
        const id = "client-fetch-" + (++networkSequence);
        const rewrittenRequest = rewriteFetchInput(input);
        const url = rewrittenRequest.url;
        const method = getRequestMethod(input, init);
        const startedAt = Date.now();

        if (rewrittenRequest.rewritten) {
          postProxyRewriteNotice("fetch", rewrittenRequest.originalUrl, rewrittenRequest.url);
        }

        postNetwork({
          phase: "start",
          id,
          method,
          url,
          path: url,
          domain: getRequestDomain(url),
          resourceType: "fetch",
          initiator: "fetch",
          timestamp: startedAt,
        });

        return originalFetch(rewrittenRequest.input, ...args.slice(1))
          .then((response) => {
            const contentLength = response.headers && response.headers.get ? Number(response.headers.get("content-length")) : undefined;
            postNetwork({
              phase: "headers",
              id,
              statusCode: response.status,
              statusText: response.statusText,
              sizeBytes: Number.isFinite(contentLength) ? contentLength : undefined,
              durationMs: Date.now() - startedAt,
            });
            postNetwork({
              phase: "done",
              id,
              durationMs: Date.now() - startedAt,
            });
            return response;
          })
          .catch((error) => {
            postNetwork({
              phase: "error",
              id,
              error: error && error.message ? error.message : String(error),
              durationMs: Date.now() - startedAt,
            });
            throw error;
          });
      };
    }
  } catch (error) {
    post({ type: "devtoolsWarning", message: "fetch 패치 실패", detail: error && error.message ? error.message : String(error) });
  }

  try {
    if (window.XMLHttpRequest) {
      const OriginalXMLHttpRequest = window.XMLHttpRequest;

      window.XMLHttpRequest = function PatchedXMLHttpRequest() {
        const xhr = new OriginalXMLHttpRequest();
        const id = "client-xhr-" + (++networkSequence);
        let method = "GET";
        let url = "";
        let startedAt = 0;
        const originalOpen = xhr.open;
        const originalSend = xhr.send;

        xhr.open = function patchedOpen(nextMethod, nextUrl, ...rest) {
          method = nextMethod || "GET";
          const originalUrl = String(nextUrl || "");
          const rewrittenUrl = rewriteTargetUrl(originalUrl, "http");
          url = String(rewrittenUrl || "");

          if (url !== originalUrl) {
            postProxyRewriteNotice("XMLHttpRequest", originalUrl, url);
          }

          return originalOpen.call(xhr, nextMethod, rewrittenUrl, ...rest);
        };

        xhr.send = function patchedSend(...sendArgs) {
          startedAt = Date.now();
          postNetwork({
            phase: "start",
            id,
            method,
            url,
            path: url,
            domain: getRequestDomain(url),
            resourceType: "xhr",
            initiator: "XMLHttpRequest",
            timestamp: startedAt,
          });
          return originalSend.apply(xhr, sendArgs);
        };

        xhr.addEventListener("loadend", () => {
        postNetwork({
          phase: "headers",
          id,
          statusCode: xhr.status,
          statusText: xhr.statusText,
          sizeBytes: Number(xhr.getResponseHeader("content-length")) || undefined,
          durationMs: Date.now() - startedAt,
        });
          postNetwork({
            phase: "done",
            id,
            durationMs: Date.now() - startedAt,
          });
        });
        xhr.addEventListener("error", () => {
          postNetwork({
            phase: "error",
            id,
            error: "XMLHttpRequest error",
            durationMs: Date.now() - startedAt,
          });
        });
        xhr.addEventListener("timeout", () => {
          postNetwork({
            phase: "error",
            id,
            error: "XMLHttpRequest timeout",
            durationMs: Date.now() - startedAt,
          });
        });
        xhr.addEventListener("abort", () => {
          postNetwork({
            phase: "error",
            id,
            error: "XMLHttpRequest aborted",
            durationMs: Date.now() - startedAt,
          });
        });

        return xhr;
      };

      window.XMLHttpRequest.prototype = OriginalXMLHttpRequest.prototype;

      for (const key of ["UNSENT", "OPENED", "HEADERS_RECEIVED", "LOADING", "DONE"]) {
        window.XMLHttpRequest[key] = OriginalXMLHttpRequest[key];
      }
    }
  } catch (error) {
    post({ type: "devtoolsWarning", message: "XMLHttpRequest 패치 실패", detail: error && error.message ? error.message : String(error) });
  }

  try {
    if (typeof window.WebSocket === "function") {
      const OriginalWebSocket = window.WebSocket;

      window.WebSocket = function PatchedWebSocket(url, protocols) {
        const originalUrl = String(url || "");
        const rewrittenUrl = rewriteTargetUrl(originalUrl, "websocket");

        if (String(rewrittenUrl) !== originalUrl) {
          postProxyRewriteNotice("WebSocket", originalUrl, rewrittenUrl);
        }

        return protocols === undefined
          ? new OriginalWebSocket(rewrittenUrl)
          : new OriginalWebSocket(rewrittenUrl, protocols);
      };
      window.WebSocket.prototype = OriginalWebSocket.prototype;

      for (const key of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) {
        window.WebSocket[key] = OriginalWebSocket[key];
      }
    }
  } catch (error) {
    post({ type: "devtoolsWarning", message: "WebSocket 패치 실패", detail: error && error.message ? error.message : String(error) });
  }

  try {
    if (typeof window.EventSource === "function") {
      const OriginalEventSource = window.EventSource;

      window.EventSource = function PatchedEventSource(url, options) {
        const originalUrl = String(url || "");
        const rewrittenUrl = rewriteTargetUrl(originalUrl, "http");

        if (String(rewrittenUrl) !== originalUrl) {
          postProxyRewriteNotice("EventSource", originalUrl, rewrittenUrl);
        }

        return new OriginalEventSource(rewrittenUrl, options);
      };
      window.EventSource.prototype = OriginalEventSource.prototype;
    }
  } catch (error) {
    post({ type: "devtoolsWarning", message: "EventSource 패치 실패", detail: error && error.message ? error.message : String(error) });
  }

  document.addEventListener("mousemove", (event) => {
    if (!inspectModeEnabled || inspectSelectionPinned) {
      return;
    }

    const element = event.target;

    if (!(element instanceof Element) || element === outlineElement) {
      return;
    }

    const nodeId = getElementId(element);

    if (nodeId === lastHoverNodeId) {
      return;
    }

    lastHoverNodeId = nodeId;
    selectedElement = element;
    updateOutline(element);
    post({ type: "elementHover", element: describeElement(element) });
  }, true);

  document.addEventListener("click", (event) => {
    if (!inspectModeEnabled || !selectedElement) {
      return;
    }

    inspectSelectionPinned = true;
    inspectModeEnabled = false;
    event.preventDefault();
    event.stopPropagation();
    sendDomTree();
    post({ type: "elementPinned", element: describeElement(selectedElement) });
  }, true);

  window.addEventListener("message", (event) => {
    const message = event.data;

    if (!message || message.source !== "kky-browser-panel") {
      return;
    }

    if (message.type === "highlightNode") {
      const element = elementsById.get(message.nodeId);

      if (element) {
        if (message.pin) {
          selectedElement = element;
          inspectSelectionPinned = true;
          updateOutline(element);
          post({ type: "elementPinned", element: describeElement(element) });
        } else {
          if (!inspectSelectionPinned) {
            selectedElement = element;
          }

          updateOutline(element);
          post({ type: "elementHover", element: describeElement(element), reason: message.reason || "" });
        }
      }
    }

    if (message.type === "clearHighlight") {
      clearOutline();
    }

    if (message.type === "clearPreviewHighlight") {
      clearPreviewOutline();
    }

    if (message.type === "setInspectMode") {
      setInspectMode(Boolean(message.enabled));
    }

    if (message.type === "requestDomTree") {
      scheduleDomTreeSends();
    }

    if (message.type === "listClientCookies") {
      sendClientCookies();
    }

    if (message.type === "setClientCookie" && message.cookie && !message.cookie.httpOnly) {
      document.cookie = formatClientCookieString(message.cookie);
      sendClientCookies();
    }

    if (message.type === "deleteClientCookie" && message.name) {
      document.cookie =
        encodeURIComponent(message.name) +
        "=; path=" +
        (message.path || "/") +
        "; expires=Thu, 01 Jan 1970 00:00:00 GMT";
      sendClientCookies();
    }
  });

  const observer = new MutationObserver(() => {
    clearTimeout(window.__KKY_BROWSER_DOM_TREE_TIMER__);
    window.__KKY_BROWSER_DOM_TREE_TIMER__ = setTimeout(sendDomTree, 250);
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      scheduleDomTreeSends();
      sendClientCookies();
    }, { once: true });
  } else {
    scheduleDomTreeSends();
    sendClientCookies();
  }

  window.addEventListener("load", () => {
    scheduleDomTreeSends();
  }, { once: true });

  window.setInterval(sendClientCookies, 2000);
})();
</script>`;
}

function getWebviewHtml(
  webview: vscode.Webview,
  targetUrl: URL,
  bookmarks: StoredBookmarkItem[]
): string {
  const nonce = getNonce();
  const initialUrl = escapeScriptJson(targetUrl.toString());
  const initialBookmarks = escapeScriptJson(bookmarks);
  const autoReloadLocalOnly = getAutoReloadLocalOnly() ? "true" : "false";

  return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8">
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; frame-src http: https:; img-src ${webview.cspSource} data: http: https:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';"
  >
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    html,
    body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--vscode-editor-background);
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family);
    }

    .browser-shell {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
      min-width: 0;
    }

    .browser-main {
      display: flex;
      flex: 1 1 auto;
      min-width: 0;
      min-height: 0;
    }

    .toolbar {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      padding: 6px;
      box-sizing: border-box;
      border-bottom: 1px solid var(--vscode-panel-border);
      background: var(--vscode-sideBar-background);
    }

    .bookmarks-bar {
      position: relative;
      z-index: 20;
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 5px;
      min-height: 30px;
      padding: 4px 6px;
      box-sizing: border-box;
      border-bottom: 1px solid var(--vscode-panel-border);
      background: var(--vscode-sideBar-background);
      overflow: visible;
    }

    .bookmark-actions {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex: 0 0 auto;
    }

    .bookmark-list {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px;
      flex: 1 1 auto;
      min-width: 0;
      overflow: visible;
    }

    .bookmark-entry,
    .bookmark-folder {
      position: relative;
      display: inline-flex;
      align-items: center;
      flex: 0 0 auto;
      min-width: 0;
    }

    .bookmark-action,
    .bookmark-button,
    .bookmark-folder-button,
    .bookmark-remove,
    .bookmark-menu-button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 22px;
      border: 1px solid transparent;
      border-radius: 4px;
      background: transparent;
      color: var(--vscode-foreground);
      font: inherit;
      font-size: 11px;
      cursor: pointer;
      white-space: nowrap;
    }

    .bookmark-action,
    .bookmark-button,
    .bookmark-folder-button {
      max-width: 180px;
      padding: 0 7px;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .bookmark-action {
      border-color: var(--vscode-button-border, transparent);
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }

    .bookmark-button:hover,
    .bookmark-folder-button:hover,
    .bookmark-menu-button:hover,
    .bookmark-folder.open > .bookmark-folder-button {
      background: var(--vscode-list-hoverBackground);
    }

    .bookmark-remove {
      width: 18px;
      min-width: 18px;
      padding: 0;
      color: var(--vscode-descriptionForeground);
      opacity: 0.72;
    }

    .bookmark-remove:hover {
      color: var(--vscode-inputValidation-errorForeground);
      background: var(--vscode-list-hoverBackground);
      opacity: 1;
    }

    .bookmark-empty {
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      white-space: nowrap;
    }

    .bookmark-menu {
      position: absolute;
      top: calc(100% + 3px);
      left: 0;
      z-index: 100;
      display: none;
      min-width: 280px;
      max-width: min(420px, 90vw);
      max-height: 360px;
      padding: 4px;
      box-sizing: border-box;
      overflow: auto;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      background: var(--vscode-editor-background);
      box-shadow: 0 8px 20px rgba(0, 0, 0, 0.22);
    }

    .bookmark-folder.open > .bookmark-menu {
      display: block;
    }

    .bookmark-menu-row {
      display: flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
      min-height: 24px;
    }

    .bookmark-menu-row.folder-row {
      color: var(--vscode-descriptionForeground);
      font-weight: 600;
    }

    .bookmark-menu-row.actions {
      padding-bottom: 4px;
      margin-bottom: 4px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }

    .bookmark-menu-button {
      justify-content: flex-start;
      flex: 1 1 auto;
      min-width: 0;
      padding: 0 6px;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .bookmark-dialog-backdrop {
      position: fixed;
      inset: 0;
      z-index: 1000;
      display: flex;
      align-items: flex-start;
      justify-content: center;
      padding: 72px 16px 16px;
      box-sizing: border-box;
      background: rgba(0, 0, 0, 0.28);
    }

    .bookmark-dialog-backdrop[hidden] {
      display: none !important;
    }

    .bookmark-dialog {
      width: min(420px, 100%);
      padding: 14px;
      box-sizing: border-box;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      background: var(--vscode-editor-background);
      color: var(--vscode-foreground);
      box-shadow: 0 12px 28px rgba(0, 0, 0, 0.28);
    }

    .bookmark-dialog-title {
      margin-bottom: 12px;
      font-size: 13px;
      font-weight: 600;
    }

    .bookmark-dialog-field {
      display: flex;
      flex-direction: column;
      gap: 5px;
      margin-bottom: 10px;
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
    }

    .bookmark-dialog-field[hidden] {
      display: none !important;
    }

    .bookmark-dialog-input {
      height: 28px;
      padding: 0 8px;
      box-sizing: border-box;
      border: 1px solid var(--vscode-input-border);
      border-radius: 4px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font: inherit;
      font-size: 12px;
    }

    .bookmark-dialog-input:focus {
      border-color: var(--vscode-focusBorder);
      outline: 0;
    }

    .bookmark-dialog-error {
      min-height: 16px;
      color: var(--vscode-inputValidation-errorForeground);
      font-size: 11px;
    }

    .bookmark-dialog-actions {
      display: flex;
      justify-content: flex-end;
      gap: 6px;
      margin-top: 8px;
    }

    .bookmark-dialog-button {
      height: 26px;
      padding: 0 10px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 4px;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      font: inherit;
      font-size: 12px;
      cursor: pointer;
    }

    .bookmark-dialog-button.primary {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }

    .nav-button,
    .go-button,
    .toolbar-devtools-button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      height: 28px;
      min-width: 28px;
      padding: 0 8px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 4px;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      font: inherit;
      line-height: 1;
      cursor: pointer;
    }

    .nav-button {
      width: 28px;
      padding: 0;
      font-size: 15px;
    }

    .toolbar-devtools-button {
      min-width: auto;
      padding: 0 10px;
      font-size: 12px;
      white-space: nowrap;
    }

    .nav-button:hover:not(:disabled),
    .go-button:hover,
    .toolbar-devtools-button:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }

    .toolbar-devtools-button.active {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }

    .toolbar-devtools-button.has-issue {
      border-color: var(--vscode-inputValidation-errorBorder);
      background: var(--vscode-inputValidation-errorBackground);
      color: var(--vscode-inputValidation-errorForeground);
    }

    .nav-button:disabled {
      cursor: default;
      opacity: 0.45;
    }

    .address-form {
      display: flex;
      align-items: center;
      flex: 1 1 auto;
      min-width: 0;
      gap: 6px;
    }

    .address-input {
      flex: 1 1 auto;
      min-width: 72px;
      height: 28px;
      box-sizing: border-box;
      padding: 0 10px;
      border: 1px solid var(--vscode-input-border);
      border-radius: 4px;
      outline: 0;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font: inherit;
      font-size: 12px;
    }

    .address-input:focus {
      border-color: var(--vscode-focusBorder);
    }

    .frame-wrap {
      flex: 1 1 auto;
      min-width: 0;
      min-height: 0;
    }

    .diagnostics {
      display: flex;
      flex: 0 0 var(--devtools-panel-width, 420px);
      min-width: 260px;
      max-width: min(72vw, 760px);
      min-height: 0;
      border-left: 1px solid var(--vscode-panel-border);
      background: var(--vscode-sideBar-background);
    }

    .diagnostics[hidden] {
      display: none !important;
    }

    .devtools-resizer {
      flex: 0 0 5px;
      width: 5px;
      min-width: 5px;
      box-sizing: border-box;
      border-left: 1px solid var(--vscode-panel-border);
      background: transparent;
      cursor: ew-resize;
      user-select: none;
    }

    .devtools-resizer:hover,
    body.resizing-devtools .devtools-resizer {
      background: var(--vscode-list-hoverBackground);
    }

    body.resizing-devtools,
    body.resizing-devtools * {
      cursor: ew-resize !important;
      user-select: none !important;
    }

    .diagnostics-content {
      display: flex;
      flex: 1 1 auto;
      min-width: 0;
      min-height: 0;
      flex-direction: column;
    }

    .diagnostics-panel {
      --devtools-tabs-height: 31px;
      display: flex;
      flex-direction: column;
      flex: 1 1 auto;
      height: auto;
      min-height: 220px;
      max-height: none;
      min-width: 0;
      overflow: hidden;
      border-top: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editor-background);
    }

    .devtools-tabs {
      flex: 0 0 auto;
      z-index: 40;
      display: flex;
      gap: 4px;
      min-height: var(--devtools-tabs-height);
      box-sizing: border-box;
      padding: 6px 8px 0;
      border-bottom: 1px solid var(--vscode-panel-border);
      background: var(--vscode-sideBar-background);
    }

    .devtools-tab {
      height: 24px;
      padding: 0 9px;
      border: 0;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }

    .devtools-tab.active {
      border-bottom-color: var(--vscode-focusBorder);
      color: var(--vscode-foreground);
    }

    .devtools-section {
      flex: 1 1 auto;
      min-height: 0;
      min-width: 0;
      overflow: auto;
    }

    .devtools-section[hidden] {
      display: none;
    }

    #networkSection {
      flex-direction: column;
      overflow: hidden;
    }

    #networkSection:not([hidden]) {
      display: flex;
    }

    #elementsSection:not([hidden]) {
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .diagnostics-list {
      display: flex;
      flex-direction: column;
      gap: 0;
      padding: 6px 8px;
      box-sizing: border-box;
    }

    .diagnostic-entry {
      padding: 5px 0;
      border-bottom: 1px solid var(--vscode-panel-border);
      font-size: 11px;
      line-height: 1.35;
    }

    .diagnostic-entry:last-child {
      border-bottom: 0;
    }

    .diagnostic-entry.error .diagnostic-message,
    .diagnostic-entry.warning .diagnostic-message {
      color: var(--vscode-inputValidation-errorForeground);
    }

    .diagnostic-meta {
      color: var(--vscode-descriptionForeground);
      font-size: 10px;
    }

    .diagnostic-message {
      margin-top: 2px;
      color: var(--vscode-foreground);
      word-break: break-word;
    }

    .diagnostic-detail {
      margin-top: 2px;
      color: var(--vscode-descriptionForeground);
      word-break: break-word;
    }

    .network-toolbar,
    .elements-toolbar,
    .cookies-toolbar,
    .console-toolbar {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 8px;
      border-bottom: 1px solid var(--vscode-panel-border);
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
    }

    .element-inspect-button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      height: 22px;
      padding: 0 8px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 4px;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      font: inherit;
      font-size: 11px;
      cursor: pointer;
      white-space: nowrap;
    }

    .element-inspect-button.active {
      border-color: var(--vscode-focusBorder);
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }

    .elements-search {
      flex: 1 1 140px;
      min-width: 96px;
      max-width: 260px;
      height: 22px;
      padding: 0 7px;
      box-sizing: border-box;
      border: 1px solid var(--vscode-input-border);
      border-radius: 4px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font: inherit;
      font-size: 11px;
    }

    .elements-search:focus {
      border-color: var(--vscode-focusBorder);
      outline: 0;
    }

    .elements-search-button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      width: 22px;
      height: 22px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 4px;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }

    .elements-search-count {
      flex: 0 0 auto;
      min-width: 34px;
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      text-align: right;
      white-space: nowrap;
    }

    .network-toolbar,
    .cookies-toolbar,
    .console-toolbar,
    .elements-toolbar {
      flex-wrap: wrap;
      align-items: center;
      background: var(--vscode-sideBar-background);
    }

    .elements-summary {
      display: none;
    }

    .console-toolbar {
      position: sticky;
      top: 0;
      z-index: 30;
    }

    .network-control,
    .console-control {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex: 0 0 auto;
      color: var(--vscode-foreground);
      white-space: nowrap;
    }

    .network-control input[type="checkbox"] {
      margin: 0;
    }

    .console-control input[type="checkbox"] {
      margin: 0;
    }

    .network-filter,
    .console-filter {
      flex: 1 1 160px;
      min-width: 120px;
      height: 22px;
      padding: 0 8px;
      border: 1px solid var(--vscode-input-border);
      border-radius: 4px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font: inherit;
      font-size: 11px;
    }

    .network-filter:focus {
      border-color: var(--vscode-focusBorder);
      outline: 0;
    }

    .console-filter:focus {
      border-color: var(--vscode-focusBorder);
      outline: 0;
    }

    .console-button {
      height: 22px;
      padding: 0 8px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 4px;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }

    .console-list {
      display: flex;
      flex-direction: column;
      min-width: 620px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      line-height: 1.35;
    }

    .console-entry {
      display: grid;
      grid-template-columns: 76px minmax(64px, 0.35fr) minmax(0, 2.8fr) minmax(120px, 0.9fr);
      gap: 8px;
      min-height: 24px;
      padding: 5px 8px;
      box-sizing: border-box;
      border-bottom: 1px solid var(--vscode-panel-border);
      color: var(--vscode-foreground);
    }

    .console-entry.warn,
    .console-entry.warning {
      color: var(--vscode-editorWarning-foreground, #cca700);
    }

    .console-entry.error {
      color: var(--vscode-inputValidation-errorForeground);
      background: color-mix(in srgb, var(--vscode-inputValidation-errorBackground, transparent) 35%, transparent);
    }

    .console-level,
    .console-time,
    .console-source {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--vscode-descriptionForeground);
    }

    .console-message {
      min-width: 0;
      overflow: hidden;
      white-space: pre-wrap;
      word-break: break-word;
      color: inherit;
    }

    .network-type-filters {
      display: flex;
      align-items: center;
      gap: 3px;
      flex: 1 1 100%;
      min-width: 0;
      overflow-x: auto;
    }

    .network-chip {
      height: 21px;
      padding: 0 7px;
      border: 1px solid transparent;
      border-radius: 9px;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      font: inherit;
      font-size: 11px;
      cursor: pointer;
      white-space: nowrap;
    }

    .network-chip.active {
      border-color: rgba(36, 150, 80, 0.45);
      background: rgba(36, 150, 80, 0.18);
      color: var(--vscode-foreground);
    }

    .network-table {
      display: grid;
      --network-name-column-width: 260px;
      grid-template-columns:
        minmax(120px, var(--network-name-column-width))
        minmax(62px, 0.5fr)
        minmax(92px, 0.75fr)
        minmax(62px, 0.55fr)
        minmax(110px, 0.9fr)
        minmax(64px, 0.55fr)
        minmax(64px, 0.55fr)
        minmax(120px, 1fr);
      min-width: 860px;
      font-size: 11px;
    }

    .network-layout {
      display: flex;
      align-items: stretch;
      flex: 1 1 auto;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
    }

    .network-table-wrap {
      flex: 1 1 auto;
      min-width: 0;
      min-height: 0;
      overflow: auto;
    }

    .network-row,
    .network-head {
      display: contents;
    }

    .network-cell {
      min-width: 0;
      padding: 5px 8px;
      border-bottom: 1px solid var(--vscode-panel-border);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .network-head .network-cell {
      position: sticky;
      top: 0;
      z-index: 20;
      background: var(--vscode-sideBar-background);
      color: var(--vscode-descriptionForeground);
      font-weight: 600;
    }

    .network-name-head {
      position: relative;
      display: flex;
      align-items: center;
      padding-right: 14px;
    }

    .network-column-resizer {
      position: absolute;
      top: 0;
      right: -3px;
      z-index: 25;
      width: 7px;
      height: 100%;
      cursor: col-resize;
    }

    .network-column-resizer:hover,
    body.resizing-network-name .network-column-resizer {
      background: var(--vscode-focusBorder);
    }

    body.resizing-network-name,
    body.resizing-network-name * {
      cursor: col-resize !important;
      user-select: none !important;
    }

    .network-row.error .network-cell,
    .network-row.pending .network-cell.status {
      color: var(--vscode-inputValidation-errorForeground);
    }

    .network-row .network-cell {
      cursor: pointer;
    }

    .network-row.selected .network-cell {
      background: rgba(129, 199, 132, 0.28);
    }

    .network-row .network-cell.status.ok {
      color: rgba(36, 150, 80, 0.95);
    }

    .network-waterfall {
      position: relative;
      height: 12px;
      margin-top: 2px;
      overflow: hidden;
    }

    .network-waterfall-bar {
      position: absolute;
      top: 3px;
      height: 7px;
      min-width: 2px;
      background: #2fc978;
    }

    .network-waterfall-bar.pending {
      background: #111111;
    }

    .network-waterfall-bar.error {
      background: var(--vscode-inputValidation-errorForeground);
    }

    .network-details {
      display: flex;
      flex-direction: column;
      flex: 0 0 min(42%, 460px);
      min-width: 300px;
      max-width: 52%;
      min-height: 0;
      border-left: 1px solid var(--vscode-panel-border);
      background: var(--vscode-editor-background);
      font-size: 11px;
    }

    .network-details-tabs {
      flex: 0 0 auto;
      display: flex;
      gap: 4px;
      min-height: 29px;
      padding: 5px 8px 0;
      box-sizing: border-box;
      border-bottom: 1px solid var(--vscode-panel-border);
      background: var(--vscode-sideBar-background);
    }

    .network-detail-tab {
      height: 23px;
      padding: 0 9px;
      border: 0;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }

    .network-detail-tab.active {
      border-bottom-color: var(--vscode-focusBorder);
      color: var(--vscode-foreground);
    }

    .network-details-content {
      flex: 1 1 auto;
      min-height: 0;
      overflow: auto;
      padding: 8px;
      box-sizing: border-box;
      font-family: var(--vscode-editor-font-family, monospace);
      line-height: 1.45;
    }

    .network-detail-section {
      margin-bottom: 12px;
    }

    .network-detail-title {
      margin-bottom: 5px;
      color: var(--vscode-foreground);
      font-weight: 600;
    }

    .network-detail-grid {
      display: grid;
      grid-template-columns: minmax(130px, 0.4fr) minmax(0, 1.6fr);
      gap: 3px 12px;
    }

    .network-detail-key {
      min-width: 0;
      overflow: hidden;
      color: var(--vscode-descriptionForeground);
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .network-detail-value {
      min-width: 0;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .network-detail-pre {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .cookie-table {
      display: grid;
      grid-template-columns:
        minmax(130px, 1.1fr)
        minmax(190px, 2fr)
        minmax(120px, 1fr)
        minmax(72px, 0.65fr)
        minmax(132px, 0.95fr)
        minmax(52px, 0.45fr)
        minmax(70px, 0.5fr)
        minmax(58px, 0.45fr)
        minmax(82px, 0.6fr)
        minmax(72px, 0.55fr);
      min-width: 960px;
      font-size: 11px;
    }

    .cookie-row,
    .cookie-head {
      display: contents;
    }

    .cookie-cell {
      min-width: 0;
      padding: 4px 6px;
      border-bottom: 1px solid var(--vscode-panel-border);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .cookie-head .cookie-cell {
      position: sticky;
      top: var(--devtools-tabs-height);
      z-index: 20;
      background: var(--vscode-sideBar-background);
      color: var(--vscode-descriptionForeground);
      font-weight: 600;
    }

    .cookie-row.selected .cookie-cell {
      background: rgba(129, 199, 132, 0.28);
    }

    .cookie-input,
    .cookie-select {
      width: 100%;
      min-width: 0;
      height: 22px;
      box-sizing: border-box;
      border: 1px solid transparent;
      border-radius: 3px;
      background: transparent;
      color: var(--vscode-foreground);
      font: inherit;
      font-size: 11px;
    }

    .cookie-input:focus,
    .cookie-select:focus {
      border-color: var(--vscode-focusBorder);
      background: var(--vscode-input-background);
      outline: 0;
    }

    .cookie-button {
      height: 22px;
      padding: 0 8px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 4px;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }

    .cookie-origin {
      color: var(--vscode-descriptionForeground);
    }

    .cookie-table > .empty-state,
    .network-table > .empty-state {
      grid-column: 1 / -1;
      padding: 8px;
    }

    .elements-layout {
      display: block;
      flex: 1 1 auto;
      min-height: 0;
      overflow: hidden;
      background: var(--vscode-editor-background);
    }

    .elements-tree {
      height: 100%;
      min-width: 0;
      padding: 4px 0 8px;
      box-sizing: border-box;
      overflow: auto;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      line-height: 18px;
      outline: 0;
    }

    .elements-detail {
      display: none;
    }

    .dom-row {
      display: flex;
      align-items: center;
      min-width: max-content;
      height: 18px;
      padding-right: 10px;
      box-sizing: border-box;
      white-space: nowrap;
      cursor: default;
    }

    .dom-row:focus {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: -1px;
    }

    .dom-row:hover {
      background: var(--vscode-list-hoverBackground);
    }

    .dom-row.hovered {
      background: rgba(31, 143, 255, 0.22);
      outline: 1px solid rgba(31, 143, 255, 0.46);
      outline-offset: -1px;
    }

    .dom-row.selected {
      background: rgba(129, 199, 132, 0.42);
      outline: 1px solid rgba(76, 175, 80, 0.45);
      outline-offset: -1px;
    }

    .dom-row.search-match {
      background: rgba(245, 215, 66, 0.22);
      outline: 1px solid rgba(245, 215, 66, 0.45);
      outline-offset: -1px;
    }

    .dom-row.search-current {
      background: rgba(245, 160, 42, 0.34);
      outline: 1px solid rgba(245, 160, 42, 0.72);
      outline-offset: -1px;
    }

    .dom-toggle {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 14px;
      height: 18px;
      margin-right: 2px;
      border: 0;
      padding: 0;
      background: transparent;
      color: var(--vscode-descriptionForeground);
      font: inherit;
      line-height: 1;
      cursor: pointer;
    }

    .dom-toggle.empty {
      cursor: default;
      visibility: hidden;
    }

    .markup-punct,
    .attr-gap,
    .node-text,
    .node-comment,
    .node-doctype,
    .empty-state {
      color: var(--vscode-descriptionForeground);
    }

    .node-tag {
      color: var(--vscode-symbolIcon-classForeground, #116329);
    }

    .attr-name {
      color: var(--vscode-symbolIcon-propertyForeground, #994500);
    }

    .attr-gap {
      display: inline-block;
      flex: 0 0 4px;
      width: 4px;
    }

    .attr-value {
      color: var(--vscode-symbolIcon-stringForeground, #0a6b99);
    }

    .node-badge {
      margin-left: 6px;
      padding: 0 4px;
      border: 1px solid var(--vscode-badge-background);
      border-radius: 7px;
      color: var(--vscode-badge-foreground);
      background: var(--vscode-badge-background);
      font-size: 10px;
    }

    iframe {
      display: block;
      width: 100%;
      height: 100%;
      border: 0;
      background: #ffffff;
    }

    @media (max-width: 420px) {
      .toolbar {
        gap: 4px;
        padding: 5px;
      }

      .nav-button {
        width: 26px;
        min-width: 26px;
        height: 26px;
      }

      .address-input {
        height: 26px;
      }

      .go-button,
      .toolbar-devtools-button {
        display: none;
      }

      .diagnostics-panel {
        min-height: 160px;
      }

      .browser-main {
        flex-direction: column;
      }

      .diagnostics {
        flex: 0 0 auto;
        width: 100%;
        min-width: 0;
        max-width: none;
        border-top: 1px solid var(--vscode-panel-border);
        border-left: 0;
      }

      .devtools-resizer {
        width: auto;
        min-width: 0;
        height: 5px;
        min-height: 5px;
        border-top: 1px solid var(--vscode-panel-border);
        border-left: 0;
        cursor: ns-resize;
      }

      .network-layout {
        flex-direction: column;
      }

      .network-details {
        flex: 0 0 auto;
        min-width: 0;
        max-width: none;
        max-height: 45vh;
        border-top: 1px solid var(--vscode-panel-border);
        border-left: 0;
      }
    }
  </style>
</head>
<body>
  <div class="browser-shell">
    <div class="toolbar">
      <button class="nav-button" id="backButton" type="button" title="뒤로" aria-label="뒤로">&#8592;</button>
      <button class="nav-button" id="forwardButton" type="button" title="앞으로" aria-label="앞으로">&#8594;</button>
      <button class="nav-button" id="reloadButton" type="button" title="새로고침" aria-label="새로고침">&#8635;</button>
      <button class="nav-button" id="homeButton" type="button" title="홈" aria-label="홈">&#8962;</button>
      <form class="address-form" id="addressForm">
        <input class="address-input" id="addressInput" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="주소">
        <button class="go-button" type="submit" title="이동" aria-label="이동">Go</button>
      </form>
      <button class="toolbar-devtools-button" id="toolbarDevtoolsButton" type="button" title="DevTools 열기" aria-label="DevTools 열기" aria-pressed="false">DevTools</button>
    </div>
    <div class="bookmarks-bar" id="bookmarksBar">
      <div class="bookmark-actions">
        <button class="bookmark-action" id="addBookmarkButton" type="button" title="현재 페이지 즐겨찾기 추가">+ 페이지</button>
        <button class="bookmark-action" id="addBookmarkFolderButton" type="button" title="즐겨찾기 폴더 추가">+ 폴더</button>
      </div>
      <div class="bookmark-list" id="bookmarkList" aria-label="즐겨찾기"></div>
    </div>
    <div class="bookmark-dialog-backdrop" id="bookmarkDialogBackdrop" hidden>
      <form class="bookmark-dialog" id="bookmarkDialogForm">
        <div class="bookmark-dialog-title" id="bookmarkDialogTitle">즐겨찾기 추가</div>
        <label class="bookmark-dialog-field" id="bookmarkTitleField">
          <span id="bookmarkTitleLabel">이름</span>
          <input class="bookmark-dialog-input" id="bookmarkTitleInput" type="text" autocomplete="off">
        </label>
        <label class="bookmark-dialog-field" id="bookmarkUrlField">
          <span>주소</span>
          <input class="bookmark-dialog-input" id="bookmarkUrlInput" type="text" autocomplete="off" autocapitalize="off" spellcheck="false">
        </label>
        <label class="bookmark-dialog-field" id="bookmarkFolderField">
          <span id="bookmarkFolderLabel">폴더</span>
          <input class="bookmark-dialog-input" id="bookmarkFolderInput" type="text" autocomplete="off" placeholder="비워두면 즐겨찾기 바">
        </label>
        <div class="bookmark-dialog-error" id="bookmarkDialogError" role="alert"></div>
        <div class="bookmark-dialog-actions">
          <button class="bookmark-dialog-button" id="bookmarkCancelButton" type="button">취소</button>
          <button class="bookmark-dialog-button primary" type="submit">저장</button>
        </div>
      </form>
    </div>
    <div class="browser-main">
      <div class="frame-wrap">
        <iframe
          id="browserFrame"
          title="${BROWSER_NAME}"
          allow="clipboard-read; clipboard-write; fullscreen"
        ></iframe>
      </div>
      <div class="diagnostics" id="diagnosticsRoot" hidden>
        <div class="devtools-resizer" id="devtoolsResizer" role="separator" aria-orientation="vertical"></div>
        <div class="diagnostics-content">
          <div class="diagnostics-panel" id="diagnosticsPanel" hidden>
        <div class="devtools-tabs">
          <button class="devtools-tab active" id="elementsTab" type="button" data-tab="elements">요소</button>
          <button class="devtools-tab" id="consoleTab" type="button" data-tab="console">콘솔</button>
          <button class="devtools-tab" id="networkTab" type="button" data-tab="network">네트워크</button>
          <button class="devtools-tab" id="cookiesTab" type="button" data-tab="cookies">쿠키</button>
          <button class="devtools-tab" id="diagnosticsTab" type="button" data-tab="diagnostics">진단</button>
        </div>
        <section class="devtools-section" id="elementsSection">
          <div class="elements-toolbar">
            <button class="element-inspect-button" id="inspectElementButton" type="button" aria-pressed="false">추적하기</button>
            <input class="elements-search" id="elementsSearchInput" type="search" autocomplete="off" spellcheck="false" placeholder="검색">
            <button class="elements-search-button" id="previousElementSearchButton" type="button" title="이전 검색 결과" aria-label="이전 검색 결과">↑</button>
            <button class="elements-search-button" id="nextElementSearchButton" type="button" title="다음 검색 결과" aria-label="다음 검색 결과">↓</button>
            <span class="elements-search-count" id="elementsSearchCount">0/0</span>
            <span class="elements-summary" id="elementsSummary" aria-hidden="true"></span>
          </div>
          <div class="elements-layout">
            <div class="elements-tree" id="elementsTree" tabindex="0"></div>
            <div class="elements-detail" id="elementsDetail"></div>
          </div>
        </section>
        <section class="devtools-section" id="consoleSection" hidden>
          <div class="console-toolbar">
            <button class="console-button" id="clearConsoleButton" type="button">지우기</button>
            <label class="console-control">
              <input id="preserveConsoleCheckbox" type="checkbox">
              <span>로그 보존</span>
            </label>
            <input class="console-filter" id="consoleFilterInput" type="text" placeholder="필터" aria-label="콘솔 필터">
            <span id="consoleSummary">로그 0개</span>
          </div>
          <div class="console-list" id="consoleList"></div>
        </section>
        <section class="devtools-section" id="networkSection" hidden>
          <div class="network-toolbar">
            <label class="network-control">
              <input id="preserveLogCheckbox" type="checkbox">
              <span>로그 보존</span>
            </label>
            <label class="network-control">
              <input id="disableCacheCheckbox" type="checkbox">
              <span>캐시 사용 중지</span>
            </label>
            <input class="network-filter" id="networkFilterInput" type="text" placeholder="필터" aria-label="네트워크 필터">
            <span id="networkSummary">요청 0개</span>
            <div class="network-type-filters" id="networkTypeFilters">
              <button class="network-chip active" type="button" data-type="all">전체</button>
              <button class="network-chip" type="button" data-type="fetch">Fetch/XHR</button>
              <button class="network-chip" type="button" data-type="document">문서</button>
              <button class="network-chip" type="button" data-type="css">CSS</button>
              <button class="network-chip" type="button" data-type="js">JS</button>
              <button class="network-chip" type="button" data-type="font">글꼴</button>
              <button class="network-chip" type="button" data-type="image">이미지</button>
              <button class="network-chip" type="button" data-type="media">미디어</button>
              <button class="network-chip" type="button" data-type="ws">웹소켓</button>
              <button class="network-chip" type="button" data-type="other">기타</button>
            </div>
          </div>
          <div class="network-layout" id="networkLayout">
            <div class="network-table-wrap">
              <div class="network-table" id="networkTable"></div>
            </div>
            <div class="network-details" id="networkDetails" hidden>
              <div class="network-details-tabs" id="networkDetailsTabs">
                <button class="network-detail-tab active" type="button" data-detail-tab="headers">Headers</button>
                <button class="network-detail-tab" type="button" data-detail-tab="payload">Payload</button>
                <button class="network-detail-tab" type="button" data-detail-tab="preview">Preview</button>
                <button class="network-detail-tab" type="button" data-detail-tab="response">Response</button>
              </div>
              <div class="network-details-content" id="networkDetailsContent"></div>
            </div>
          </div>
        </section>
        <section class="devtools-section" id="cookiesSection" hidden>
          <div class="cookies-toolbar">
            <button class="cookie-button" id="refreshCookiesButton" type="button">새로고침</button>
            <button class="cookie-button" id="addCookieButton" type="button">추가</button>
            <button class="cookie-button" id="saveCookieButton" type="button">저장</button>
            <button class="cookie-button" id="deleteCookieButton" type="button">삭제</button>
            <span class="cookie-origin" id="cookieOriginLabel">쿠키</span>
          </div>
          <div class="cookie-table" id="cookieTable"></div>
        </section>
        <section class="devtools-section" id="diagnosticsSection" hidden>
          <div class="diagnostics-list" id="diagnosticsList"></div>
        </section>
          </div>
        </div>
      </div>
    </div>
  </div>
  <script nonce="${nonce}">
    const vscodeApi = acquireVsCodeApi();
    const homeUrl = ${initialUrl};
    const initialBookmarks = ${initialBookmarks};
    const autoReloadLocalOnly = ${autoReloadLocalOnly};
    let currentUrl = homeUrl;
    let historyEntries = [homeUrl];
    let historyIndex = 0;
    let navigationToken = 0;
    let frameRequestSequence = 0;
    let lastFrameUrl = "";
    const pendingFrameRequests = new Map();

    const frame = document.getElementById("browserFrame");
    const addressInput = document.getElementById("addressInput");
    const addressForm = document.getElementById("addressForm");
    const backButton = document.getElementById("backButton");
    const forwardButton = document.getElementById("forwardButton");
    const reloadButton = document.getElementById("reloadButton");
    const homeButton = document.getElementById("homeButton");
    const bookmarksBar = document.getElementById("bookmarksBar");
    const addBookmarkButton = document.getElementById("addBookmarkButton");
    const addBookmarkFolderButton = document.getElementById("addBookmarkFolderButton");
    const bookmarkList = document.getElementById("bookmarkList");
    const bookmarkDialogBackdrop = document.getElementById("bookmarkDialogBackdrop");
    const bookmarkDialogForm = document.getElementById("bookmarkDialogForm");
    const bookmarkDialogTitle = document.getElementById("bookmarkDialogTitle");
    const bookmarkTitleLabel = document.getElementById("bookmarkTitleLabel");
    const bookmarkTitleInput = document.getElementById("bookmarkTitleInput");
    const bookmarkUrlField = document.getElementById("bookmarkUrlField");
    const bookmarkUrlInput = document.getElementById("bookmarkUrlInput");
    const bookmarkFolderLabel = document.getElementById("bookmarkFolderLabel");
    const bookmarkFolderInput = document.getElementById("bookmarkFolderInput");
    const bookmarkDialogError = document.getElementById("bookmarkDialogError");
    const bookmarkCancelButton = document.getElementById("bookmarkCancelButton");
    const toolbarDevtoolsButton = document.getElementById("toolbarDevtoolsButton");
    const diagnosticsRoot = document.getElementById("diagnosticsRoot");
    const devtoolsResizer = document.getElementById("devtoolsResizer");
    const diagnosticsPanel = document.getElementById("diagnosticsPanel");
    const diagnosticsList = document.getElementById("diagnosticsList");
    const diagnosticsTab = document.getElementById("diagnosticsTab");
    const consoleTab = document.getElementById("consoleTab");
    const networkTab = document.getElementById("networkTab");
    const elementsTab = document.getElementById("elementsTab");
    const cookiesTab = document.getElementById("cookiesTab");
    const diagnosticsSection = document.getElementById("diagnosticsSection");
    const consoleSection = document.getElementById("consoleSection");
    const networkSection = document.getElementById("networkSection");
    const elementsSection = document.getElementById("elementsSection");
    const cookiesSection = document.getElementById("cookiesSection");
    const clearConsoleButton = document.getElementById("clearConsoleButton");
    const preserveConsoleCheckbox = document.getElementById("preserveConsoleCheckbox");
    const consoleFilterInput = document.getElementById("consoleFilterInput");
    const consoleSummary = document.getElementById("consoleSummary");
    const consoleList = document.getElementById("consoleList");
    const preserveLogCheckbox = document.getElementById("preserveLogCheckbox");
    const disableCacheCheckbox = document.getElementById("disableCacheCheckbox");
    const networkFilterInput = document.getElementById("networkFilterInput");
    const networkTypeFilters = document.getElementById("networkTypeFilters");
    const networkSummary = document.getElementById("networkSummary");
    const networkTable = document.getElementById("networkTable");
    const networkDetails = document.getElementById("networkDetails");
    const networkDetailsTabs = document.getElementById("networkDetailsTabs");
    const networkDetailsContent = document.getElementById("networkDetailsContent");
    const inspectElementButton = document.getElementById("inspectElementButton");
    const elementsSearchInput = document.getElementById("elementsSearchInput");
    const previousElementSearchButton = document.getElementById("previousElementSearchButton");
    const nextElementSearchButton = document.getElementById("nextElementSearchButton");
    const elementsSearchCount = document.getElementById("elementsSearchCount");
    const elementsSummary = document.getElementById("elementsSummary");
    const elementsTree = document.getElementById("elementsTree");
    const elementsDetail = document.getElementById("elementsDetail");
    const refreshCookiesButton = document.getElementById("refreshCookiesButton");
    const addCookieButton = document.getElementById("addCookieButton");
    const saveCookieButton = document.getElementById("saveCookieButton");
    const deleteCookieButton = document.getElementById("deleteCookieButton");
    const cookieOriginLabel = document.getElementById("cookieOriginLabel");
    const cookieTable = document.getElementById("cookieTable");
    const diagnostics = [];
    const consoleEntries = [];
    const networkRequests = new Map();
    const cookies = new Map();
    const webviewState = vscodeApi.getState() || {};
    const bookmarkItems = Array.isArray(webviewState.bookmarks)
      ? normalizeBookmarks(webviewState.bookmarks)
      : normalizeBookmarks(initialBookmarks);
    let activeDevtoolsTab = "elements";
    let preserveNetworkLogUserSet = webviewState.preserveNetworkLogUserSet === true;
    let preserveNetworkLog = preserveNetworkLogUserSet && webviewState.preserveNetworkLog === true;
    let preserveConsoleLog = webviewState.preserveConsoleLog !== false;
    let disableNetworkCache = webviewState.disableNetworkCache === true;
    let networkFilterValue = "";
    let consoleFilterValue = "";
    let networkTypeFilter = "all";
    let selectedNetworkRequestId = "";
    let activeNetworkDetailTab = "headers";
    let devtoolsPanelWidth = Number(webviewState.devtoolsPanelWidth) || 420;
    let devtoolsResizeStartX = 0;
    let devtoolsResizeStartWidth = 0;
    let resizingDevtools = false;
    let networkNameColumnWidth = Number(webviewState.networkNameColumnWidth) || 260;
    let networkNameResizeStartX = 0;
    let networkNameResizeStartWidth = 0;
    let resizingNetworkName = false;
    let networkTimelineStart = Date.now();
    let domTree = null;
    let hoveredElement = null;
    let selectedElement = null;
    let hoveredNodeId = "";
    let selectedNodeId = "";
    let pendingElementRevealNodeId = "";
    let pendingElementFocusNodeId = "";
    let pendingElementRevealKey = "";
    let pendingElementRevealFocus = true;
    let elementsSearchQuery = "";
    let elementsSearchMatches = [];
    let currentElementsSearchIndex = -1;
    let elementsTreeKeyboardActive = false;
    let inspectElements = false;
    let inspectSelectionPinned = false;
    let selectedCookieKey = "";
    let openBookmarkFolderId = "";
    let bookmarkDialogMode = "page";
    let bookmarkDialogParentFolderId = "";
    const expandedNodeIds = new Set();
    let diagnosticsOpen = false;
    let loadTimer = undefined;

    function getIssueCount() {
      return diagnostics.filter((entry) => entry.level !== "info").length;
    }

    function updateDiagnosticsChrome() {
      const issueCount = getIssueCount();
      const action = diagnosticsOpen ? "닫기" : "열기";
      toolbarDevtoolsButton.textContent = issueCount > 0 ? "DevTools " + issueCount : "DevTools";
      toolbarDevtoolsButton.classList.toggle("has-issue", issueCount > 0);
      toolbarDevtoolsButton.title = issueCount > 0
        ? "DevTools " + action + " - 진단 이슈 " + issueCount + "개"
        : "DevTools " + action;
    }

    function renderDiagnostics() {
      diagnosticsList.replaceChildren();

      if (diagnostics.length === 0) {
        const empty = document.createElement("div");
        empty.className = "diagnostic-entry";
        empty.textContent = "아직 진단 메시지가 없습니다.";
        diagnosticsList.appendChild(empty);
        updateDiagnosticsChrome();
        return;
      }

      for (const entry of diagnostics.slice(-80).reverse()) {
        const item = document.createElement("div");
        item.className = "diagnostic-entry " + entry.level;

        const meta = document.createElement("div");
        meta.className = "diagnostic-meta";
        meta.textContent = entry.time + " · " + entry.level;

        const message = document.createElement("div");
        message.className = "diagnostic-message";
        message.textContent = entry.message;

        item.append(meta, message);

        if (entry.detail) {
          const detail = document.createElement("div");
          detail.className = "diagnostic-detail";
          detail.textContent = entry.detail;
          item.appendChild(detail);
        }

        diagnosticsList.appendChild(item);
      }

      updateDiagnosticsChrome();
    }

    function makeBookmarkId() {
      return "bookmark-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
    }

    function getDefaultBookmarkTitle(url) {
      try {
        const parsed = new URL(url);
        return parsed.hostname + (parsed.pathname === "/" ? "" : parsed.pathname);
      } catch {
        return url || "새 즐겨찾기";
      }
    }

    function normalizeBookmarks(items) {
      const normalizedItems = [];

      for (const item of items || []) {
        if (!item || typeof item !== "object") {
          continue;
        }

        if (item.type === "folder") {
          normalizedItems.push({
            id: item.id || makeBookmarkId(),
            type: "folder",
            title: String(item.title || "새 폴더"),
            children: normalizeBookmarks(item.children || []),
          });
          continue;
        }

        if (item.type === "bookmark" && item.url) {
          normalizedItems.push({
            id: item.id || makeBookmarkId(),
            type: "bookmark",
            title: String(item.title || getDefaultBookmarkTitle(item.url)),
            url: String(item.url),
          });
        }
      }

      return normalizedItems;
    }

    function serializeBookmarks(items) {
      return (items || []).map((item) => {
        if (item.type === "folder") {
          return {
            id: item.id,
            type: "folder",
            title: item.title,
            children: serializeBookmarks(item.children || []),
          };
        }

        return {
          id: item.id,
          type: "bookmark",
          title: item.title,
          url: item.url,
        };
      });
    }

    function saveBrowserState(syncBookmarks) {
      const currentState = vscodeApi.getState() || {};

      vscodeApi.setState({
        ...currentState,
        preserveNetworkLog,
        preserveNetworkLogUserSet,
        preserveConsoleLog,
        disableNetworkCache,
        devtoolsPanelWidth,
        networkNameColumnWidth,
        bookmarks: serializeBookmarks(bookmarkItems),
      });

      if (syncBookmarks) {
        vscodeApi.postMessage({
          type: "saveBookmarks",
          bookmarks: serializeBookmarks(bookmarkItems),
        });
      }
    }

    function saveBookmarks() {
      saveBrowserState(true);
    }

    function findBookmarkItem(id, items) {
      for (const item of items || bookmarkItems) {
        if (item.id === id) {
          return item;
        }

        if (item.type === "folder") {
          const childItem = findBookmarkItem(id, item.children || []);

          if (childItem) {
            return childItem;
          }
        }
      }

      return null;
    }

    function getBookmarkContainer(folderId) {
      if (!folderId) {
        return bookmarkItems;
      }

      const folder = findBookmarkItem(folderId, bookmarkItems);

      if (!folder || folder.type !== "folder") {
        return bookmarkItems;
      }

      folder.children = folder.children || [];
      return folder.children;
    }

    function findFolderInContainer(container, title) {
      const normalizedTitle = title.trim().toLowerCase();

      return container.find((item) =>
        item.type === "folder" && item.title.trim().toLowerCase() === normalizedTitle
      );
    }

    function createBookmarkFolderPath(path, parentFolderId) {
      const parts = String(path || "")
        .split("/")
        .map((part) => part.trim())
        .filter(Boolean);

      if (parts.length === 0) {
        return null;
      }

      let container = getBookmarkContainer(parentFolderId);
      let folder = null;

      for (const part of parts) {
        folder = findFolderInContainer(container, part);

        if (!folder) {
          folder = {
            id: makeBookmarkId(),
            type: "folder",
            title: part,
            children: [],
          };
          container.push(folder);
        }

        folder.children = folder.children || [];
        container = folder.children;
      }

      return folder;
    }

    function getBookmarkDialogDestination(parentFolderId, folderPath) {
      const baseFolderId = parentFolderId || "";
      const trimmedPath = String(folderPath || "").trim();

      if (!trimmedPath) {
        return {
          container: getBookmarkContainer(baseFolderId),
          openedFolderId: baseFolderId,
        };
      }

      const folder = createBookmarkFolderPath(trimmedPath, baseFolderId);

      return {
        container: folder ? folder.children : getBookmarkContainer(baseFolderId),
        openedFolderId: baseFolderId || getRootBookmarkFolderId(trimmedPath) || (folder ? folder.id : ""),
      };
    }

    function setBookmarkDialogError(message) {
      bookmarkDialogError.textContent = message || "";
    }

    function closeBookmarkDialog() {
      bookmarkDialogBackdrop.hidden = true;
      bookmarkDialogMode = "page";
      bookmarkDialogParentFolderId = "";
      setBookmarkDialogError("");
    }

    function openBookmarkDialog(mode, parentFolderId) {
      bookmarkDialogMode = mode;
      bookmarkDialogParentFolderId = parentFolderId || "";
      openBookmarkFolderId = "";
      renderBookmarks();
      setBookmarkDialogError("");

      if (mode === "folder") {
        bookmarkDialogTitle.textContent = "폴더 추가";
        bookmarkTitleLabel.textContent = "폴더 이름";
        bookmarkTitleInput.value = "";
        bookmarkTitleInput.placeholder = "예: 개발";
        bookmarkUrlField.hidden = true;
        bookmarkUrlInput.value = "";
        bookmarkFolderLabel.textContent = "상위 폴더";
        bookmarkFolderInput.value = "";
        bookmarkFolderInput.placeholder = bookmarkDialogParentFolderId
          ? "비워두면 현재 폴더 안에 생성"
          : "비워두면 즐겨찾기 바";
      } else {
        bookmarkDialogTitle.textContent = "페이지 즐겨찾기 추가";
        bookmarkTitleLabel.textContent = "이름";
        bookmarkTitleInput.value = getDefaultBookmarkTitle(currentUrl);
        bookmarkTitleInput.placeholder = "페이지 이름";
        bookmarkUrlField.hidden = false;
        bookmarkUrlInput.value = currentUrl;
        bookmarkFolderLabel.textContent = "폴더";
        bookmarkFolderInput.value = "";
        bookmarkFolderInput.placeholder = bookmarkDialogParentFolderId
          ? "비워두면 현재 폴더에 추가"
          : "비워두면 즐겨찾기 바";
      }

      bookmarkDialogBackdrop.hidden = false;
      window.setTimeout(() => {
        bookmarkTitleInput.focus();
        bookmarkTitleInput.select();
      }, 0);
    }

    function submitBookmarkDialog() {
      const title = bookmarkTitleInput.value.trim();
      const folderPath = bookmarkFolderInput.value.trim();

      if (bookmarkDialogMode === "folder") {
        if (!title) {
          setBookmarkDialogError("폴더 이름을 입력하세요.");
          bookmarkTitleInput.focus();
          return;
        }

        let parentFolderId = bookmarkDialogParentFolderId;

        if (folderPath) {
          const parentFolder = createBookmarkFolderPath(folderPath, parentFolderId);
          parentFolderId = parentFolder ? parentFolder.id : parentFolderId;
        }

        const folder = createBookmarkFolderPath(title, parentFolderId);

        if (!folder) {
          setBookmarkDialogError("폴더를 만들 수 없습니다.");
          return;
        }

        openBookmarkFolderId = bookmarkDialogParentFolderId || getRootBookmarkFolderId(folderPath || title) || folder.id;
        saveBookmarks();
        renderBookmarks();
        closeBookmarkDialog();
        addDiagnostic("info", "즐겨찾기 폴더 추가", title);
        return;
      }

      const rawUrl = bookmarkUrlInput.value.trim();

      if (!rawUrl) {
        setBookmarkDialogError("주소를 입력하세요.");
        bookmarkUrlInput.focus();
        return;
      }

      let url;

      try {
        url = normalizeAddress(rawUrl);
      } catch {
        setBookmarkDialogError("올바른 URL을 입력하세요.");
        bookmarkUrlInput.focus();
        bookmarkUrlInput.select();
        return;
      }

      const destination = getBookmarkDialogDestination(bookmarkDialogParentFolderId, folderPath);
      destination.container.push({
        id: makeBookmarkId(),
        type: "bookmark",
        title: title || getDefaultBookmarkTitle(url),
        url,
      });

      openBookmarkFolderId = destination.openedFolderId;
      saveBookmarks();
      renderBookmarks();
      closeBookmarkDialog();
      addDiagnostic("info", "즐겨찾기 추가", url);
    }

    function removeBookmarkItem(id, items) {
      const targetItems = items || bookmarkItems;
      const index = targetItems.findIndex((item) => item.id === id);

      if (index >= 0) {
        targetItems.splice(index, 1);
        return true;
      }

      for (const item of targetItems) {
        if (item.type === "folder" && removeBookmarkItem(id, item.children || [])) {
          return true;
        }
      }

      return false;
    }

    function addBookmarkToFolder(folderId) {
      openBookmarkDialog("page", folderId || "");
    }

    function addBookmarkFolder(parentFolderId) {
      openBookmarkDialog("folder", parentFolderId || "");
    }

    function getRootBookmarkFolderId(path) {
      const rootTitle = String(path || "")
        .split("/")
        .map((part) => part.trim())
        .filter(Boolean)[0];

      if (!rootTitle) {
        return "";
      }

      const rootFolder = findFolderInContainer(bookmarkItems, rootTitle);
      return rootFolder ? rootFolder.id : "";
    }

    function deleteBookmark(id) {
      const item = findBookmarkItem(id, bookmarkItems);

      if (!item) {
        return;
      }

      const message = item.type === "folder"
        ? "'" + item.title + "' 폴더와 하위 즐겨찾기를 삭제할까요?"
        : "'" + item.title + "' 즐겨찾기를 삭제할까요?";

      if (!window.confirm(message)) {
        return;
      }

      removeBookmarkItem(id, bookmarkItems);

      if (openBookmarkFolderId === id) {
        openBookmarkFolderId = "";
      }

      saveBookmarks();
      renderBookmarks();
    }

    function createBookmarkRemoveButton(item) {
      const button = document.createElement("button");
      button.className = "bookmark-remove";
      button.type = "button";
      button.title = "삭제";
      button.textContent = "x";
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        deleteBookmark(item.id);
      });
      return button;
    }

    function appendBookmarkMenuRows(parent, items, depth) {
      if ((items || []).length === 0) {
        const empty = document.createElement("div");
        empty.className = "bookmark-menu-row";
        empty.style.paddingLeft = depth * 14 + "px";
        empty.textContent = "비어 있는 폴더";
        parent.appendChild(empty);
        return;
      }

      for (const item of items) {
        const row = document.createElement("div");
        row.className = "bookmark-menu-row" + (item.type === "folder" ? " folder-row" : "");
        row.style.paddingLeft = depth * 14 + "px";

        const button = document.createElement("button");
        button.className = "bookmark-menu-button";
        button.type = "button";
        button.title = item.type === "bookmark" ? item.url : item.title;
        button.textContent = item.type === "folder" ? "폴더 " + item.title : item.title;

        if (item.type === "bookmark") {
          button.addEventListener("click", () => {
            openBookmarkFolderId = "";
            renderBookmarks();
            navigateTo(item.url, true);
          });
        }

        row.appendChild(button);

        if (item.type === "folder") {
          const addButton = document.createElement("button");
          addButton.className = "bookmark-remove";
          addButton.type = "button";
          addButton.title = "이 폴더에 현재 페이지 추가";
          addButton.textContent = "+";
          addButton.addEventListener("click", (event) => {
            event.stopPropagation();
            addBookmarkToFolder(item.id);
          });
          row.appendChild(addButton);
        }

        row.appendChild(createBookmarkRemoveButton(item));
        parent.appendChild(row);

        if (item.type === "folder") {
          appendBookmarkMenuRows(parent, item.children || [], depth + 1);
        }
      }
    }

    function createBookmarkRootItem(item) {
      if (item.type === "folder") {
        const folder = document.createElement("div");
        folder.className = "bookmark-folder" + (openBookmarkFolderId === item.id ? " open" : "");

        const button = document.createElement("button");
        button.className = "bookmark-folder-button";
        button.type = "button";
        button.title = item.title;
        button.textContent = item.title + " ▾";
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          openBookmarkFolderId = openBookmarkFolderId === item.id ? "" : item.id;
          renderBookmarks();
        });

        const menu = document.createElement("div");
        menu.className = "bookmark-menu";
        menu.addEventListener("click", (event) => event.stopPropagation());

        const actions = document.createElement("div");
        actions.className = "bookmark-menu-row actions";

        const addPage = document.createElement("button");
        addPage.className = "bookmark-menu-button";
        addPage.type = "button";
        addPage.textContent = "현재 페이지 추가";
        addPage.addEventListener("click", () => addBookmarkToFolder(item.id));

        const addFolder = document.createElement("button");
        addFolder.className = "bookmark-menu-button";
        addFolder.type = "button";
        addFolder.textContent = "하위 폴더";
        addFolder.addEventListener("click", () => addBookmarkFolder(item.id));

        actions.append(addPage, addFolder);
        menu.appendChild(actions);
        appendBookmarkMenuRows(menu, item.children || [], 0);

        folder.append(button, createBookmarkRemoveButton(item), menu);
        return folder;
      }

      const entry = document.createElement("div");
      entry.className = "bookmark-entry";

      const button = document.createElement("button");
      button.className = "bookmark-button";
      button.type = "button";
      button.title = item.url;
      button.textContent = item.title;
      button.addEventListener("click", () => navigateTo(item.url, true));

      entry.append(button, createBookmarkRemoveButton(item));
      return entry;
    }

    function renderBookmarks() {
      if (openBookmarkFolderId && !findBookmarkItem(openBookmarkFolderId, bookmarkItems)) {
        openBookmarkFolderId = "";
      }

      bookmarkList.replaceChildren();

      if (bookmarkItems.length === 0) {
        const empty = document.createElement("span");
        empty.className = "bookmark-empty";
        empty.textContent = "등록된 즐겨찾기가 없습니다.";
        bookmarkList.appendChild(empty);
        return;
      }

      for (const item of bookmarkItems) {
        bookmarkList.appendChild(createBookmarkRootItem(item));
      }
    }

    function replaceBookmarks(nextBookmarks) {
      bookmarkItems.splice(0, bookmarkItems.length, ...normalizeBookmarks(nextBookmarks || []));
      renderBookmarks();
    }

    function setDevtoolsTab(tab) {
      activeDevtoolsTab = tab;
      diagnosticsTab.classList.toggle("active", tab === "diagnostics");
      consoleTab.classList.toggle("active", tab === "console");
      networkTab.classList.toggle("active", tab === "network");
      elementsTab.classList.toggle("active", tab === "elements");
      cookiesTab.classList.toggle("active", tab === "cookies");
      diagnosticsSection.hidden = tab !== "diagnostics";
      consoleSection.hidden = tab !== "console";
      networkSection.hidden = tab !== "network";
      elementsSection.hidden = tab !== "elements";
      cookiesSection.hidden = tab !== "cookies";

      if (tab === "console") {
        renderConsole();
      }

      if (tab === "network") {
        renderNetwork();
      }

      if (tab === "elements") {
        sendFrameCommand({ type: "setInspectMode", enabled: inspectElements });
        requestDomTree();
        renderElements();
      }

      if (tab === "cookies") {
        requestCookies();
        renderCookies();
      }
    }

    function saveNetworkSettings() {
      saveBrowserState(false);
    }

    function clampDevtoolsPanelWidth(value) {
      const maxWidth = Math.max(260, Math.min(window.innerWidth - 220, Math.round(window.innerWidth * 0.72)));
      const minWidth = Math.min(280, maxWidth);
      const nextValue = Number(value);

      if (!Number.isFinite(nextValue)) {
        return Math.min(420, maxWidth);
      }

      return Math.round(Math.max(minWidth, Math.min(maxWidth, nextValue)));
    }

    function applyDevtoolsPanelWidth(value) {
      devtoolsPanelWidth = clampDevtoolsPanelWidth(value ?? devtoolsPanelWidth);
      diagnosticsRoot.style.setProperty("--devtools-panel-width", devtoolsPanelWidth + "px");
    }

    function startDevtoolsResize(event) {
      event.preventDefault();

      if (!diagnosticsOpen) {
        setDiagnosticsOpen(true);
      }

      resizingDevtools = true;
      devtoolsResizeStartX = event.clientX;
      devtoolsResizeStartWidth = diagnosticsRoot.getBoundingClientRect().width || devtoolsPanelWidth;
      document.body.classList.add("resizing-devtools");

      if (typeof devtoolsResizer.setPointerCapture === "function") {
        devtoolsResizer.setPointerCapture(event.pointerId);
      }
    }

    function moveDevtoolsResize(event) {
      if (!resizingDevtools) {
        return;
      }

      applyDevtoolsPanelWidth(devtoolsResizeStartWidth + (devtoolsResizeStartX - event.clientX));
    }

    function endDevtoolsResize(event) {
      if (!resizingDevtools) {
        return;
      }

      resizingDevtools = false;
      document.body.classList.remove("resizing-devtools");

      if (event && typeof devtoolsResizer.releasePointerCapture === "function") {
        try {
          devtoolsResizer.releasePointerCapture(event.pointerId);
        } catch {
          // Pointer capture may already be released by the browser.
        }
      }

      saveBrowserState(false);
    }

    function clampNetworkNameColumnWidth(value) {
      const tableAreaWidth = networkTable.parentElement
        ? networkTable.parentElement.getBoundingClientRect().width
        : window.innerWidth;
      const availableWidth = tableAreaWidth > 0 ? tableAreaWidth : window.innerWidth;
      const maxWidth = Math.max(160, Math.min(680, Math.round(availableWidth * 0.75)));
      const minWidth = Math.min(120, maxWidth);
      const nextValue = Number(value);

      if (!Number.isFinite(nextValue)) {
        return Math.min(260, maxWidth);
      }

      return Math.round(Math.max(minWidth, Math.min(maxWidth, nextValue)));
    }

    function applyNetworkNameColumnWidth(value) {
      networkNameColumnWidth = clampNetworkNameColumnWidth(value ?? networkNameColumnWidth);
      networkTable.style.setProperty("--network-name-column-width", networkNameColumnWidth + "px");
    }

    function startNetworkNameResize(event) {
      event.preventDefault();
      event.stopPropagation();
      resizingNetworkName = true;
      networkNameResizeStartX = event.clientX;
      networkNameResizeStartWidth = networkNameColumnWidth;
      document.body.classList.add("resizing-network-name");

      if (event.currentTarget && typeof event.currentTarget.setPointerCapture === "function") {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
    }

    function moveNetworkNameResize(event) {
      if (!resizingNetworkName) {
        return;
      }

      applyNetworkNameColumnWidth(networkNameResizeStartWidth + (event.clientX - networkNameResizeStartX));
    }

    function endNetworkNameResize() {
      if (!resizingNetworkName) {
        return;
      }

      resizingNetworkName = false;
      document.body.classList.remove("resizing-network-name");
      saveBrowserState(false);
    }

    function saveConsoleSettings() {
      saveBrowserState(false);
    }

    function clearConsoleEntries() {
      consoleEntries.length = 0;
      renderConsole();
    }

    function resetConsoleForNavigation() {
      if (!preserveConsoleLog) {
        clearConsoleEntries();
      }
    }

    function normalizeConsoleLevel(level) {
      const value = String(level || "log").toLowerCase();

      if (value === "warning") {
        return "warn";
      }

      if (["log", "info", "warn", "error", "debug"].includes(value)) {
        return value;
      }

      return "log";
    }

    function formatConsoleArg(arg) {
      if (arg && typeof arg === "object" && "value" in arg) {
        return String(arg.value);
      }

      return String(arg);
    }

    function getConsoleEntryText(entry) {
      return (entry.args || []).map(formatConsoleArg).join(" ");
    }

    function getConsoleSource(entry) {
      try {
        const parsed = new URL(entry.href || currentUrl);
        return parsed.pathname + parsed.search;
      } catch {
        return entry.href || "";
      }
    }

    function matchesConsoleFilter(entry) {
      if (!consoleFilterValue) {
        return true;
      }

      const haystack = [
        entry.level,
        getConsoleEntryText(entry),
        entry.href,
      ].join(" ").toLowerCase();

      return haystack.includes(consoleFilterValue.toLowerCase());
    }

    function addConsoleEntry(message) {
      consoleEntries.push({
        level: normalizeConsoleLevel(message.level),
        args: Array.isArray(message.args) ? message.args : [message.message || ""],
        href: message.href || currentUrl,
        timestamp: message.timestamp || Date.now(),
      });

      if (consoleEntries.length > 500) {
        consoleEntries.splice(0, consoleEntries.length - 500);
      }

      renderConsole();
    }

    function renderConsole() {
      const entries = consoleEntries.filter(matchesConsoleFilter).slice(-500);
      const errorCount = consoleEntries.filter((entry) => entry.level === "error").length;
      const warningCount = consoleEntries.filter((entry) => entry.level === "warn").length;
      consoleSummary.textContent =
        "로그 " + consoleEntries.length + "개 · 표시 " + entries.length + "개 · 오류 " + errorCount + " · 경고 " + warningCount;
      consoleList.replaceChildren();

      if (entries.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "아직 콘솔 로그가 없습니다.";
        consoleList.appendChild(empty);
        return;
      }

      for (const entry of entries.slice().reverse()) {
        const row = document.createElement("div");
        row.className = "console-entry " + entry.level;

        const time = document.createElement("div");
        time.className = "console-time";
        time.textContent = new Date(entry.timestamp).toLocaleTimeString();

        const level = document.createElement("div");
        level.className = "console-level";
        level.textContent = entry.level;

        const message = document.createElement("div");
        message.className = "console-message";
        message.textContent = getConsoleEntryText(entry);

        const source = document.createElement("div");
        source.className = "console-source";
        source.title = entry.href || "";
        source.textContent = getConsoleSource(entry);

        row.append(time, level, message, source);
        consoleList.appendChild(row);
      }
    }

    function setDisableNetworkCache(disabled) {
      disableNetworkCache = disabled;
      disableCacheCheckbox.checked = disableNetworkCache;
      saveNetworkSettings();
      vscodeApi.postMessage({ type: "setDisableCache", disabled: disableNetworkCache });
    }

    function clearNetworkRequests() {
      networkRequests.clear();
      selectedNetworkRequestId = "";
      networkTimelineStart = Date.now();
      renderNetwork();
    }

    function resetNetworkForNavigation() {
      if (!preserveNetworkLog) {
        clearNetworkRequests();
      }
    }

    function getNetworkName(entry) {
      try {
        const url = new URL(entry.url, currentUrl);
        return (url.pathname.split("/").filter(Boolean).pop() || url.hostname) + url.search;
      } catch {
        return entry.path || entry.url || "";
      }
    }

    function getNetworkDomain(entry) {
      if (entry.domain) {
        return entry.domain;
      }

      try {
        return new URL(entry.url, currentUrl).hostname;
      } catch {
        return "";
      }
    }

    function formatBytes(value) {
      if (!Number.isFinite(value) || value <= 0) {
        return "";
      }

      if (value < 1024) {
        return value + " B";
      }

      if (value < 1024 * 1024) {
        return (value / 1024).toFixed(1) + " kB";
      }

      return (value / (1024 * 1024)).toFixed(1) + " MB";
    }

    function normalizeNetworkType(value) {
      return value || "other";
    }

    function matchesNetworkType(entry) {
      if (networkTypeFilter === "all") {
        return true;
      }

      const type = normalizeNetworkType(entry.resourceType);

      if (networkTypeFilter === "fetch") {
        return type === "fetch" || type === "xhr";
      }

      return type === networkTypeFilter;
    }

    function matchesNetworkFilter(entry) {
      if (!networkFilterValue) {
        return true;
      }

      const haystack = [
        entry.method,
        entry.status,
        entry.statusCode,
        entry.url,
        entry.path,
        entry.domain,
        entry.resourceType,
        entry.initiator,
      ].join(" ").toLowerCase();

      return haystack.includes(networkFilterValue.toLowerCase());
    }

    function updateNetworkRequest(message) {
      let entry = networkRequests.get(message.id);

      if (!entry) {
        entry = {
          id: message.id,
          method: message.method || "",
          url: message.url || "",
          path: message.path || message.url || "",
          domain: message.domain || "",
          resourceType: normalizeNetworkType(message.resourceType),
          initiator: message.initiator || "",
          sizeBytes: undefined,
          status: "pending",
          statusCode: "",
          durationMs: "",
          startedAt: message.timestamp || Date.now(),
          error: "",
          upgrade: Boolean(message.upgrade),
          requestHeaders: [],
          responseHeaders: [],
          requestBodyPreview: "",
          requestBodyTruncated: false,
          responsePreview: "",
          responsePreviewTruncated: false,
        };
        networkRequests.set(message.id, entry);
      }

      if (message.phase === "start") {
        entry.method = message.method || entry.method;
        entry.url = message.url || entry.url;
        entry.path = message.path || entry.path;
        entry.domain = message.domain || entry.domain;
        entry.resourceType = normalizeNetworkType(message.resourceType || entry.resourceType);
        entry.initiator = message.initiator || entry.initiator;
        entry.requestHeaders = Array.isArray(message.requestHeaders) ? message.requestHeaders : entry.requestHeaders;
        entry.status = "pending";
        entry.startedAt = message.timestamp || entry.startedAt;
        entry.upgrade = Boolean(message.upgrade);
      }

      if (message.phase === "headers") {
        entry.statusCode = String(message.statusCode || "");
        entry.status = entry.statusCode || "pending";
        entry.resourceType = normalizeNetworkType(message.resourceType || entry.resourceType);
        entry.sizeBytes = Number.isFinite(message.sizeBytes) ? message.sizeBytes : entry.sizeBytes;
        entry.statusText = message.statusText || entry.statusText || "";
        entry.responseHeaders = Array.isArray(message.responseHeaders) ? message.responseHeaders : entry.responseHeaders;
        entry.durationMs = message.durationMs ?? entry.durationMs;
      }

      if (message.phase === "done") {
        entry.status = entry.statusCode || "done";
        entry.sizeBytes = Number.isFinite(message.sizeBytes) ? message.sizeBytes : entry.sizeBytes;
        entry.requestBodyPreview = message.requestBodyPreview ?? entry.requestBodyPreview;
        entry.requestBodyTruncated = Boolean(message.requestBodyTruncated || entry.requestBodyTruncated);
        entry.responsePreview = message.responsePreview ?? entry.responsePreview;
        entry.responsePreviewTruncated = Boolean(message.responsePreviewTruncated || entry.responsePreviewTruncated);
        entry.durationMs = message.durationMs ?? entry.durationMs;
      }

      if (message.phase === "error") {
        entry.status = "error";
        entry.error = message.error || "";
        entry.durationMs = message.durationMs ?? entry.durationMs;
      }

      if (networkRequests.size > 250) {
        const oldestKey = networkRequests.keys().next().value;
        networkRequests.delete(oldestKey);
        if (selectedNetworkRequestId === oldestKey) {
          selectedNetworkRequestId = "";
        }
      }

      renderNetwork();
    }

    function setSelectedNetworkRequest(id) {
      selectedNetworkRequestId = selectedNetworkRequestId === id ? "" : id;

      if (selectedNetworkRequestId) {
        activeNetworkDetailTab = "headers";
      }

      renderNetwork();
    }

    function getSelectedNetworkEntry() {
      return selectedNetworkRequestId ? networkRequests.get(selectedNetworkRequestId) : null;
    }

    function appendNetworkDetailSection(parent, title, rows) {
      const section = document.createElement("div");
      section.className = "network-detail-section";

      const heading = document.createElement("div");
      heading.className = "network-detail-title";
      heading.textContent = title;
      section.appendChild(heading);

      if (!rows || rows.length === 0) {
        const empty = document.createElement("div");
        empty.className = "network-detail-value";
        empty.textContent = "표시할 정보가 없습니다.";
        section.appendChild(empty);
        parent.appendChild(section);
        return;
      }

      const grid = document.createElement("div");
      grid.className = "network-detail-grid";

      for (const row of rows) {
        const key = document.createElement("div");
        key.className = "network-detail-key";
        key.title = row.name || "";
        key.textContent = row.name || "";

        const value = document.createElement("div");
        value.className = "network-detail-value";
        value.textContent = row.value === undefined || row.value === null ? "" : String(row.value);

        grid.append(key, value);
      }

      section.appendChild(grid);
      parent.appendChild(section);
    }

    function appendNetworkDetailPre(parent, title, value) {
      const section = document.createElement("div");
      section.className = "network-detail-section";

      const heading = document.createElement("div");
      heading.className = "network-detail-title";
      heading.textContent = title;

      const pre = document.createElement("pre");
      pre.className = "network-detail-pre";
      pre.textContent = value || "표시할 내용이 없습니다.";

      section.append(heading, pre);
      parent.appendChild(section);
    }

    function getNetworkQueryRows(entry) {
      try {
        const parsed = new URL(entry.url, currentUrl);
        return Array.from(parsed.searchParams.entries()).map(([name, value]) => ({ name, value }));
      } catch {
        return [];
      }
    }

    function getFormattedNetworkPreview(entry) {
      const value = entry.responsePreview || "";

      if (!value) {
        return "";
      }

      try {
        return JSON.stringify(JSON.parse(value), null, 2);
      } catch {
        return value;
      }
    }

    function renderNetworkDetails() {
      const entry = getSelectedNetworkEntry();

      if (!entry) {
        networkDetails.hidden = true;
        networkDetailsContent.replaceChildren();
        return;
      }

      networkDetails.hidden = false;

      for (const button of networkDetailsTabs.querySelectorAll(".network-detail-tab")) {
        button.classList.toggle("active", button.dataset.detailTab === activeNetworkDetailTab);
      }

      networkDetailsContent.replaceChildren();

      if (activeNetworkDetailTab === "headers") {
        appendNetworkDetailSection(networkDetailsContent, "General", [
          { name: "Request URL", value: entry.url },
          { name: "Request Method", value: entry.method },
          { name: "Status Code", value: (entry.statusCode || entry.status || "pending") + (entry.statusText ? " " + entry.statusText : "") },
          { name: "Remote Address", value: getNetworkDomain(entry) },
          { name: "Resource Type", value: normalizeNetworkType(entry.resourceType) },
          { name: "Duration", value: entry.durationMs === "" ? "" : entry.durationMs + "ms" },
          { name: "Size", value: formatBytes(entry.sizeBytes) },
        ]);
        appendNetworkDetailSection(networkDetailsContent, "Response Headers", entry.responseHeaders || []);
        appendNetworkDetailSection(networkDetailsContent, "Request Headers", entry.requestHeaders || []);
        return;
      }

      if (activeNetworkDetailTab === "payload") {
        appendNetworkDetailSection(networkDetailsContent, "Query String Parameters", getNetworkQueryRows(entry));
        appendNetworkDetailPre(
          networkDetailsContent,
          "Request Payload",
          (entry.requestBodyPreview || "") + (entry.requestBodyTruncated ? "\\n… truncated" : "")
        );
        return;
      }

      if (activeNetworkDetailTab === "preview") {
        appendNetworkDetailPre(
          networkDetailsContent,
          "Preview",
          getFormattedNetworkPreview(entry) + (entry.responsePreviewTruncated ? "\\n… truncated" : "")
        );
        return;
      }

      appendNetworkDetailPre(
        networkDetailsContent,
        "Response",
        (entry.responsePreview || "") + (entry.responsePreviewTruncated ? "\\n… truncated" : "")
      );
    }

    function renderNetwork() {
      const allEntries = Array.from(networkRequests.values()).slice(-250);
      const entries = allEntries
        .filter(matchesNetworkType)
        .filter(matchesNetworkFilter)
        .slice(-200);
      const pendingCount = allEntries.filter((entry) => entry.status === "pending").length;
      const maxEnd = allEntries.reduce((max, entry) => {
        const end = (entry.startedAt || networkTimelineStart) - networkTimelineStart + (Number(entry.durationMs) || 0);
        return Math.max(max, end);
      }, 100);

      if (selectedNetworkRequestId && !networkRequests.has(selectedNetworkRequestId)) {
        selectedNetworkRequestId = "";
      }

      networkSummary.textContent =
        "요청 " + allEntries.length + "개 · 표시 " + entries.length + "개 · pending " + pendingCount + "개";
      networkTable.replaceChildren();

      const head = document.createElement("div");
      head.className = "network-head";

      for (const [index, label] of ["이름", "상태", "도메인", "유형", "시작점", "크기", "시간", "폭포"].entries()) {
        const cell = document.createElement("div");
        cell.className = index === 0 ? "network-cell network-name-head" : "network-cell";

        if (index === 0) {
          const labelText = document.createElement("span");
          labelText.textContent = label;

          const resizer = document.createElement("span");
          resizer.className = "network-column-resizer";
          resizer.title = "이름 컬럼 크기 조절";
          resizer.addEventListener("pointerdown", (event) => startNetworkNameResize(event));

          cell.append(labelText, resizer);
        } else {
          cell.textContent = label;
        }

        head.appendChild(cell);
      }

      networkTable.appendChild(head);

      if (entries.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "아직 네트워크 요청이 없습니다. 로컬 프록시를 통해 페이지가 로드되면 요청이 표시됩니다.";
        networkTable.appendChild(empty);
        renderNetworkDetails();
        return;
      }

      for (const entry of entries.reverse()) {
        const row = document.createElement("div");
        row.className =
          "network-row " +
          (entry.status === "pending" ? "pending" : entry.status === "error" ? "error" : "") +
          (entry.id === selectedNetworkRequestId ? " selected" : "");
        row.addEventListener("click", () => setSelectedNetworkRequest(entry.id));

        const name = document.createElement("div");
        name.className = "network-cell";
        name.title = entry.url;
        name.textContent = getNetworkName(entry);

        const status = document.createElement("div");
        const numericStatus = Number(entry.status);
        status.className =
          "network-cell status" +
          (numericStatus >= 200 && numericStatus < 400 ? " ok" : "");
        status.title = entry.error || "";
        status.textContent = entry.status || "pending";

        const domain = document.createElement("div");
        domain.className = "network-cell";
        domain.textContent = getNetworkDomain(entry);

        const type = document.createElement("div");
        type.className = "network-cell";
        type.textContent = normalizeNetworkType(entry.resourceType);

        const initiator = document.createElement("div");
        initiator.className = "network-cell";
        initiator.title = entry.initiator || "";
        initiator.textContent = entry.initiator || "";

        const size = document.createElement("div");
        size.className = "network-cell";
        size.textContent = formatBytes(entry.sizeBytes);

        const time = document.createElement("div");
        time.className = "network-cell";
        time.textContent = entry.durationMs === "" ? "" : entry.durationMs + "ms";

        const waterfall = document.createElement("div");
        waterfall.className = "network-cell";
        const waterfallTrack = document.createElement("div");
        waterfallTrack.className = "network-waterfall";
        const waterfallBar = document.createElement("div");
        waterfallBar.className =
          "network-waterfall-bar " +
          (entry.status === "pending" ? "pending" : entry.status === "error" ? "error" : "");
        const offset = Math.max(0, (entry.startedAt || networkTimelineStart) - networkTimelineStart);
        const duration = entry.status === "pending"
          ? Math.max(8, Date.now() - (entry.startedAt || Date.now()))
          : Math.max(2, Number(entry.durationMs) || 2);
        waterfallBar.style.left = Math.min(96, (offset / maxEnd) * 100) + "%";
        waterfallBar.style.width = Math.max(2, Math.min(100, (duration / maxEnd) * 100)) + "%";
        waterfallTrack.appendChild(waterfallBar);
        waterfall.appendChild(waterfallTrack);

        row.append(name, status, domain, type, initiator, size, time, waterfall);
        networkTable.appendChild(row);
      }

      renderNetworkDetails();
    }

    function getTreeNodeKey(node) {
      if (!node) {
        return "";
      }

      if (node.nodeId) {
        return node.nodeId;
      }

      if (node.type === "document") {
        return "document";
      }

      if (node.type === "doctype") {
        return "doctype:" + (node.name || "html");
      }

      return node.type + ":" + (node.path || node.text || node.tag || "");
    }

    function sendFrameCommand(payload) {
      if (frame.contentWindow) {
        frame.contentWindow.postMessage({ source: "kky-browser-panel", ...payload }, "*");
      }
    }

    function requestDomTree() {
      sendFrameCommand({ type: "requestDomTree" });
    }

    function appendSpan(parent, className, text) {
      const span = document.createElement("span");
      span.className = className;
      span.textContent = text;
      parent.appendChild(span);
      return span;
    }

    function revealElementRow(nodeId, focusRow) {
      if (!nodeId) {
        return false;
      }

      const selectedRow = Array.from(elementsTree.querySelectorAll(".dom-row[data-node-id]"))
        .find((row) => row.dataset.nodeId === nodeId);

      if (selectedRow) {
        selectedRow.scrollIntoView({ block: "center" });

        if (focusRow) {
          focusElementsTree();
        }

        return true;
      }

      return false;
    }

    function getDomRowByKey(nodeKey) {
      if (!nodeKey) {
        return null;
      }

      return Array.from(elementsTree.querySelectorAll(".dom-row[data-node-key]"))
        .find((row) => row.dataset.nodeKey === nodeKey) || null;
    }

    function revealElementRowByKey(nodeKey, focusTree) {
      const row = getDomRowByKey(nodeKey);

      if (!row) {
        return false;
      }

      row.scrollIntoView({ block: "center" });

      if (focusTree !== false) {
        focusElementsTree();
      }

      return true;
    }

    function focusElementRow(nodeId) {
      focusElementsTree();
    }

    function getVisibleElementRows() {
      return Array.from(elementsTree.querySelectorAll(".dom-row[data-node-id]"));
    }

    function focusElementsTree() {
      elementsTreeKeyboardActive = true;

      if (typeof elementsTree.focus === "function") {
        elementsTree.focus({ preventScroll: true });
      }
    }

    function activateElementsTreeKeyboard() {
      focusElementsTree();
    }

    function findTreeNodeById(node, nodeId, parent) {
      if (!node || !nodeId) {
        return null;
      }

      if (node.nodeId === nodeId) {
        return { node, parent: parent || null };
      }

      const nextParent = node.nodeId ? node : parent || null;

      for (const child of node.children || []) {
        const result = findTreeNodeById(child, nodeId, nextParent);

        if (result) {
          return result;
        }
      }

      return null;
    }

    function getElementDescriptorFromNode(node) {
      return {
        nodeId: node.nodeId,
        tag: node.tag,
        id: node.id || "",
        classes: node.classes || [],
        path: node.path || "",
        attributes: node.attributes || [],
      };
    }

    function updateElementRowHighlights() {
      const searchMatchKeys = new Set(elementsSearchMatches.map((match) => match.key));
      const currentSearchKey = elementsSearchMatches[currentElementsSearchIndex]?.key || "";

      for (const row of elementsTree.querySelectorAll(".dom-row[data-node-id]")) {
        const rowNodeId = row.dataset.nodeId || "";
        row.classList.toggle("selected", Boolean(selectedNodeId) && rowNodeId === selectedNodeId);
        row.classList.toggle(
          "hovered",
          Boolean(hoveredNodeId) && rowNodeId === hoveredNodeId && rowNodeId !== selectedNodeId
        );
      }

      for (const row of elementsTree.querySelectorAll(".dom-row[data-node-key]")) {
        const rowNodeKey = row.dataset.nodeKey || "";
        row.classList.toggle("search-match", searchMatchKeys.has(rowNodeKey));
        row.classList.toggle("search-current", Boolean(currentSearchKey) && rowNodeKey === currentSearchKey);
      }
    }

    function updateElementsSummary() {
      const activeElement = selectedElement || hoveredElement;

      if (selectedElement) {
        elementsSummary.textContent = "선택됨 · " + (selectedElement.path || selectedElement.tag || "선택된 요소");
        return;
      }

      if (activeElement) {
        elementsSummary.textContent = activeElement.path || activeElement.tag || "미리보기 요소";
        return;
      }

      elementsSummary.textContent = inspectElements
        ? "페이지 위에 마우스를 올리면 해당 DOM 라인이 파란색으로 표시되고, 클릭하면 선택됩니다."
        : "HTML 라인에 마우스를 올리면 페이지의 해당 요소가 파란색으로 표시됩니다.";
    }

    function setHoveredElement(element) {
      hoveredElement = element || null;
      hoveredNodeId = hoveredElement && hoveredElement.nodeId ? hoveredElement.nodeId : "";
      updateElementRowHighlights();
      updateElementsSummary();
    }

    function setSelectedElement(element, pinned) {
      selectedElement = element || null;
      selectedNodeId = selectedElement && selectedElement.nodeId ? selectedElement.nodeId : "";
      inspectSelectionPinned = Boolean(pinned);
      hoveredElement = selectedElement || hoveredElement;
      hoveredNodeId = selectedNodeId || hoveredNodeId;

      if (selectedNodeId) {
        elementsTreeKeyboardActive = true;
      }

      updateElementRowHighlights();
      updateElementsSummary();
    }

    function getNodeSearchText(node) {
      if (!node) {
        return "";
      }

      if (node.type === "element") {
        const attributes = (node.attributes || [])
          .map((attribute) => attribute.name + '="' + attribute.value + '"')
          .join(" ");
        const classes = (node.classes || []).join(" ");
        return [
          node.tag || "",
          node.id || "",
          classes,
          attributes,
          node.path || "",
        ].join(" ");
      }

      if (node.type === "doctype") {
        return "<!DOCTYPE " + (node.name || "html") + ">";
      }

      return node.text || node.name || "";
    }

    function collectElementsSearchMatches(node, query, matches) {
      if (!node || !query) {
        return;
      }

      const nodeKey = getTreeNodeKey(node);

      if (nodeKey && getNodeSearchText(node).toLowerCase().includes(query)) {
        matches.push({
          key: nodeKey,
          nodeId: node.nodeId || "",
        });
      }

      for (const child of node.children || []) {
        collectElementsSearchMatches(child, query, matches);
      }
    }

    function updateElementsSearchCount() {
      if (!elementsSearchQuery) {
        elementsSearchCount.textContent = "0/0";
        return;
      }

      if (elementsSearchMatches.length === 0) {
        elementsSearchCount.textContent = "0/0";
        return;
      }

      elementsSearchCount.textContent = (currentElementsSearchIndex + 1) + "/" + elementsSearchMatches.length;
    }

    function refreshElementsSearchMatches(keepCurrent) {
      const previousKey = keepCurrent
        ? elementsSearchMatches[currentElementsSearchIndex]?.key || ""
        : "";
      elementsSearchMatches = [];

      if (elementsSearchQuery) {
        collectElementsSearchMatches(domTree, elementsSearchQuery.toLowerCase(), elementsSearchMatches);
      }

      if (elementsSearchMatches.length === 0) {
        currentElementsSearchIndex = -1;
      } else if (previousKey) {
        const nextIndex = elementsSearchMatches.findIndex((match) => match.key === previousKey);
        currentElementsSearchIndex = nextIndex >= 0 ? nextIndex : 0;
      } else if (currentElementsSearchIndex < 0 || currentElementsSearchIndex >= elementsSearchMatches.length) {
        currentElementsSearchIndex = 0;
      }

      updateElementsSearchCount();
    }

    function expandPathToNodeKey(node, targetKey, path) {
      if (!node || !targetKey) {
        return false;
      }

      const nodeKey = getTreeNodeKey(node);
      const nextPath = nodeKey ? [...path, nodeKey] : path;

      if (nodeKey === targetKey) {
        for (const key of path) {
          expandedNodeIds.add(key);
        }

        return true;
      }

      for (const child of node.children || []) {
        if (expandPathToNodeKey(child, targetKey, nextPath)) {
          for (const key of nextPath) {
            expandedNodeIds.add(key);
          }

          return true;
        }
      }

      return false;
    }

    function queueChromeStyleElementReveal(nodeId) {
      if (!nodeId) {
        return false;
      }

      const result = findTreeNodeById(domTree, nodeId, null);

      if (!result) {
        pendingElementRevealNodeId = nodeId;
        return false;
      }

      const nodeKey = getTreeNodeKey(result.node);

      if (!nodeKey) {
        pendingElementRevealNodeId = nodeId;
        return false;
      }

      // Chrome reveals the selected node by expanding ancestors, but it does not
      // automatically expand the selected node's own children.
      expandPathToNodeKey(domTree, nodeKey, []);
      pendingElementRevealNodeId = "";
      pendingElementRevealKey = nodeKey;
      pendingElementRevealFocus = true;
      return true;
    }

    function preparePendingElementReveal() {
      if (!pendingElementRevealNodeId || !domTree) {
        return false;
      }

      return queueChromeStyleElementReveal(pendingElementRevealNodeId);
    }

    function revealCurrentElementsSearchMatch() {
      const match = elementsSearchMatches[currentElementsSearchIndex];

      if (!match) {
        renderElements();
        return;
      }

      expandPathToNodeKey(domTree, match.key, []);
      pendingElementRevealKey = match.key;
      pendingElementRevealFocus = false;

      if (match.nodeId) {
        const result = findTreeNodeById(domTree, match.nodeId, null);

        if (result) {
          setSelectedElement(getElementDescriptorFromNode(result.node), false);
          sendFrameCommand({ type: "highlightNode", nodeId: match.nodeId, reason: "tree-search" });
        }
      }

      renderElements();
    }

    function navigateElementsSearch(delta) {
      refreshElementsSearchMatches(true);

      if (elementsSearchMatches.length === 0) {
        renderElements();
        return;
      }

      currentElementsSearchIndex =
        (currentElementsSearchIndex + delta + elementsSearchMatches.length) % elementsSearchMatches.length;
      updateElementsSearchCount();
      revealCurrentElementsSearchMatch();
    }

    function setElementsSearchQuery(value) {
      elementsSearchQuery = String(value || "").trim();
      currentElementsSearchIndex = -1;
      refreshElementsSearchMatches(false);

      if (!elementsSearchQuery) {
        renderElements();
        return;
      }

      revealCurrentElementsSearchMatch();
    }

    function selectDomNode(node, reason, reveal) {
      if (!node || !node.nodeId) {
        return;
      }

      setSelectedElement(getElementDescriptorFromNode(node), false);
      if (reveal) {
        revealElementRow(node.nodeId, true);
      } else {
        focusElementRow(node.nodeId);
      }
      sendFrameCommand({ type: "highlightNode", nodeId: node.nodeId, reason: reason || "tree-keyboard" });
    }

    function getCurrentElementRowIndex(rows) {
      const activeRow = document.activeElement instanceof HTMLElement
        ? document.activeElement.closest(".dom-row[data-node-id]")
        : null;

      if (activeRow) {
        const focusedIndex = rows.findIndex((row) => row === activeRow);

        if (focusedIndex >= 0) {
          return focusedIndex;
        }
      }

      if (selectedNodeId) {
        const selectedIndex = rows.findIndex((row) => row.dataset.nodeId === selectedNodeId);

        if (selectedIndex >= 0) {
          return selectedIndex;
        }
      }

      if (hoveredNodeId) {
        const hoveredIndex = rows.findIndex((row) => row.dataset.nodeId === hoveredNodeId);

        if (hoveredIndex >= 0) {
          return hoveredIndex;
        }
      }

      return -1;
    }

    function moveElementSelection(delta) {
      const rows = getVisibleElementRows();

      if (rows.length === 0) {
        return;
      }

      const currentIndex = getCurrentElementRowIndex(rows);
      const nextIndex = Math.max(0, Math.min(rows.length - 1, currentIndex + delta));
      const nodeId = rows[nextIndex]?.dataset.nodeId || "";
      const result = findTreeNodeById(domTree, nodeId, null);

      if (result) {
        selectDomNode(result.node, "tree-keyboard");
      }
    }

    function expandSelectedElement() {
      if (!selectedNodeId) {
        moveElementSelection(0);
        return;
      }

      const result = findTreeNodeById(domTree, selectedNodeId, null);

      if (!result) {
        return;
      }

      const nodeKey = getTreeNodeKey(result.node);
      const hasChildren = (result.node.children || []).length > 0;

      if (hasChildren && !expandedNodeIds.has(nodeKey)) {
        expandedNodeIds.add(nodeKey);
        pendingElementFocusNodeId = selectedNodeId;
        renderElements();
      }
    }

    function collapseSelectedElement() {
      if (!selectedNodeId) {
        moveElementSelection(0);
        return;
      }

      const result = findTreeNodeById(domTree, selectedNodeId, null);

      if (!result) {
        return;
      }

      const nodeKey = getTreeNodeKey(result.node);

      if (expandedNodeIds.has(nodeKey)) {
        expandedNodeIds.delete(nodeKey);
        pendingElementFocusNodeId = selectedNodeId;
        renderElements();
        return;
      }

      if (result.parent && result.parent.nodeId) {
        selectDomNode(result.parent, "tree-keyboard");
      }
    }

    function handleElementsTreeKeydown(event) {
      if (event.__kkyElementsTreeHandled) {
        return;
      }

      if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
        return;
      }

      event.__kkyElementsTreeHandled = true;
      event.preventDefault();
      event.stopPropagation();

      if (typeof event.stopImmediatePropagation === "function") {
        event.stopImmediatePropagation();
      }

      if (event.key === "ArrowUp") {
        moveElementSelection(-1);
        return;
      }

      if (event.key === "ArrowDown") {
        moveElementSelection(1);
        return;
      }

      if (event.key === "ArrowRight") {
        expandSelectedElement();
        return;
      }

      collapseSelectedElement();
    }

    function shouldHandleElementsTreeKeydown(event) {
      if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
        return false;
      }

      if (activeDevtoolsTab !== "elements" || elementsSection.hidden) {
        return false;
      }

      const target = event.target;

      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return false;
      }

      if (target instanceof Node && elementsSection.contains(target)) {
        return true;
      }

      const activeElement = document.activeElement;
      if (elementsTreeKeyboardActive && selectedNodeId) {
        return true;
      }

      return elementsTreeKeyboardActive || (activeElement instanceof Node && elementsSection.contains(activeElement));
    }

    function createDomRow(node, depth, options) {
      const row = document.createElement("div");
      const nodeKey = getTreeNodeKey(node);
      const children = node.children || [];
      const hasChildren = children.length > 0;
      const isClosing = Boolean(options && options.closing);

      row.className = "dom-row";
      row.tabIndex = -1;
      row.style.paddingLeft = depth * 14 + "px";
      row.title = node.path || "";
      if (nodeKey) {
        row.dataset.nodeKey = nodeKey;
      }
      row.addEventListener("mousedown", (event) => {
        event.preventDefault();
        activateElementsTreeKeyboard();
      });

      if (!isClosing && node.nodeId && node.nodeId === selectedNodeId) {
        row.classList.add("selected");
      }

      if (!isClosing && node.nodeId && node.nodeId === hoveredNodeId && node.nodeId !== selectedNodeId) {
        row.classList.add("hovered");
      }

      const toggle = document.createElement("button");
      toggle.className = "dom-toggle" + (!hasChildren || isClosing ? " empty" : "");
      toggle.type = "button";
      toggle.textContent = hasChildren && !isClosing
        ? expandedNodeIds.has(nodeKey) ? "▾" : "▸"
        : " ";
      toggle.addEventListener("mousedown", (event) => {
        event.preventDefault();
        activateElementsTreeKeyboard();
      });
      toggle.addEventListener("click", (event) => {
        event.stopPropagation();
        activateElementsTreeKeyboard();

        if (!hasChildren || isClosing) {
          return;
        }

        if (expandedNodeIds.has(nodeKey)) {
          expandedNodeIds.delete(nodeKey);
        } else {
          expandedNodeIds.add(nodeKey);
        }

        if (node.nodeId) {
          pendingElementFocusNodeId = node.nodeId;
        }

        renderElements();
      });
      row.appendChild(toggle);

      if (node.nodeId && !isClosing) {
        row.dataset.nodeId = node.nodeId;
        row.addEventListener("mouseenter", () => {
          setHoveredElement(getElementDescriptorFromNode(node));
          sendFrameCommand({ type: "highlightNode", nodeId: node.nodeId, reason: "tree-hover" });
        });
        row.addEventListener("mouseleave", () => {
          if (hoveredNodeId === node.nodeId && selectedNodeId !== node.nodeId) {
            setHoveredElement(null);
          }

          sendFrameCommand({ type: "clearPreviewHighlight" });
        });
        row.addEventListener("click", () => {
          activateElementsTreeKeyboard();
          const element = getElementDescriptorFromNode(node);
          setSelectedElement(element, inspectElements);
          sendFrameCommand({ type: "highlightNode", nodeId: node.nodeId, pin: inspectElements, reason: "tree-click" });

          pendingElementFocusNodeId = node.nodeId;
          renderElements();
        });
      }

      return row;
    }

    function setInspectElements(enabled, options) {
      inspectElements = Boolean(enabled);
      inspectSelectionPinned = false;
      inspectElementButton.classList.toggle("active", inspectElements);
      inspectElementButton.setAttribute("aria-pressed", String(inspectElements));
      inspectElementButton.textContent = inspectElements ? "추적 중지" : "추적하기";
      sendFrameCommand({ type: "setInspectMode", enabled: inspectElements });

      if (!inspectElements) {
        hoveredElement = null;
        hoveredNodeId = "";
      }

      if (!options || !options.skipRender) {
        renderElements();
      }
    }

    function appendAttributes(row, node) {
      for (const attribute of node.attributes || []) {
        appendSpan(row, "attr-gap", "");
        appendSpan(row, "attr-name", attribute.name);
        appendSpan(row, "markup-punct", '="');
        appendSpan(row, "attr-value", attribute.value);
        appendSpan(row, "markup-punct", '"');
      }
    }

    function renderTreeNode(node, depth) {
      const fragment = document.createDocumentFragment();

      if (!node) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "DOM 트리를 아직 받지 못했습니다.";
        fragment.appendChild(empty);
        return fragment;
      }

      if (node.type === "document") {
        for (const child of node.children || []) {
          fragment.appendChild(renderTreeNode(child, depth));
        }

        return fragment;
      }

      if (node.type === "doctype") {
        const row = createDomRow(node, depth, {});
        appendSpan(row, "node-doctype", "<!DOCTYPE " + (node.name || "html") + ">");
        fragment.appendChild(row);
        return fragment;
      }

      if (node.type === "comment") {
        const row = createDomRow(node, depth, {});
        appendSpan(row, "node-comment", "<!-- " + node.text + " -->");
        fragment.appendChild(row);
        return fragment;
      }

      if (node.type === "text") {
        const row = createDomRow(node, depth, {});
        appendSpan(row, "node-text", node.text);
        fragment.appendChild(row);
        return fragment;
      }

      const nodeKey = getTreeNodeKey(node);
      const children = node.children || [];
      const expanded = expandedNodeIds.has(nodeKey);
      const row = createDomRow(node, depth, {});

      appendSpan(row, "markup-punct", "<");
      appendSpan(row, "node-tag", node.tag || "node");
      appendAttributes(row, node);
      appendSpan(row, "markup-punct", ">");

      if (!expanded && children.length > 0) {
        appendSpan(row, "node-text", " … ");
        appendSpan(row, "markup-punct", "</");
        appendSpan(row, "node-tag", node.tag || "node");
        appendSpan(row, "markup-punct", ">");
      }

      fragment.appendChild(row);

      if (expanded) {
        for (const child of children) {
          fragment.appendChild(renderTreeNode(child, depth + 1));
        }

        if (children.length > 0) {
          const closingRow = createDomRow(node, depth, { closing: true });
          appendSpan(closingRow, "markup-punct", "</");
          appendSpan(closingRow, "node-tag", node.tag || "node");
          appendSpan(closingRow, "markup-punct", ">");
          fragment.appendChild(closingRow);
        }
      }

      return fragment;
    }

    function renderElements() {
      preparePendingElementReveal();
      refreshElementsSearchMatches(true);
      elementsTree.replaceChildren();
      elementsDetail.replaceChildren();

      if (domTree) {
        elementsTree.appendChild(renderTreeNode(domTree, 0));
      } else {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "DOM 트리를 아직 받지 못했습니다. 진단 탭에서 요소 검사 스크립트 주입/실행 메시지를 확인하세요.";
        elementsTree.appendChild(empty);
      }

      updateElementRowHighlights();
      updateElementsSummary();

      if (pendingElementRevealNodeId) {
        if (revealElementRow(pendingElementRevealNodeId, true)) {
          pendingElementRevealNodeId = "";
        }
      }

      if (pendingElementRevealKey) {
        if (revealElementRowByKey(pendingElementRevealKey, pendingElementRevealFocus)) {
          pendingElementRevealKey = "";
          pendingElementRevealFocus = true;
        }
      }

      if (pendingElementFocusNodeId) {
        focusElementRow(pendingElementFocusNodeId);
        pendingElementFocusNodeId = "";
      }
    }

    function getCookieKey(cookie) {
      return [cookie.domain || "", cookie.path || "/", cookie.name || ""].join("\\t");
    }

    function mergeCookies(nextCookies, source) {
      for (const cookie of nextCookies || []) {
        if (!cookie || !cookie.name) {
          continue;
        }

        const normalizedCookie = {
          name: cookie.name,
          value: cookie.value || "",
          domain: source === "document" ? getCurrentHostname() : cookie.domain || getCurrentHostname(),
          path: cookie.path || "/",
          expires: cookie.expires,
          httpOnly: Boolean(cookie.httpOnly),
          secure: Boolean(cookie.secure),
          sameSite: cookie.sameSite || "",
          hostOnly: cookie.hostOnly !== false,
          source: cookie.source || source,
        };

        cookies.set(getCookieKey(normalizedCookie), normalizedCookie);
      }

      renderCookies();
    }

    function getCurrentHostname() {
      try {
        return new URL(currentUrl).hostname;
      } catch {
        return "localhost";
      }
    }

    function requestCookies() {
      cookieOriginLabel.textContent = currentUrl;
      vscodeApi.postMessage({ type: "getCookies", url: currentUrl });
      sendFrameCommand({ type: "listClientCookies" });
    }

    function getCookieExpiresInput(cookie) {
      if (!cookie.expires) {
        return "";
      }

      const date = new Date(cookie.expires);

      if (Number.isNaN(date.getTime())) {
        return "";
      }

      return date.toISOString().slice(0, 16);
    }

    function parseCookieExpiresInput(value) {
      if (!value) {
        return undefined;
      }

      const parsed = Date.parse(value);

      return Number.isFinite(parsed) ? parsed : undefined;
    }

    function getCookieSize(cookie) {
      return String((cookie.name || "").length + (cookie.value || "").length);
    }

    function updateCookieFromInput(key, field, value) {
      const cookie = cookies.get(key);

      if (!cookie) {
        return key;
      }

      if (field === "httpOnly" || field === "secure") {
        cookie[field] = Boolean(value);
      } else if (field === "expires") {
        cookie.expires = parseCookieExpiresInput(String(value));
      } else {
        cookie[field] = String(value);
      }

      if (field === "name" || field === "domain" || field === "path") {
        cookies.delete(key);
        const nextKey = getCookieKey(cookie);
        cookies.set(nextKey, cookie);
        selectedCookieKey = nextKey;
        return nextKey;
      }

      return key;
    }

    function makeCookieInput(cookie, key, field, type) {
      const input = document.createElement("input");
      input.className = "cookie-input";
      input.type = type || "text";
      input.dataset.key = key;
      input.dataset.field = field;

      if (field === "expires") {
        input.value = getCookieExpiresInput(cookie);
      } else if (type === "checkbox") {
        input.checked = Boolean(cookie[field]);
      } else {
        input.value = cookie[field] || "";
      }

      const updateFromDom = () => {
        const row = input.closest(".cookie-row");
        const currentKey = row?.dataset.cookieKey || key;
        const nextKey = updateCookieFromInput(
          currentKey,
          field,
          type === "checkbox" ? input.checked : input.value
        );

        if (row && nextKey) {
          row.dataset.cookieKey = nextKey;
        }
      };

      const selectRow = () => {
        const row = input.closest(".cookie-row");
        selectedCookieKey = row?.dataset.cookieKey || key;
      };

      input.addEventListener(type === "checkbox" ? "change" : "input", updateFromDom);
      input.addEventListener("focus", selectRow);
      input.addEventListener("click", (event) => {
        event.stopPropagation();
        selectRow();
      });
      return input;
    }

    function makeCookieSameSiteSelect(cookie, key) {
      const select = document.createElement("select");
      select.className = "cookie-select";
      select.dataset.key = key;
      select.dataset.field = "sameSite";

      for (const value of ["", "Lax", "Strict", "None"]) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = value || "";
        select.appendChild(option);
      }

      select.value = cookie.sameSite || "";
      const selectRow = () => {
        const row = select.closest(".cookie-row");
        selectedCookieKey = row?.dataset.cookieKey || key;
      };

      select.addEventListener("change", () => {
        const row = select.closest(".cookie-row");
        const currentKey = row?.dataset.cookieKey || key;
        const nextKey = updateCookieFromInput(currentKey, "sameSite", select.value);

        if (row && nextKey) {
          row.dataset.cookieKey = nextKey;
        }
      });
      select.addEventListener("focus", selectRow);
      select.addEventListener("click", (event) => {
        event.stopPropagation();
        selectRow();
      });
      return select;
    }

    function renderCookies() {
      const cookieList = Array.from(cookies.values()).sort((a, b) =>
        (a.domain + a.path + a.name).localeCompare(b.domain + b.path + b.name)
      );
      cookieOriginLabel.textContent = currentUrl + " · " + cookieList.length + "개";
      cookieTable.replaceChildren();

      const head = document.createElement("div");
      head.className = "cookie-head";

      for (const label of ["이름", "값", "도메인", "경로", "Expires", "크기", "HttpOnly", "보안", "SameSite", "소스"]) {
        const cell = document.createElement("div");
        cell.className = "cookie-cell";
        cell.textContent = label;
        head.appendChild(cell);
      }

      cookieTable.appendChild(head);

      if (cookieList.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "아직 쿠키가 없습니다.";
        cookieTable.appendChild(empty);
        return;
      }

      for (const cookie of cookieList) {
        const key = getCookieKey(cookie);
        const row = document.createElement("div");
        row.className = "cookie-row" + (key === selectedCookieKey ? " selected" : "");
        row.dataset.cookieKey = key;
        row.addEventListener("click", () => {
          selectedCookieKey = row.dataset.cookieKey || key;
          renderCookies();
        });

        const name = document.createElement("div");
        name.className = "cookie-cell";
        name.appendChild(makeCookieInput(cookie, key, "name"));

        const value = document.createElement("div");
        value.className = "cookie-cell";
        value.appendChild(makeCookieInput(cookie, key, "value"));

        const domain = document.createElement("div");
        domain.className = "cookie-cell";
        domain.appendChild(makeCookieInput(cookie, key, "domain"));

        const path = document.createElement("div");
        path.className = "cookie-cell";
        path.appendChild(makeCookieInput(cookie, key, "path"));

        const expires = document.createElement("div");
        expires.className = "cookie-cell";
        expires.appendChild(makeCookieInput(cookie, key, "expires", "datetime-local"));

        const size = document.createElement("div");
        size.className = "cookie-cell";
        size.textContent = getCookieSize(cookie);

        const httpOnly = document.createElement("div");
        httpOnly.className = "cookie-cell";
        httpOnly.appendChild(makeCookieInput(cookie, key, "httpOnly", "checkbox"));

        const secure = document.createElement("div");
        secure.className = "cookie-cell";
        secure.appendChild(makeCookieInput(cookie, key, "secure", "checkbox"));

        const sameSite = document.createElement("div");
        sameSite.className = "cookie-cell";
        sameSite.appendChild(makeCookieSameSiteSelect(cookie, key));

        const source = document.createElement("div");
        source.className = "cookie-cell";
        source.textContent = cookie.source || "";

        row.append(name, value, domain, path, expires, size, httpOnly, secure, sameSite, source);
        cookieTable.appendChild(row);
      }
    }

    function getSelectedCookie() {
      return cookies.get(selectedCookieKey);
    }

    function saveSelectedCookie() {
      const cookie = getSelectedCookie();

      if (!cookie || !cookie.name) {
        return;
      }

      vscodeApi.postMessage({ type: "setCookie", url: currentUrl, cookie });
      sendFrameCommand({ type: "setClientCookie", cookie });
      addDiagnostic("info", "쿠키 저장", cookie.name);
    }

    function deleteSelectedCookie() {
      const cookie = getSelectedCookie();

      if (!cookie) {
        return;
      }

      cookies.delete(selectedCookieKey);
      vscodeApi.postMessage({
        type: "deleteCookie",
        url: currentUrl,
        name: cookie.name,
        domain: cookie.domain,
        path: cookie.path,
      });
      sendFrameCommand({ type: "deleteClientCookie", name: cookie.name, path: cookie.path });
      selectedCookieKey = "";
      renderCookies();
      addDiagnostic("info", "쿠키 삭제", cookie.name);
    }

    function addCookie() {
      const cookie = {
        name: "new_cookie",
        value: "",
        domain: getCurrentHostname(),
        path: "/",
        httpOnly: false,
        secure: false,
        sameSite: "Lax",
        hostOnly: true,
        source: "manual",
      };
      selectedCookieKey = getCookieKey(cookie);
      cookies.set(selectedCookieKey, cookie);
      renderCookies();
    }

    function addDiagnostic(level, message, detail) {
      diagnostics.push({
        level,
        message,
        detail: detail || "",
        time: new Date().toLocaleTimeString(),
      });

      renderDiagnostics();
    }

    function setDiagnosticsOpen(open) {
      diagnosticsOpen = open;
      diagnosticsRoot.hidden = !diagnosticsOpen;
      diagnosticsPanel.hidden = !diagnosticsOpen;
      diagnosticsRoot.classList.toggle("open", diagnosticsOpen);
      toolbarDevtoolsButton.classList.toggle("active", diagnosticsOpen);
      toolbarDevtoolsButton.setAttribute("aria-pressed", String(diagnosticsOpen));
      toolbarDevtoolsButton.setAttribute("aria-label", diagnosticsOpen ? "DevTools 닫기" : "DevTools 열기");
      updateDiagnosticsChrome();

      if (diagnosticsOpen) {
        applyDevtoolsPanelWidth(devtoolsPanelWidth);
        applyNetworkNameColumnWidth(networkNameColumnWidth);
      }
    }

    function clearLoadTimer() {
      if (loadTimer) {
        clearTimeout(loadTimer);
        loadTimer = undefined;
      }
    }

    function startLoadWatch(url) {
      clearLoadTimer();
      vscodeApi.postMessage({ type: "probeUrl", url });

      loadTimer = setTimeout(() => {
        addDiagnostic(
          "warning",
          "iframe 로드 이벤트가 지연되고 있습니다.",
          url + " 서버가 실행 중인지, iframe 차단 헤더가 있는지 확인하세요."
        );
      }, 8000);
    }

    function resolveFrameUrl(url) {
      return new Promise((resolve) => {
        const requestId = String(++frameRequestSequence);
        const timeout = setTimeout(() => {
          pendingFrameRequests.delete(requestId);
          resolve({ url, proxied: false });
        }, 3000);

        pendingFrameRequests.set(requestId, (message) => {
          clearTimeout(timeout);
          resolve(message);
        });
        vscodeApi.postMessage({ type: "resolveFrameUrl", requestId, url });
      });
    }

    function updateButtons() {
      backButton.disabled = historyIndex <= 0;
      forwardButton.disabled = historyIndex >= historyEntries.length - 1;
    }

    function normalizeAddress(value) {
      const trimmed = value.trim();

      if (!trimmed) {
        return currentUrl;
      }

      const hasProtocol = /^[a-z][a-z\\d+.-]*:\\/\\//i.test(trimmed);
      const localHostAddress = /^(localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\])([:/]|$)/i.test(trimmed);
      const candidate = hasProtocol ? trimmed : localHostAddress ? "http://" + trimmed : "https://" + trimmed;
      const parsed = new URL(candidate);

      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("Unsupported protocol");
      }

      return parsed.toString();
    }

    function isLocalUrl(value) {
      try {
        const hostname = new URL(value).hostname;
        return hostname === "localhost" ||
          hostname === "127.0.0.1" ||
          hostname === "0.0.0.0" ||
          hostname === "::1" ||
          hostname === "[::1]";
      } catch {
        return false;
      }
    }

    function syncFrameLocation(message) {
      if (!message || typeof message.href !== "string") {
        return;
      }

      let nextUrl;

      try {
        nextUrl = normalizeAddress(message.href);
      } catch {
        return;
      }

      if (message.rawHref) {
        lastFrameUrl = String(message.rawHref);
      }

      if (nextUrl === currentUrl) {
        updateButtons();
        return;
      }

      resetNetworkForNavigation();
      currentUrl = nextUrl;
      addressInput.value = nextUrl;
      clearLoadTimer();

      if (message.replaceHistory && historyEntries.length > 0) {
        historyEntries[historyIndex] = nextUrl;
      } else if (historyEntries[historyIndex] !== nextUrl) {
        historyEntries = historyEntries.slice(0, historyIndex + 1);
        historyEntries.push(nextUrl);
        historyIndex = historyEntries.length - 1;
      }

      updateButtons();

      if (activeDevtoolsTab === "cookies") {
        requestCookies();
      }
    }

    function reloadFrame(status) {
      resetNetworkForNavigation();
      resetConsoleForNavigation();
      frame.src = lastFrameUrl || currentUrl;
      startLoadWatch(currentUrl);
    }

    function navigateTo(value, pushHistory) {
      let nextUrl;

      try {
        nextUrl = normalizeAddress(value);
      } catch {
        addDiagnostic("error", "잘못된 주소입니다.", value);
        addressInput.focus();
        addressInput.select();
        return;
      }

      if (pushHistory && historyEntries[historyIndex] !== nextUrl) {
        historyEntries = historyEntries.slice(0, historyIndex + 1);
        historyEntries.push(nextUrl);
        historyIndex = historyEntries.length - 1;
      }

      currentUrl = nextUrl;
      addressInput.value = nextUrl;
      updateButtons();
      resetNetworkForNavigation();
      resetConsoleForNavigation();
      startLoadWatch(nextUrl);
      const token = ++navigationToken;

      resolveFrameUrl(nextUrl).then((result) => {
        if (token !== navigationToken) {
          return;
        }

        lastFrameUrl = result.url || nextUrl;
        frame.src = lastFrameUrl;

        if (result.proxied) {
          addDiagnostic("info", "로컬 프록시 사용 중", result.detail || nextUrl);
        }
      });
    }

    function navigateHistory(nextIndex) {
      if (nextIndex < 0 || nextIndex >= historyEntries.length) {
        return;
      }

      historyIndex = nextIndex;
      navigateTo(historyEntries[historyIndex], false);
    }

    addressForm.addEventListener("submit", (event) => {
      event.preventDefault();
      navigateTo(addressInput.value, true);
    });

    backButton.addEventListener("click", () => navigateHistory(historyIndex - 1));
    forwardButton.addEventListener("click", () => navigateHistory(historyIndex + 1));
    reloadButton.addEventListener("click", () => reloadFrame("새로고침"));
    homeButton.addEventListener("click", () => navigateTo(homeUrl, true));
    addBookmarkButton.addEventListener("click", () => addBookmarkToFolder(""));
    addBookmarkFolderButton.addEventListener("click", () => addBookmarkFolder(""));
    bookmarkDialogForm.addEventListener("submit", (event) => {
      event.preventDefault();
      submitBookmarkDialog();
    });
    bookmarkCancelButton.addEventListener("click", () => closeBookmarkDialog());
    bookmarkDialogBackdrop.addEventListener("click", (event) => {
      if (event.target === bookmarkDialogBackdrop) {
        closeBookmarkDialog();
      }
    });
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !bookmarkDialogBackdrop.hidden) {
        closeBookmarkDialog();
      }
    });
    document.addEventListener("click", (event) => {
      if (!openBookmarkFolderId) {
        return;
      }

      if (event.target instanceof Node && bookmarksBar.contains(event.target)) {
        return;
      }

      openBookmarkFolderId = "";
      renderBookmarks();
    });
    toolbarDevtoolsButton.addEventListener("click", () => setDiagnosticsOpen(!diagnosticsOpen));
    devtoolsResizer.addEventListener("pointerdown", (event) => startDevtoolsResize(event));
    window.addEventListener("pointermove", (event) => moveDevtoolsResize(event));
    window.addEventListener("pointermove", (event) => moveNetworkNameResize(event));
    window.addEventListener("pointerup", (event) => endDevtoolsResize(event));
    window.addEventListener("pointerup", () => endNetworkNameResize());
    window.addEventListener("pointercancel", (event) => endDevtoolsResize(event));
    window.addEventListener("pointercancel", () => endNetworkNameResize());
    window.addEventListener("resize", () => {
      applyDevtoolsPanelWidth(devtoolsPanelWidth);
      applyNetworkNameColumnWidth(networkNameColumnWidth);
    });
    diagnosticsTab.addEventListener("click", () => setDevtoolsTab("diagnostics"));
    consoleTab.addEventListener("click", () => setDevtoolsTab("console"));
    networkTab.addEventListener("click", () => setDevtoolsTab("network"));
    elementsTab.addEventListener("click", () => setDevtoolsTab("elements"));
    inspectElementButton.addEventListener("click", () => setInspectElements(!inspectElements));
    elementsSearchInput.addEventListener("input", () => setElementsSearchQuery(elementsSearchInput.value));
    elementsSearchInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        navigateElementsSearch(event.shiftKey ? -1 : 1);
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();

        if (elementsSearchInput.value) {
          elementsSearchInput.value = "";
          setElementsSearchQuery("");
        } else {
          activateElementsTreeKeyboard();
        }
      }
    });
    previousElementSearchButton.addEventListener("click", () => {
      navigateElementsSearch(-1);
      elementsSearchInput.focus({ preventScroll: true });
    });
    nextElementSearchButton.addEventListener("click", () => {
      navigateElementsSearch(1);
      elementsSearchInput.focus({ preventScroll: true });
    });
    elementsTree.addEventListener("pointerenter", () => {
      elementsTreeKeyboardActive = true;
    });
    elementsTree.addEventListener("pointerdown", () => activateElementsTreeKeyboard(), true);
    document.addEventListener("pointerdown", (event) => {
      elementsTreeKeyboardActive = event.target instanceof Node && elementsSection.contains(event.target);
    }, true);
    elementsSection.addEventListener("keydown", (event) => {
      if (shouldHandleElementsTreeKeydown(event)) {
        handleElementsTreeKeydown(event);
      }
    }, true);
    elementsTree.addEventListener("keydown", (event) => {
      if (shouldHandleElementsTreeKeydown(event)) {
        handleElementsTreeKeydown(event);
      }
    }, true);
    document.addEventListener("keydown", (event) => {
      if (shouldHandleElementsTreeKeydown(event)) {
        handleElementsTreeKeydown(event);
      }
    }, true);
    window.addEventListener("keydown", (event) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "f" &&
        activeDevtoolsTab === "elements" &&
        !elementsSection.hidden
      ) {
        event.preventDefault();
        event.stopPropagation();

        if (typeof event.stopImmediatePropagation === "function") {
          event.stopImmediatePropagation();
        }

        elementsSearchInput.focus({ preventScroll: true });
        elementsSearchInput.select();
        return;
      }

      if (shouldHandleElementsTreeKeydown(event)) {
        handleElementsTreeKeydown(event);
      }
    }, true);
    elementsTree.addEventListener("mouseleave", () => {
      if (!inspectSelectionPinned) {
        setHoveredElement(null);
        sendFrameCommand({ type: "clearPreviewHighlight" });
      }
    });
    cookiesTab.addEventListener("click", () => setDevtoolsTab("cookies"));
    refreshCookiesButton.addEventListener("click", () => requestCookies());
    addCookieButton.addEventListener("click", () => addCookie());
    saveCookieButton.addEventListener("click", () => saveSelectedCookie());
    deleteCookieButton.addEventListener("click", () => deleteSelectedCookie());
    clearConsoleButton.addEventListener("click", () => clearConsoleEntries());
    preserveConsoleCheckbox.addEventListener("change", () => {
      preserveConsoleLog = preserveConsoleCheckbox.checked;
      saveConsoleSettings();
    });
    consoleFilterInput.addEventListener("input", () => {
      consoleFilterValue = consoleFilterInput.value.trim();
      renderConsole();
    });
    preserveLogCheckbox.addEventListener("change", () => {
      preserveNetworkLogUserSet = true;
      preserveNetworkLog = preserveLogCheckbox.checked;
      saveNetworkSettings();
    });
    disableCacheCheckbox.addEventListener("change", () => {
      setDisableNetworkCache(disableCacheCheckbox.checked);
    });
    networkFilterInput.addEventListener("input", () => {
      networkFilterValue = networkFilterInput.value.trim();
      renderNetwork();
    });
    networkDetailsTabs.addEventListener("click", (event) => {
      const target = event.target;

      if (!(target instanceof HTMLButtonElement)) {
        return;
      }

      activeNetworkDetailTab = target.dataset.detailTab || "headers";
      renderNetworkDetails();
    });
    networkTypeFilters.addEventListener("click", (event) => {
      const target = event.target;

      if (!(target instanceof HTMLButtonElement)) {
        return;
      }

      networkTypeFilter = target.dataset.type || "all";

      for (const button of networkTypeFilters.querySelectorAll(".network-chip")) {
        button.classList.toggle("active", button === target);
      }

      renderNetwork();
    });
    window.addEventListener("message", (event) => {
      const message = event.data;

      if (!message) {
        return;
      }

      if (message.source === "kky-browser-devtools") {
        if (message.type === "devtoolsReady") {
          addDiagnostic("info", "요소 검사 스크립트 실행됨", message.href || currentUrl);
          expandedNodeIds.clear();
          hoveredElement = null;
          selectedElement = null;
          hoveredNodeId = "";
          selectedNodeId = "";
          pendingElementRevealNodeId = "";
          pendingElementFocusNodeId = "";
          pendingElementRevealKey = "";
          pendingElementRevealFocus = true;
          inspectSelectionPinned = false;
          sendFrameCommand({ type: "setInspectMode", enabled: inspectElements });
          requestDomTree();
          renderElements();
          return;
        }

        if (message.type === "devtoolsWarning") {
          addDiagnostic("warning", message.message || "요소 검사 경고", message.detail || "");
          return;
        }

        if (message.type === "locationChanged") {
          syncFrameLocation(message);
          return;
        }

        if (message.type === "networkRequest") {
          updateNetworkRequest(message);
          return;
        }

        if (message.type === "consoleEntry") {
          addConsoleEntry(message);
          return;
        }

        if (message.type === "clientCookies") {
          mergeCookies(message.cookies || [], "document");
          return;
        }

        if (message.type === "domTree") {
          domTree = message.tree;
          renderElements();
        }

        if (message.type === "elementHover") {
          setHoveredElement(message.element);

          if (message.reason === "tree-hover") {
            return;
          }

          if (inspectElements && !inspectSelectionPinned && message.reason !== "tree-hover") {
            queueChromeStyleElementReveal(hoveredNodeId);
          }

          renderElements();
        }

        if (message.type === "elementSelected" || message.type === "elementPinned") {
          setSelectedElement(message.element, false);
          const revealQueued = queueChromeStyleElementReveal(selectedNodeId);

          if (message.type === "elementPinned" && inspectElements) {
            setInspectElements(false, { skipRender: true });
          }

          if (!revealQueued) {
            requestDomTree();
          }

          renderElements();
          activateElementsTreeKeyboard();
        }

        return;
      }

      if (message.type === "networkRequest") {
        updateNetworkRequest(message);
        return;
      }

      if (message.type === "bookmarks") {
        replaceBookmarks(message.bookmarks || []);
        return;
      }

      if (message.type === "cookies") {
        mergeCookies(message.cookies || [], "proxy");
        return;
      }

      if (message.type === "frameUrl") {
        const resolveRequest = pendingFrameRequests.get(message.requestId);

        if (resolveRequest) {
          pendingFrameRequests.delete(message.requestId);
          resolveRequest(message);
        }

        return;
      }

      if (message.type === "diagnostic") {
        addDiagnostic(message.level || "info", message.message || "진단 메시지", message.detail || "");
        return;
      }

      if (message.type !== "autoReload") {
        return;
      }

      if (autoReloadLocalOnly && !isLocalUrl(currentUrl)) {
        addDiagnostic("info", "자동 리로드 건너뜀", currentUrl + " 은 로컬 URL이 아닙니다.");
        return;
      }

      addDiagnostic("info", "파일 변경 감지로 자동 리로드", message.changedPath || currentUrl);
      reloadFrame("자동 리로드");
    });
    window.addEventListener("error", (event) => {
      addDiagnostic("error", "WebView 스크립트 오류", event.message || "알 수 없는 오류");
    });
    window.addEventListener("unhandledrejection", (event) => {
      addDiagnostic("error", "WebView Promise 오류", String(event.reason || "알 수 없는 오류"));
    });
    frame.addEventListener("error", () => {
      addDiagnostic("error", "iframe 로드 실패", currentUrl);
    });
    frame.addEventListener("load", () => {
      clearLoadTimer();
      addDiagnostic("info", "iframe 로드 이벤트 수신", currentUrl);
      window.setTimeout(requestDomTree, 200);
      window.setTimeout(requestDomTree, 1000);
    });

    preserveConsoleCheckbox.checked = preserveConsoleLog;
    preserveLogCheckbox.checked = preserveNetworkLog;
    applyDevtoolsPanelWidth(devtoolsPanelWidth);
    applyNetworkNameColumnWidth(networkNameColumnWidth);
    setDisableNetworkCache(disableNetworkCache);
    renderBookmarks();
    renderDiagnostics();
    renderConsole();
    renderNetwork();
    renderElements();
    addDiagnostic(
      "info",
      "하이브리드 렌더링 모드",
      "앱은 로컬 프록시 iframe에서 실행하고, DevTools/DOM 미러 UI는 WebView DOM에 직접 렌더링합니다."
    );
    setDevtoolsTab("elements");
    navigateTo(homeUrl, false);
  </script>
</body>
</html>`;
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function getNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let nonce = "";

  for (let i = 0; i < 32; i += 1) {
    nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  }

  return nonce;
}
