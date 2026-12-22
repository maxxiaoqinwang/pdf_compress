import type { Book, Rendition } from "epubjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachLazyResourceCleanup,
  installLazyEpubResourceLoading,
  resolveArchiveResource,
  type LazyEpubResourceController
} from "./lazyEpubResources";

describe("resolveArchiveResource", () => {
  it("resolves an EPUB-relative asset and preserves SVG fragments", () => {
    expect(
      resolveArchiveResource("../Images/page 1.jpg?quality=high#crop", "/OPS/Text/chapter.xhtml")
    ).toEqual({
      path: "/OPS/Images/page%201.jpg",
      suffix: "#crop"
    });
  });

  it("supports resources rooted at the EPUB archive root", () => {
    expect(resolveArchiveResource("/fonts/body.woff2", "/OPS/Text/chapter.xhtml")).toEqual({
      path: "/fonts/body.woff2",
      suffix: ""
    });
  });

  it("leaves network, data, blob and same-document references untouched", () => {
    expect(resolveArchiveResource("https://example.com/cover.jpg", "/OPS/chapter.xhtml")).toBeNull();
    expect(resolveArchiveResource("data:image/png;base64,abc", "/OPS/chapter.xhtml")).toBeNull();
    expect(resolveArchiveResource("blob:https://reader.test/id", "/OPS/chapter.xhtml")).toBeNull();
    expect(resolveArchiveResource("#footnote", "/OPS/chapter.xhtml")).toBeNull();
  });
});

describe("installLazyEpubResourceLoading", () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  it("disables epub.js' eager replacement pass before the book opens", async () => {
    const eagerReplacements = vi.fn(async () => undefined);
    const book = {
      replacements: eagerReplacements,
      archive: undefined,
      spine: {
        hooks: {
          content: {
            register: vi.fn(),
            deregister: vi.fn()
          }
        }
      }
    } as unknown as Book;

    const controller = installLazyEpubResourceLoading(book);
    await (book as unknown as { replacements: () => Promise<unknown> }).replacements();

    expect(eagerReplacements).not.toHaveBeenCalled();
    controller.destroy();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("creates only the current section image URL and releases it when the view leaves", async () => {
    let contentHook:
      | ((document: Document, section: { url: string; unload: () => void }) => Promise<void>)
      | undefined;
    const unload = vi.fn();
    const getBlob = vi.fn(async () => new Blob(["page"], { type: "image/jpeg" }));
    const createObjectURL = vi.fn(() => "blob:https://reader.test/page-1");
    const revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;

    const book = {
      archive: {
        getBlob,
        getText: vi.fn()
      },
      spine: {
        hooks: {
          content: {
            register(hook: typeof contentHook) {
              contentHook = hook;
            },
            deregister: vi.fn()
          }
        }
      }
    } as unknown as Book;

    const controller = installLazyEpubResourceLoading(book);
    const document = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="../Images/page.jpg" /></body></html>',
      "application/xhtml+xml"
    );
    const section = { url: "/OPS/Text/page.xhtml", unload };

    expect(contentHook).toBeTypeOf("function");
    await contentHook?.(document, section);

    // Merely parsing a chapter must not inflate its image. The first nearby
    // image is requested only after epub.js has attached the document.
    expect(getBlob).not.toHaveBeenCalled();
    controller.activateDocument(document);
    await vi.waitFor(() => {
      expect(getBlob).toHaveBeenCalledWith("/OPS/Images/page.jpg");
      expect(document.querySelector("img")?.getAttribute("src")).toBe(
        "blob:https://reader.test/page-1"
      );
    });

    controller.releaseSection(section);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://reader.test/page-1");
    expect(unload).toHaveBeenCalledOnce();
  });

  it("defers the remaining images when one chapter contains the entire comic", async () => {
    let contentHook:
      | ((document: Document, section: { url: string; unload: () => void }) => Promise<void>)
      | undefined;
    const getBlob = vi.fn(async (path: string) => new Blob([path], { type: "image/jpeg" }));
    URL.createObjectURL = vi.fn((blob: Blob) => `blob:https://reader.test/${blob.size}`);
    URL.revokeObjectURL = vi.fn();

    const book = {
      archive: { getBlob, getText: vi.fn() },
      spine: {
        hooks: {
          content: {
            register(hook: typeof contentHook) {
              contentHook = hook;
            },
            deregister: vi.fn()
          }
        }
      }
    } as unknown as Book;

    const controller = installLazyEpubResourceLoading(book);
    const document = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <img src="../Images/page-1.jpg" width="1200" height="1800" />
        <img src="../Images/page-2.jpg" width="1200" height="1800" />
        <img src="../Images/page-3.jpg" width="1200" height="1800" />
      </body></html>`,
      "application/xhtml+xml"
    );
    const section = { url: "/OPS/Text/all-pages.xhtml", unload: vi.fn() };
    Array.from(document.querySelectorAll("img")).forEach((image, index) => {
      Object.defineProperty(image, "getBoundingClientRect", {
        configurable: true,
        value: () => ({
          x: 0,
          y: index * 5000,
          left: 0,
          right: 390,
          top: index * 5000,
          bottom: index * 5000 + 1000,
          width: 390,
          height: 1000,
          toJSON: () => ({})
        })
      });
    });

    await contentHook?.(document, section);
    expect(getBlob).not.toHaveBeenCalled();

    controller.activateDocument(document);
    await vi.waitFor(() => expect(getBlob).toHaveBeenCalledTimes(1));

    expect(getBlob).toHaveBeenCalledWith("/OPS/Images/page-1.jpg");
    expect(
      Array.from(document.querySelectorAll("img")).map((image) =>
        image.getAttribute("data-reader-lazy-state")
      )
    ).toEqual(["loaded", "pending", "pending"]);

    controller.destroy();
  });

  it("loads only nearby horizontal columns in a single-chapter paginated comic", async () => {
    let contentHook:
      | ((document: Document, section: { url: string; unload: () => void }) => Promise<void>)
      | undefined;
    const getBlob = vi.fn(async (path: string) => new Blob([path], { type: "image/jpeg" }));
    URL.createObjectURL = vi.fn((blob: Blob) => `blob:https://reader.test/${blob.size}`);
    URL.revokeObjectURL = vi.fn();

    const book = {
      archive: { getBlob, getText: vi.fn() },
      spine: {
        hooks: {
          content: {
            register(hook: typeof contentHook) {
              contentHook = hook;
            },
            deregister: vi.fn()
          }
        }
      }
    } as unknown as Book;

    const controller = installLazyEpubResourceLoading(book);
    const document = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <img src="../Images/page-1.jpg" width="1200" height="1800" />
        <img src="../Images/page-2.jpg" width="1200" height="1800" />
        <img src="../Images/page-3.jpg" width="1200" height="1800" />
      </body></html>`,
      "application/xhtml+xml"
    );
    const section = { url: "/OPS/Text/all-pages.xhtml", unload: vi.fn() };
    Array.from(document.querySelectorAll("img")).forEach((image, index) => {
      Object.defineProperty(image, "getBoundingClientRect", {
        configurable: true,
        value: () => ({
          x: index * 5000,
          y: 0,
          left: index * 5000,
          right: index * 5000 + 390,
          top: 0,
          bottom: 800,
          width: 390,
          height: 800,
          toJSON: () => ({})
        })
      });
    });

    await contentHook?.(document, section);
    controller.activateDocument(document);
    await vi.waitFor(() => expect(getBlob).toHaveBeenCalledTimes(1));

    expect(getBlob).toHaveBeenCalledWith("/OPS/Images/page-1.jpg");
    expect(
      Array.from(document.querySelectorAll("img")).map((image) =>
        image.getAttribute("data-reader-lazy-state")
      )
    ).toEqual(["loaded", "pending", "pending"]);

    controller.destroy();
  });

  describe("inside a sandboxed iframe whose own callbacks never run (WebKit)", () => {
    // epub.js sandboxes its iframe without allow-scripts. WebKit then drops
    // every requestAnimationFrame, scroll, resize and load callback registered
    // on that iframe's window or document; only the reader's window still runs.
    function renderStripChapter() {
      let contentHook:
        | ((document: Document, section: { url: string; unload: () => void }) => Promise<void>)
        | undefined;
      const getBlob = vi.fn(async (path: string) => new Blob([path], { type: "image/jpeg" }));
      URL.createObjectURL = vi.fn((blob: Blob) => `blob:https://reader.test/${blob.size}`);
      URL.revokeObjectURL = vi.fn();
      const book = {
        archive: { getBlob, getText: vi.fn() },
        spine: {
          hooks: {
            content: {
              register(hook: typeof contentHook) {
                contentHook = hook;
              },
              deregister: vi.fn()
            }
          }
        }
      } as unknown as Book;
      const controller = installLazyEpubResourceLoading(book);
      const document = new DOMParser().parseFromString(
        `<html xmlns="http://www.w3.org/1999/xhtml"><body>
          <div><img src="../Images/strip-1.jpg" /></div>
          <div><img src="../Images/strip-2.jpg" /></div>
          <div><img src="../Images/strip-3.jpg" /></div>
        </body></html>`,
        "application/xhtml+xml"
      );
      const sandboxedWindow = {
        innerWidth: 390,
        innerHeight: 844,
        frameElement: null,
        requestAnimationFrame: vi.fn(() => 1),
        cancelAnimationFrame: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      };
      Object.defineProperty(document, "defaultView", { configurable: true, value: sandboxedWindow });
      const tops = [0, 5000, 10000];
      Array.from(document.querySelectorAll("img")).forEach((image, index) => {
        Object.defineProperty(image, "getBoundingClientRect", {
          configurable: true,
          value: () => ({
            x: 0,
            y: tops[index],
            left: 0,
            right: 390,
            top: tops[index],
            bottom: tops[index] + 2000,
            width: 390,
            height: 2000,
            toJSON: () => ({})
          })
        });
      });
      const section = { url: "/OPS/Text/strips.xhtml", unload: vi.fn() };
      return { contentHook: () => contentHook, controller, document, getBlob, section, tops };
    }

    it("still loads a strip once it scrolls into view", async () => {
      const { contentHook, controller, document, getBlob, section, tops } = renderStripChapter();
      await contentHook()?.(document, section);
      controller.activateDocument(document);
      await vi.waitFor(() => expect(getBlob).toHaveBeenCalledWith("/OPS/Images/strip-1.jpg"));

      // The chapter scrolls inside its iframe; WebKit fires no event for it.
      tops[1] = 100;
      await vi.waitFor(() => expect(getBlob).toHaveBeenCalledWith("/OPS/Images/strip-2.jpg"));
      expect(getBlob).not.toHaveBeenCalledWith("/OPS/Images/strip-3.jpg");

      controller.destroy();
    });

    it("keeps a decoded strip's aspect ratio without its load event", async () => {
      const { contentHook, controller, document, getBlob, section } = renderStripChapter();
      await contentHook()?.(document, section);
      controller.activateDocument(document);
      await vi.waitFor(() => expect(getBlob).toHaveBeenCalledWith("/OPS/Images/strip-1.jpg"));

      const strip = document.querySelector("img") as HTMLImageElement;
      Object.defineProperty(strip, "naturalWidth", { configurable: true, value: 720 });
      Object.defineProperty(strip, "naturalHeight", { configurable: true, value: 4200 });

      // Without it, an unloaded strip above the screen collapses to the generic
      // placeholder height and the page jumps.
      await vi.waitFor(() => expect(strip.style.getPropertyValue("aspect-ratio")).toBe("720 / 4200"));
      expect(strip.classList.contains("reader-lazy-needs-size")).toBe(false);

      controller.destroy();
    });
  });

  it("parks unloaded images on a placeholder GIF that carries pixel data", async () => {
    let contentHook:
      | ((document: Document, section: { url: string; unload: () => void }) => Promise<void>)
      | undefined;
    const book = {
      archive: { getBlob: vi.fn(), getText: vi.fn() },
      spine: {
        hooks: {
          content: {
            register(hook: typeof contentHook) {
              contentHook = hook;
            },
            deregister: vi.fn()
          }
        }
      }
    } as unknown as Book;
    const controller = installLazyEpubResourceLoading(book);
    const document = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="../Images/page.jpg" /></body></html>',
      "application/xhtml+xml"
    );
    await contentHook?.(document, { url: "/OPS/Text/page.xhtml", unload: vi.fn() });

    const source = document.querySelector("img")?.getAttribute("src") ?? "";
    expect(source.startsWith("data:image/gif;base64,")).toBe(true);
    // iOS shows a broken-image "?" for a GIF whose image has no data sub-block.
    expect(getFirstGifImageDataLength(atob(source.split(",")[1]))).toBeGreaterThan(0);

    controller.destroy();
  });

  it("rewrites only the rendered chapter stylesheet and its referenced assets", async () => {
    let contentHook:
      | ((document: Document, section: { url: string; unload: () => void }) => Promise<void>)
      | undefined;
    const getBlob = vi.fn(async (path: string) =>
      new Blob([path], { type: path.endsWith(".woff2") ? "font/woff2" : "image/jpeg" })
    );
    const getText = vi.fn(async () =>
      '@font-face{src:url("../Fonts/body.woff2")} body{background:url(../Images/paper.jpg)}'
    );
    const createdBlobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return `blob:https://reader.test/resource-${createdBlobs.length}`;
    });
    URL.revokeObjectURL = vi.fn();

    const book = {
      archive: { getBlob, getText },
      spine: {
        hooks: {
          content: {
            register(hook: typeof contentHook) {
              contentHook = hook;
            },
            deregister: vi.fn()
          }
        }
      }
    } as unknown as Book;

    const controller = installLazyEpubResourceLoading(book);
    const document = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="../Styles/book.css" /></head><body><p>Text</p></body></html>',
      "application/xhtml+xml"
    );
    const section = { url: "/OPS/Text/chapter.xhtml", unload: vi.fn() };

    await contentHook?.(document, section);

    expect(getText).toHaveBeenCalledWith("/OPS/Styles/book.css");
    expect(getBlob).toHaveBeenCalledWith("/OPS/Fonts/body.woff2");
    expect(getBlob).toHaveBeenCalledWith("/OPS/Images/paper.jpg");
    expect(getBlob).not.toHaveBeenCalledWith("/OPS/Images/unused.jpg");
    expect(document.querySelector("link")?.getAttribute("href")).toMatch(/^blob:/);

    const cssBlob = createdBlobs.find((blob) => blob.type === "text/css");
    expect(cssBlob?.type).toBe("text/css");
    expect(createdBlobs).toHaveLength(3);

    controller.destroy();
  });
});

describe("attachLazyResourceCleanup", () => {
  it("releases sections after epub.js removes or clears their iframe views", () => {
    const first = { section: { index: 0 } };
    const second = { section: { index: 1 } };
    const renderedViews = [first, second];
    const originalRemove = vi.fn((view: typeof first) => {
      renderedViews.splice(renderedViews.indexOf(view), 1);
    });
    const originalClear = vi.fn(() => {
      renderedViews.splice(0);
    });
    const views = {
      all: () => [...renderedViews],
      remove: originalRemove,
      clear: originalClear
    };
    const releaseSection = vi.fn();
    const controller = {
      activateDocument: vi.fn(),
      releaseSection,
      resetRenderedSections: vi.fn(),
      destroy: vi.fn()
    } satisfies LazyEpubResourceController;

    const rendition = { manager: { views } } as unknown as Rendition;
    const detach = attachLazyResourceCleanup(rendition, controller);

    views.remove(first);
    expect(originalRemove).toHaveBeenCalledWith(first);
    expect(releaseSection).toHaveBeenCalledWith(first.section);

    views.clear();
    expect(originalClear).toHaveBeenCalledOnce();
    expect(releaseSection).toHaveBeenCalledWith(second.section);

    detach();
    expect(views.remove).toBe(originalRemove);
    expect(views.clear).toBe(originalClear);
  });

  it("waits for the attached lifecycle when epub.js has not created the view list yet", async () => {
    const section = { index: 0 };
    const view = { section };
    const originalRemove = vi.fn();
    const views = {
      all: () => [view],
      remove: originalRemove,
      clear: vi.fn()
    };
    const listeners = new Map<string, () => void>();
    const releaseSection = vi.fn();
    const controller = {
      activateDocument: vi.fn(),
      releaseSection,
      resetRenderedSections: vi.fn(),
      destroy: vi.fn()
    } satisfies LazyEpubResourceController;
    const renditionInternals: {
      started: Promise<void>;
      manager: { views?: typeof views };
      on: (event: string, listener: () => void) => void;
      off: (event: string, listener: () => void) => void;
    } = {
      started: Promise.resolve(),
      manager: {},
      on(event, listener) {
        listeners.set(event, listener);
      },
      off(event, listener) {
        if (listeners.get(event) === listener) {
          listeners.delete(event);
        }
      }
    };

    const detach = attachLazyResourceCleanup(
      renditionInternals as unknown as Rendition,
      controller
    );
    await Promise.resolve();

    renditionInternals.manager.views = views;
    listeners.get("attached")?.();
    views.remove(view);

    expect(originalRemove).toHaveBeenCalledWith(view);
    expect(releaseSection).toHaveBeenCalledWith(section);

    detach();
    expect(listeners.has("attached")).toBe(false);
    expect(views.remove).toBe(originalRemove);
  });
});

/** Length of the first data sub-block of the first image in a GIF byte string. */
function getFirstGifImageDataLength(gif: string): number {
  const byte = (index: number) => gif.charCodeAt(index);
  const colorTableSize = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0);
  let offset = 13 + colorTableSize(byte(10));
  while (offset < gif.length) {
    const marker = byte(offset);
    if (marker === 0x21) {
      offset += 2;
      while (byte(offset) !== 0) {
        offset += byte(offset) + 1;
      }
      offset += 1;
    } else if (marker === 0x2c) {
      offset += 10 + colorTableSize(byte(offset + 9));
      return byte(offset + 1);
    } else {
      return 0;
    }
  }
  return 0;
}
