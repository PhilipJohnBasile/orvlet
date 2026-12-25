export function recordBrowserRendererConsole(state, message) {
  const text = message.text();
  if (
    /\[browser-use\].*(?:webview|guest|navigation|render-process)|\[app\].*browser-use tab|browser tab/iu.test(
      text,
    )
  ) {
    state.rendererBrowserDiagnostics.push(`${message.type()}: ${text}`);
    if (state.rendererBrowserDiagnostics.length > 500) state.rendererBrowserDiagnostics.shift();
  }
}

export async function observeBrowserWebviewMounts(page) {
  await page.evaluate(() => {
    if (window.__orvletBrowserGuestMountObserver) return;
    window.__orvletBrowserGuestMountEvents = [];
    window.__orvletBrowserGuestMountObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes" && record.target.matches("webview")) {
          window.__orvletBrowserGuestMountEvents.push({
            action: "attribute-changed",
            at: performance.now(),
            name: record.attributeName,
            oldValue: record.oldValue,
            value: record.target.getAttribute(record.attributeName),
          });
          continue;
        }
        const addedNodes = new Set(record.addedNodes);
        for (const node of [...record.addedNodes, ...record.removedNodes]) {
          const candidates = [
            ...(node instanceof Element && node.matches("webview") ? [node] : []),
            ...(node instanceof Element ? [...node.querySelectorAll("webview")] : []),
          ];
          for (const element of candidates) {
            const describe = (target) =>
              target instanceof Element
                ? {
                    tag: target.tagName,
                    testId: target.getAttribute("data-testid"),
                    sidePaneTabId: target.getAttribute("data-side-pane-tab-id"),
                    className: target.className?.toString().slice(0, 80) ?? null,
                  }
                : null;
            window.__orvletBrowserGuestMountEvents.push({
              action: addedNodes.has(node) ? "added" : "removed",
              at: performance.now(),
              src: element.getAttribute("src"),
              host: element.parentElement?.tagName ?? null,
              hostClass: element.parentElement?.className?.toString().slice(0, 120) ?? null,
              // The subtree root React inserted or removed, and where: tells a keyed webview
              // replacement apart from a remount of an ancestor component.
              changedRoot: node === element ? "webview" : describe(node),
              mutationTarget: describe(record.target),
            });
            if (window.__orvletBrowserGuestMountEvents.length > 100) {
              window.__orvletBrowserGuestMountEvents.shift();
            }
          }
        }
      }
    });
    window.__orvletBrowserGuestMountObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["src", "partition"],
      attributeOldValue: true,
      childList: true,
      subtree: true,
    });
  });
}

export async function captureBrowserGuestObservation(app, page) {
  const electronGuests = await app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((contents) => contents.getType() === "webview")
      .map((contents) => ({
        id: contents.id,
        url: contents.getURL(),
        destroyed: contents.isDestroyed(),
        crashed: contents.isCrashed(),
      })),
  );
  const rendererViews = await page
    .locator("webview")
    .evaluateAll((elements) =>
      elements.map((element) => {
        let webContentsId = null;
        let webContentsIdError;
        try {
          webContentsId = element.getWebContentsId?.() ?? null;
        } catch (error) {
          webContentsIdError = error instanceof Error ? error.message : String(error);
        }
        return {
          partition: element.getAttribute("partition"),
          src: element.getAttribute("src"),
          webContentsId,
          ...(webContentsIdError ? { webContentsIdError } : {}),
          sidePaneTabId: element.closest("[data-side-pane-tab-id]")?.dataset.sidePaneTabId ?? null,
        };
      }),
    )
    .catch((error) => [{ error: error instanceof Error ? error.message : String(error) }]);
  const pageState = await page
    .evaluate(() => ({
      browserMountObserverInstalled: Boolean(window.__orvletBrowserGuestMountObserver),
      performanceTimeOrigin: performance.timeOrigin,
      addressValue: document.querySelector('[data-testid="browser-address-input"]')?.value ?? null,
      tabs: [...document.querySelectorAll('[role="tab"]')]
        .filter((element) => element.getClientRects().length > 0)
        .map((element) => ({
          text: element.textContent?.trim().slice(0, 80) ?? "",
          selected: element.getAttribute("aria-selected"),
          state: element.getAttribute("data-state"),
          sidePaneTabId: element.getAttribute("data-side-pane-tab-id"),
        })),
      sidePaneTabMarkers: [...document.querySelectorAll("[data-side-pane-tab-id]")].map((element) =>
        element.getAttribute("data-side-pane-tab-id"),
      ),
      mountEvents: window.__orvletBrowserGuestMountEvents ?? [],
    }))
    .catch((error) => ({
      error: error instanceof Error ? error.message : String(error),
    }));
  return { electronGuests, rendererViews, pageState };
}

export function createBrowserGuestFinder({ state, waitFor }) {
  return async function findBrowserGuest({ exactUrl, urlIncludes }, label) {
    let lastObservationAt = 0;
    return waitFor(async () => {
      const record = await state.app.evaluate(
        ({ webContents }, match) => {
          return webContents
            .getAllWebContents()
            .map((contents) => ({
              id: contents.id,
              type: contents.getType(),
              url: contents.getURL(),
            }))
            .find(
              (contents) =>
                contents.type === "webview" &&
                (match.exactUrl
                  ? contents.url === match.exactUrl
                  : contents.url.includes(match.urlIncludes)),
            );
        },
        { exactUrl, urlIncludes },
      );
      if (!record && Date.now() - lastObservationAt >= 1_000) {
        lastObservationAt = Date.now();
        state.browserGuestObservations.push({
          at: new Date().toISOString(),
          ...(await captureBrowserGuestObservation(state.app, state.page)),
        });
        if (state.browserGuestObservations.length > 20) state.browserGuestObservations.shift();
      }
      return record ?? false;
    }, label);
  };
}

/** Records Main-side lifecycle events of every webview guest created after installation. */
export async function installGuestLifecycleProbe(app) {
  await app.evaluate(({ app: electronApp }) => {
    if (globalThis.__orvletGuestLifecycleEvents) return;
    const events = [];
    globalThis.__orvletGuestLifecycleEvents = events;
    const push = (entry) => {
      events.push({ at: Date.now(), ...entry });
      if (events.length > 400) events.shift();
    };
    electronApp.on("web-contents-created", (_event, contents) => {
      if (contents.getType() !== "webview") return;
      const id = contents.id;
      push({ id, event: "created" });
      contents.on("render-process-gone", (_e, details) =>
        push({
          id,
          event: "render-process-gone",
          reason: details.reason,
          exitCode: details.exitCode,
        }),
      );
      contents.on("did-fail-load", (_e, errorCode, errorDescription, url, isMainFrame) =>
        push({
          id,
          event: "did-fail-load",
          errorCode,
          errorDescription,
          url,
          isMainFrame,
        }),
      );
      contents.on("did-navigate", (_e, url) => push({ id, event: "did-navigate", url }));
      contents.on("destroyed", () => push({ id, event: "destroyed" }));
    });
  });
}

export async function readGuestLifecycleProbe(app) {
  return app
    .evaluate(() => (globalThis.__orvletGuestLifecycleEvents ?? []).slice(-120))
    .catch((error) => [{ error: error instanceof Error ? error.message : String(error) }]);
}
