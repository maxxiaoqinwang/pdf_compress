import { describe, expect, it, vi } from "vitest";
import {
  advanceContinuousScroll,
  advanceImageDocumentScroll,
  isNearScrollEnd,
  keepImageDocumentScrollOnReformat,
  primeContinuousScroll,
  scrollImageDocumentToEnd
} from "./scrollAdvance";

function createImageDocumentContents(
  classNames: string[],
  metrics: { scrollTop: number; clientHeight: number; scrollHeight: number }
) {
  const scroller = { ...metrics, scrollTo: vi.fn() };
  const classes = new Set(classNames);
  return {
    scroller,
    contents: {
      document: {
        documentElement: { classList: { contains: (name: string) => classes.has(name) } },
        scrollingElement: scroller
      }
    }
  };
}

describe("isNearScrollEnd", () => {
  it("detects when a scroller is near the bottom", () => {
    expect(isNearScrollEnd({ scrollTop: 650, clientHeight: 300, scrollHeight: 980 }, 40)).toBe(
      true
    );
  });

  it("ignores scroll positions with more content below", () => {
    expect(isNearScrollEnd({ scrollTop: 200, clientHeight: 300, scrollHeight: 980 }, 40)).toBe(
      false
    );
  });
});

describe("primeContinuousScroll", () => {
  it("asks epub.js continuous manager to append nearby sections without changing display target", async () => {
    const calls: Array<[number, number]> = [];

    const didPrime = await primeContinuousScroll({
      manager: {
        check(offsetLeft: number, offsetTop: number) {
          calls.push([offsetLeft, offsetTop]);
          return Promise.resolve();
        }
      }
    });

    expect(didPrime).toBe(true);
    expect(calls).toEqual([[0, 1600]]);
  });

  it("reports unsupported when the rendition has no continuous manager check hook", async () => {
    await expect(primeContinuousScroll({})).resolves.toBe(false);
  });

  it("treats a busy continuous manager as unsupported instead of throwing", async () => {
    await expect(
      primeContinuousScroll({
        manager: {
          check() {
            return Promise.reject(new Error("manager is busy"));
          }
        }
      })
    ).resolves.toBe(false);
  });
});

describe("advanceContinuousScroll", () => {
  it("moves almost one viewport forward and primes nearby content", async () => {
    const scrollTo = vi.fn();
    const check = vi.fn(async () => undefined);
    const rendition = {
      manager: {
        container: {
          scrollTop: 200,
          clientHeight: 800,
          scrollHeight: 3000,
          scrollTo
        },
        check
      }
    };

    await expect(advanceContinuousScroll(rendition, "next")).resolves.toBe(true);
    expect(scrollTo).toHaveBeenCalledWith({ top: 904, behavior: "smooth" });
    expect(check).toHaveBeenCalledWith(0, 1600);
  });

  it("moves backward and falls back to assigning scrollTop", async () => {
    const container = {
      scrollTop: 900,
      clientHeight: 500,
      scrollHeight: 3000
    };

    await expect(
      advanceContinuousScroll({ manager: { container } }, "prev")
    ).resolves.toBe(true);
    expect(container.scrollTop).toBe(460);
  });

  it("returns false at the beginning or end of the scrolling document", async () => {
    await expect(
      advanceContinuousScroll(
        { manager: { container: { scrollTop: 0, clientHeight: 800, scrollHeight: 2400 } } },
        "prev"
      )
    ).resolves.toBe(false);

    await expect(
      advanceContinuousScroll(
        { manager: { container: { scrollTop: 1600, clientHeight: 800, scrollHeight: 2400 } } },
        "next"
      )
    ).resolves.toBe(false);
  });
});

describe("advanceImageDocumentScroll", () => {
  it("pages through a multi-image chapter before epub.js turns to the next section", () => {
    const { contents, scroller } = createImageDocumentContents(["reader-image-document"], {
      scrollTop: 0,
      clientHeight: 844,
      scrollHeight: 33592
    });

    expect(advanceImageDocumentScroll([contents], "next")).toBe(true);
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 743, behavior: "smooth" });
  });

  it("lets the page turn happen at the end or start of the chapter", () => {
    const atEnd = createImageDocumentContents(["reader-image-document"], {
      scrollTop: 32748,
      clientHeight: 844,
      scrollHeight: 33592
    });
    const atStart = createImageDocumentContents(["reader-image-document"], {
      scrollTop: 0,
      clientHeight: 844,
      scrollHeight: 33592
    });

    expect(advanceImageDocumentScroll([atEnd.contents], "next")).toBe(false);
    expect(advanceImageDocumentScroll([atStart.contents], "prev")).toBe(false);
  });

  it("leaves single-image pages and text chapters to the normal page turn", () => {
    const singleImage = createImageDocumentContents(
      ["reader-image-document", "reader-image-page"],
      { scrollTop: 0, clientHeight: 844, scrollHeight: 2400 }
    );
    const text = createImageDocumentContents([], {
      scrollTop: 0,
      clientHeight: 844,
      scrollHeight: 2400
    });

    expect(advanceImageDocumentScroll([singleImage.contents, text.contents], "next")).toBe(false);
    expect(singleImage.scroller.scrollTo).not.toHaveBeenCalled();
    expect(text.scroller.scrollTo).not.toHaveBeenCalled();
  });
});

describe("scrollImageDocumentToEnd", () => {
  it("lands at the end of a multi-image chapter reached with the previous-page control", () => {
    const { contents, scroller } = createImageDocumentContents(["reader-image-document"], {
      scrollTop: 0,
      clientHeight: 844,
      scrollHeight: 30000
    });

    expect(scrollImageDocumentToEnd(contents)).toBe(true);
    expect(scroller.scrollTop).toBe(29156);
  });

  it("ignores single-image pages", () => {
    const { contents, scroller } = createImageDocumentContents(
      ["reader-image-document", "reader-image-page"],
      { scrollTop: 0, clientHeight: 844, scrollHeight: 2400 }
    );

    expect(scrollImageDocumentToEnd(contents)).toBe(false);
    expect(scroller.scrollTop).toBe(0);
  });
});

describe("keepImageDocumentScrollOnReformat", () => {
  function createReformattingContents(classNames: string[]) {
    const scroller = { scrollTop: 3000 };
    const classes = new Set(classNames);
    const scrollTo = vi.fn(() => {
      scroller.scrollTop = 0;
    });
    const contents = {
      document: {
        documentElement: { classList: { contains: (name: string) => classes.has(name) } }
      },
      window: { scrollTo } as { scrollTo: (x: number, y: number) => void },
      meta: "",
      // Mirrors epub.js 0.3.93: Contents.viewport() rewrites the viewport meta
      // and then calls this.window.scrollTo(0, 0). Layout.format() runs it on
      // every content resize, i.e. whenever a lazy image is decoded.
      viewport(this: { window: { scrollTo: (x: number, y: number) => void }; meta: string }, options?: { width: number }) {
        this.meta = `width=${options?.width}`;
        this.window.scrollTo(0, 0);
        return options;
      }
    };
    return { contents, scroller, scrollTo };
  }

  it("keeps the reading position of an image document when epub.js re-formats it", () => {
    const { contents, scroller, scrollTo } = createReformattingContents(["reader-image-document"]);

    keepImageDocumentScrollOnReformat(contents);
    keepImageDocumentScrollOnReformat(contents);
    const settings = { width: 390 };

    expect(contents.viewport(settings)).toBe(settings);
    expect(contents.meta).toBe("width=390");
    expect(scroller.scrollTop).toBe(3000);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(contents.window.scrollTo).toBe(scrollTo);
  });

  it("keeps epub.js' reset for text chapters", () => {
    const { contents, scroller, scrollTo } = createReformattingContents([]);

    keepImageDocumentScrollOnReformat(contents);
    contents.viewport({ width: 390 });

    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    expect(scroller.scrollTop).toBe(0);
  });
});
