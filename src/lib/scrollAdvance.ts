type ScrollMetrics = {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
};

export const SCROLL_PREFETCH_OFFSET = 1600;

export function isNearScrollEnd(scroller: ScrollMetrics, threshold = 96): boolean {
  return scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - threshold;
}

type ContinuousManagerLike = {
  check?: (this: ContinuousManagerLike, offsetLeft: number, offsetTop: number) => Promise<unknown>;
};

type ContinuousRenditionLike = {
  manager?: ContinuousManagerLike;
};

export async function primeContinuousScroll(
  rendition: unknown,
  offsetTop = SCROLL_PREFETCH_OFFSET
): Promise<boolean> {
  const manager = (rendition as ContinuousRenditionLike).manager;
  if (!manager || typeof manager.check !== "function") {
    return false;
  }

  try {
    await manager.check.call(manager, 0, offsetTop);
    return true;
  } catch {
    return false;
  }
}

type ScrollDirection = "prev" | "next";

type ScrollContainerLike = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  scrollTo?: (options: ScrollToOptions) => void;
};

type ScrollableRenditionLike = {
  manager?: {
    container?: ScrollContainerLike;
    check?: (offsetLeft?: number, offsetTop?: number) => Promise<unknown>;
  };
};

/**
 * Treat the left and right reading zones as viewport navigation in scroll mode.
 * This also works when a producer put hundreds of comic images in one XHTML
 * chapter, where rendition.next() cannot move between the individual images.
 */
export async function advanceContinuousScroll(
  rendition: unknown,
  direction: ScrollDirection
): Promise<boolean> {
  const manager = (rendition as ScrollableRenditionLike).manager;
  const scroller = manager?.container;
  if (!scroller || !scrollByViewport(scroller, direction)) {
    return false;
  }

  try {
    await manager?.check?.(0, SCROLL_PREFETCH_OFFSET);
  } catch {
    // The scroll itself succeeded; prefetch failure should not block navigation.
  }
  return true;
}

type ImageDocumentContentsLike = {
  document?: {
    documentElement?: { classList: { contains: (name: string) => boolean } } | null;
    scrollingElement?: ScrollContainerLike | null;
  } | null;
};

/**
 * In paginated mode a webtoon-style chapter (dozens of stacked images in one
 * XHTML file) is a single epub.js "page" that scrolls inside its iframe.
 * Page controls move one screen through it; only at the end does the caller
 * let epub.js turn to the neighbouring section.
 */
export function advanceImageDocumentScroll(
  contents: ImageDocumentContentsLike[],
  direction: ScrollDirection
): boolean {
  for (const content of contents) {
    const scroller = getMultiImageDocumentScroller(content);
    if (scroller && scrollByViewport(scroller, direction)) {
      return true;
    }
  }
  return false;
}

/** Show the last screen of a multi-image chapter entered backwards. */
export function scrollImageDocumentToEnd(content: ImageDocumentContentsLike): boolean {
  const scroller = getMultiImageDocumentScroller(content);
  if (!scroller) {
    return false;
  }

  scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  return true;
}

function getMultiImageDocumentScroller(
  content: ImageDocumentContentsLike
): ScrollContainerLike | null {
  const root = content.document?.documentElement;
  if (
    !root ||
    !root.classList.contains("reader-image-document") ||
    root.classList.contains("reader-image-page")
  ) {
    return null;
  }

  return content.document?.scrollingElement ?? null;
}

function scrollByViewport(scroller: ScrollContainerLike, direction: ScrollDirection): boolean {
  if (scroller.clientHeight <= 0) {
    return false;
  }

  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const delta = Math.max(240, Math.round(scroller.clientHeight * 0.88));
  const target = Math.min(
    maxScrollTop,
    Math.max(0, scroller.scrollTop + (direction === "next" ? delta : -delta))
  );
  if (Math.abs(target - scroller.scrollTop) < 2) {
    return false;
  }

  if (typeof scroller.scrollTo === "function") {
    scroller.scrollTo({ top: target, behavior: "smooth" });
  } else {
    scroller.scrollTop = target;
  }
  return true;
}

type ReformattingContentsLike = {
  document?: {
    documentElement?: { classList: { contains: (name: string) => boolean } } | null;
  } | null;
  window?: object | null;
  viewport?: (...args: never[]) => unknown;
  __readerKeepsScrollOnReformat?: boolean;
};

/**
 * epub.js 0.3.93 Contents.viewport() ends with window.scrollTo(0, 0), and
 * Layout.format() calls it on every content resize. That is harmless for
 * paginated text, but image documents scroll inside their iframe (stacked
 * webtoon chapters, zoomed pages), so each lazily decoded image would throw
 * the reader back to the top and cancel any running scroll. Skip only that
 * reset for image documents; the viewport meta update still happens.
 */
export function keepImageDocumentScrollOnReformat(contents: ReformattingContentsLike): void {
  const originalViewport = contents.viewport;
  if (contents.__readerKeepsScrollOnReformat || typeof originalViewport !== "function") {
    return;
  }

  contents.__readerKeepsScrollOnReformat = true;
  contents.viewport = function (this: unknown, ...args: never[]) {
    const contentWindow = contents.window as { scrollTo?: unknown } | null | undefined;
    const isImageDocument = Boolean(
      contents.document?.documentElement?.classList.contains("reader-image-document")
    );
    if (!isImageDocument || !contentWindow) {
      return originalViewport.apply(this, args);
    }

    const ownScrollTo = Object.getOwnPropertyDescriptor(contentWindow, "scrollTo");
    contentWindow.scrollTo = () => {};
    try {
      return originalViewport.apply(this, args);
    } finally {
      if (ownScrollTo) {
        Object.defineProperty(contentWindow, "scrollTo", ownScrollTo);
      } else {
        delete contentWindow.scrollTo;
      }
    }
  };
}
