// SPDX-License-Identifier: AGPL-3.0-only
/**
 * One-tap screenshot of the current view for the feedback form (issue #2895,
 * epic #2909). Rasterizes a DOM node to a PNG `File` entirely client-side with
 * `modern-screenshot` (canvas + SVG `foreignObject`), so it needs neither a
 * secure context nor an OS screen picker — `getDisplayMedia` is unusable over
 * the plain-HTTP Tailscale deployment and on iOS Safari.
 *
 * The library is loaded with a dynamic `import()` so it stays out of the main
 * chunk (which once crossed the PWA precache limit, `web/vite.config.ts`) and off
 * every page that never opens the feedback form.
 *
 * The capture is bounded (R7; issue #7244): the long edge is capped, the canvas
 * size is capped, and the whole capture (library load, image wait, render and
 * encode) has one time limit counted from the call. Only what can appear in the
 * picture is cloned: the children of a block that lies wholly outside the
 * captured node's rectangle are left out (its box stays, so the layout and the
 * restored scroll offset do not move), and no CSS custom property is copied
 * onto the clone. The clone gives the page back to the browser every
 * {@link SCREENSHOT_CLONE_SLICE_MS} ms, so the page keeps painting and
 * answering input while it runs; it does so only with a sandbox frame that has
 * finished loading (see {@link isSandboxLoaded}), and clones in one piece, as
 * before, when none loads. At most one rendering pipeline runs per capture: a
 * render that fails or encodes to nothing gets one more render at a smaller
 * scale, a blank render one more at the same scale, and a render that timed
 * out or was cancelled none. An image over the free byte budget is scaled down
 * from its
 * own canvas, never cloned again. When the second render fails too the
 * function throws a {@link CaptureError}; the caller shows a non-fatal toast
 * (R4). An image still over the budget is returned rather than thrown, so the
 * attachment planner surfaces its standard total-size rejection.
 *
 * Framework-agnostic (no React imports) — the feedback modal owns consent, the
 * preview, and the attachment list.
 */

import type { Context, Options } from "modern-screenshot";

/** Longest edge of a captured screenshot, in output pixels (R7). */
export const SCREENSHOT_MAX_EDGE_PX = 2560;

/** Upper bound on the capture scale, whatever the device pixel ratio (R7). */
export const SCREENSHOT_MAX_SCALE = 2;

/**
 * Scale multiplier for the second render after a failed first one, and for
 * the smaller copy of an image over the free byte budget.
 */
export const SCREENSHOT_RETRY_SCALE_FACTOR = 0.5;

/**
 * Time limit for one whole capture, counted from the call (ms): library load,
 * image wait, render and encode together (issue #7244, decision D-Q2). When it
 * passes the capture rejects and the caller shows its toast. The library has
 * no cancel, so the capture's hooks throw at the next cloned node or phase
 * boundary and an abandoned render stops there.
 */
export const SCREENSHOT_TOTAL_BUDGET_MS = 12_000;

/**
 * Longest stretch the clone runs before it gives the page back to the browser
 * (ms; issue #7244, decision D-D3). The library copies each node's styles one
 * node at a time, which on a long session view took 1 to 1.3 s as one task.
 */
export const SCREENSHOT_CLONE_SLICE_MS = 16;

/**
 * Longest wait for the sandbox frame's document to finish loading (ms). Past
 * it the frame is removed and the clone runs in one piece, without yielding.
 */
export const SCREENSHOT_SANDBOX_LOAD_MS = 2_000;

/** Pause between two checks of the sandbox frame while it loads (ms). */
const SANDBOX_POLL_MS = 10;

/**
 * The library's own sandbox document (`modern-screenshot` 4.6.7,
 * `dist/index.mjs:671`), copied so the default styles the clone compares
 * against, and therefore the picture, do not change.
 */
const SANDBOX_SRCDOC =
  '<!DOCTYPE html><meta charset="UTF-8"><title></title><body>';

/**
 * Media/fetch `timeout` handed to `modern-screenshot` (ms). It must stay well
 * under the total limit: before rendering, the capture waits up to this long
 * on each kept `<img>`, and an image that never loads ends the wait only at
 * the timeout. It also applies to the final draw, where it yields a blank
 * image; {@link isBlankRender} catches that case instead.
 */
export const SCREENSHOT_MEDIA_TIMEOUT_MS = 8_000;

/**
 * Most whole-picture redraws the WebKit and Firefox image-decode fix (the
 * library's `fixSvgXmlDecode`) may run in one capture. Each redraw waits 100 ms
 * or more, and the library counts one per image and per CSS image value,
 * gradients included (issue #7244, R7).
 */
export const SCREENSHOT_MAX_REDRAWS = 8;

/**
 * Margin around the captured node's rectangle, in CSS pixels, inside which a
 * block keeps its children. It covers shadows, transforms and entry animations
 * that paint outside an element's own box.
 */
export const SCREENSHOT_CUT_MARGIN_PX = 200;

/** Full-width rows read when checking a render for blankness. */
export const BLANK_CHECK_ROWS = 48;

export interface CaptureScreenshotOptions {
  /**
   * Bytes still free in the attachment budget. A capture larger than this is
   * scaled down from its own canvas once.
   */
  maxBytes?: number;
  /** Aborting it stops the capture at its next phase boundary (R6). */
  signal?: AbortSignal;
}

/**
 * The part of a capture that failed: library load (with its sandbox frame),
 * image wait, render or encode.
 */
export type CapturePhase = "load" | "image-wait" | "render" | "encode";

/**
 * A failed capture. The message names the phase, the attempt and the elapsed
 * time, so the error log tells a slow render from a missing library; `cause`
 * holds the earlier attempt's error, or the underlying one on a first attempt.
 */
export class CaptureError extends Error {
  readonly phase: CapturePhase;
  readonly attempt: number;
  readonly elapsedMs: number;

  constructor(
    phase: CapturePhase,
    attempt: number,
    elapsedMs: number,
    reason: string,
    cause?: unknown
  ) {
    super(
      `Screenshot ${phase} failed on attempt ${attempt} after ${Math.round(elapsedMs)} ms: ${reason}`,
      cause === undefined ? undefined : { cause }
    );
    this.name = "CaptureError";
    this.phase = phase;
    this.attempt = attempt;
    this.elapsedMs = elapsedMs;
  }
}

/**
 * PURE. The capture scale for a node of `width` x `height` CSS pixels: the
 * device pixel ratio, capped at {@link SCREENSHOT_MAX_SCALE} and reduced further
 * so the long edge stays within {@link SCREENSHOT_MAX_EDGE_PX}.
 */
export function computeCaptureScale(
  width: number,
  height: number,
  devicePixelRatio: number
): number {
  const dpr =
    Number.isFinite(devicePixelRatio) && devicePixelRatio > 0
      ? devicePixelRatio
      : 1;
  const longEdge = Math.max(width, height);
  const edgeCap =
    Number.isFinite(longEdge) && longEdge > 0
      ? SCREENSHOT_MAX_EDGE_PX / longEdge
      : SCREENSHOT_MAX_SCALE;
  return Math.min(dpr, SCREENSHOT_MAX_SCALE, edgeCap);
}

function isTransparent(color: string): boolean {
  const normalized = color.replace(/\s+/g, "").toLowerCase();
  return (
    normalized === "" ||
    normalized === "transparent" ||
    normalized.startsWith("rgba(0,0,0,0)")
  );
}

/**
 * The page background lives on `html`/`body` (`web/src/index.css`), not on the
 * captured node, so an uncaptured background would come out transparent. Read
 * the resolved color rather than a token name — a canvas `fillStyle` cannot
 * resolve `var(...)`.
 */
export function resolveCaptureBackground(doc: Document): string | undefined {
  const view = doc.defaultView;
  if (!view) return undefined;
  for (const el of [doc.body, doc.documentElement]) {
    if (!el) continue;
    const color = view.getComputedStyle(el).backgroundColor;
    if (color && !isTransparent(color)) return color;
  }
  return undefined;
}

/**
 * True when a rendered canvas holds no picture: it has no pixels, or every
 * pixel in {@link BLANK_CHECK_ROWS} evenly spaced full-width rows is the same
 * color. A render gives such a canvas instead of failing when its final draw
 * times out or decodes to nothing; any real view of the app has a header,
 * borders or text crossing some of those rows. Returns false when the canvas
 * cannot be read, which leaves the decision to the encoder.
 */
export function isBlankRender(canvas: HTMLCanvasElement): boolean {
  const { width, height } = canvas;
  if (width === 0 || height === 0) return true;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  const rows = Math.min(BLANK_CHECK_ROWS, height);
  let first: Uint8ClampedArray | null = null;
  for (let r = 0; r < rows; r++) {
    const y = Math.floor(((r + 0.5) * height) / rows);
    const { data } = ctx.getImageData(0, y, width, 1);
    first ??= data.slice(0, 4);
    for (let i = 0; i < data.length; i += 4) {
      if (
        data[i] !== first[0] ||
        data[i + 1] !== first[1] ||
        data[i + 2] !== first[2] ||
        data[i + 3] !== first[3]
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Encode a canvas as PNG. Rejects instead of resolving an empty Blob, because
 * the server refuses an empty attachment (the library's own encoder falls back
 * to `toDataURL()`, which yields a 0-byte Blob on a canvas without memory).
 */
function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob && blob.size > 0) resolve(blob);
      else reject(new Error("Screenshot could not be encoded"));
    }, "image/png");
  });
}

/** Characters XML does not allow; the library drops them from its SVG too. */
const XML_FORBIDDEN =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\v\f\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu;

/**
 * Renders the context's node on a canvas that the CPU draws (issue #7265).
 *
 * By default WebKit gives a page an accelerated canvas: a `drawImage` on it is
 * only recorded, and the first pixel read rasterizes the picture and starts the
 * GL pipeline, which held the page for seconds inside {@link isBlankRender}.
 * `willReadFrequently` is WebKit's own switch to a CPU canvas
 * (`CanvasBase::allocateImageBuffer`), which does the work in each draw; an
 * engine that does not know the option ignores it. The library asks for its
 * canvas without it and has no option for it, so its steps after the SVG are
 * repeated here, in the same order (`modern-screenshot` 4.6.7, `domToCanvas`
 * and `imageToCanvas`, `dist/index.mjs:481-546, 1533-1545`). Without the
 * attribute this draws the same bytes as the library. Because each draw is real
 * work here, a cancelled capture stops before the next one (`throwIfAborted`);
 * the library, whose draws cost nothing in WebKit, does not.
 */
async function renderOnCpuCanvas(
  lib: Pick<
    typeof import("modern-screenshot"),
    "domToForeignObjectSvg" | "loadMedia"
  >,
  context: Context<HTMLElement>,
  doc: Document,
  throwIfAborted: () => void
): Promise<HTMLCanvasElement> {
  // The render fills both elements; a second render needs them as they were.
  const style = context.svgStyleElement?.cloneNode(true);
  const defs = context.svgDefsElement?.cloneNode(true);
  const svg = await lib.domToForeignObjectSvg(context);
  context.svgStyleElement = style as HTMLStyleElement | undefined;
  context.svgDefsElement = defs as SVGDefsElement | undefined;
  context.svgStyles.clear();

  const xml = new XMLSerializer()
    .serializeToString(svg)
    .replace(XML_FORBIDDEN, "");
  const image = await lib.loadMedia(
    `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`,
    { timeout: SCREENSHOT_MEDIA_TIMEOUT_MS, ownerDocument: doc }
  );
  throwIfAborted();

  const canvas = doc.createElement("canvas");
  canvas.width = Math.floor(context.width * context.scale);
  canvas.height = Math.floor(context.height * context.scale);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx && context.backgroundColor) {
    ctx.fillStyle = context.backgroundColor;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  const draw = (): void => {
    try {
      ctx?.drawImage(image, 0, 0, canvas.width, canvas.height);
    } catch {
      // An image that did not decode: the canvas stays blank, and the blank
      // check decides, as with the library's own draw.
    }
  };
  draw();
  // The library's image-decode fix for WebKit and Firefox (`fixSvgXmlDecode`):
  // one more draw per counted image, capped in `onCreateForeignObjectSvg`.
  for (let i = 0; i < context.drawImageCount; i++) {
    await new Promise(resolve =>
      setTimeout(resolve, i + context.drawImageInterval)
    );
    throwIfAborted();
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    draw();
  }
  context.drawImageCount = 0;
  return canvas;
}

/** Displays whose box can be emptied without changing how it lays out. */
const CUTTABLE_DISPLAY = /^(block|flex|grid|list-item|table|flow-root)$/;

/** Displays that start a new formatting context: no child margin escapes. */
const CONTAINED_DISPLAY = /^(flex|grid|table|flow-root)$/;

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/** CSS properties whose `url(...)` values the library draws as raster images. */
const IMAGE_STYLE_PROPERTIES = [
  "background-image",
  "mask-image",
  "-webkit-mask-image",
  "border-image-source",
  "list-style-image",
];

function cssPixels(value: string): number {
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * True when a vertical margin on `el`'s first (or last) child chain could
 * collapse through `el`'s edge. A chain deeper than four levels counts as a
 * margin, so an unknown case keeps its children.
 */
function edgeChildHasMargin(
  view: Window,
  el: Element,
  edge: "first" | "last",
  depth: number
): boolean {
  const child = edge === "first" ? el.firstElementChild : el.lastElementChild;
  if (!child) return false;
  if (depth > 3) return true;
  const style = view.getComputedStyle(child);
  const margin = edge === "first" ? style.marginTop : style.marginBottom;
  if (cssPixels(margin) !== 0) return true;
  if (style.display === "block" || style.display === "list-item") {
    const padding =
      edge === "first"
        ? cssPixels(style.paddingTop) + cssPixels(style.borderTopWidth)
        : cssPixels(style.paddingBottom) + cssPixels(style.borderBottomWidth);
    const overflowY = style.getPropertyValue("overflow-y");
    if (padding === 0 && (overflowY === "" || overflowY === "visible")) {
      return edgeChildHasMargin(view, child, edge, depth + 1);
    }
  }
  return false;
}

/**
 * True when `el` is a flex item whose size follows its content (C2): an auto
 * main-axis minimum, and a basis other than `auto` or room to shrink in overflow.
 */
function flexSizedByContent(
  view: Window,
  el: Element,
  style: CSSStyleDeclaration
): boolean {
  const parent = el.parentElement;
  if (!parent) return false;
  const parentStyle = view.getComputedStyle(parent);
  if (!/flex$/.test(parentStyle.display)) return false;
  const column = parentStyle.flexDirection.startsWith("column");
  if (/(px|%)$/.test(column ? style.minHeight : style.minWidth)) return false;
  if ((style.flexBasis || "auto") !== "auto") return true;
  if (cssPixels(style.flexShrink || "1") === 0) return false;
  return column
    ? parent.scrollHeight > parent.clientHeight
    : parent.scrollWidth > parent.clientWidth;
}

/**
 * True when emptying `el` cannot move anything outside it: it starts a new
 * formatting context, or no child margin can collapse through its top or
 * bottom edge. An empty value (a property the engine did not resolve) counts
 * as the property's initial value. A flex item sized by its content is not.
 */
function marginSafe(
  view: Window,
  el: Element,
  style: CSSStyleDeclaration
): boolean {
  if (flexSizedByContent(view, el, style)) return false;
  if (CONTAINED_DISPLAY.test(style.display)) return true;
  const overflowY = style.getPropertyValue("overflow-y");
  const float = style.getPropertyValue("float");
  if (
    (overflowY !== "" && overflowY !== "visible" && overflowY !== "clip") ||
    style.position === "absolute" ||
    (float !== "" && float !== "none")
  ) {
    return true;
  }
  const top = cssPixels(style.paddingTop) + cssPixels(style.borderTopWidth);
  const bottom =
    cssPixels(style.paddingBottom) + cssPixels(style.borderBottomWidth);
  return (
    (top > 0 || !edgeChildHasMargin(view, el, "first", 0)) &&
    (bottom > 0 || !edgeChildHasMargin(view, el, "last", 0))
  );
}

/**
 * The style properties the library copies onto each cloned node: every
 * property the document's root element reports, minus the CSS custom
 * properties (`--*`). A node's real properties already hold the resolved value
 * of every `var(...)` they use, so the copies of the 300-odd inherited custom
 * properties changed nothing in the picture and made the clone about 15 KB of
 * style text per node (issue #7244). Empty when the document has no window;
 * the caller then passes no list, because the library reads an empty list as
 * "copy nothing".
 */
export function captureStyleProperties(doc: Document): string[] {
  const view = doc.defaultView;
  if (!view) return [];
  const style = view.getComputedStyle(doc.documentElement);
  const names: string[] = [];
  for (let i = 0; i < style.length; i++) {
    const name = style.item(i);
    if (name && !name.startsWith("--")) names.push(name);
  }
  return names;
}

/** What one capture leaves out: the elements cloned as an empty box. */
export interface CaptureCutPlan {
  readonly emptied: WeakSet<Element>;
}

/**
 * One synchronous pass, top down from `root`, that marks the elements whose
 * children cannot appear in the picture. An element is emptied when its
 * display is `none`, or when all of these hold: its display is block-level,
 * its box lies wholly outside `root`'s rectangle widened by `marginPx` on each
 * side, no child margin can collapse through its edges, and it is neither a
 * fixed or sticky element nor an ancestor of one. The pass never descends into
 * an emptied element, and never into an `svg` (gradients and `defs` have no
 * box). It measures against `root`'s rectangle rather than the window size,
 * because a zoomed iPhone reports the visual viewport there.
 */
export function planCaptureCut(
  root: HTMLElement,
  marginPx: number = SCREENSHOT_CUT_MARGIN_PX
): CaptureCutPlan {
  const emptied = new WeakSet<Element>();
  const view = root.ownerDocument.defaultView;
  if (!view) return { emptied };

  // A fixed or sticky element is drawn where its own position says, which can
  // be far from its parent's box, so it and its ancestors keep their children.
  const keep = new WeakSet<Element>();
  for (const el of Array.from(root.querySelectorAll("*"))) {
    const position = view.getComputedStyle(el).position;
    if (position !== "fixed" && position !== "sticky") continue;
    for (
      let node: Element | null = el;
      node && node !== root && !keep.has(node);
      node = node.parentElement
    ) {
      keep.add(node);
    }
  }

  const bounds = root.getBoundingClientRect();
  const top = bounds.top - marginPx;
  const bottom = bounds.bottom + marginPx;
  const left = bounds.left - marginPx;
  const right = bounds.right + marginPx;
  const stack: Element[] = [root];
  for (let parent = stack.pop(); parent; parent = stack.pop()) {
    for (
      let child = parent.firstElementChild;
      child;
      child = child.nextElementSibling
    ) {
      if (child.namespaceURI === SVG_NAMESPACE) continue;
      if (keep.has(child)) {
        stack.push(child);
        continue;
      }
      const style = view.getComputedStyle(child);
      if (style.display === "none") {
        emptied.add(child);
        continue;
      }
      if (CUTTABLE_DISPLAY.test(style.display)) {
        const box = child.getBoundingClientRect();
        const outside =
          box.bottom <= top ||
          box.top >= bottom ||
          box.right <= left ||
          box.left >= right;
        if (outside && marginSafe(view, child, style)) {
          emptied.add(child);
          continue;
        }
      }
      stack.push(child);
    }
  }
  return { emptied };
}

/**
 * The library's `filter`: drops every child of an emptied element. The
 * library calls it for text nodes too, so it reads only `parentElement`.
 */
export function makeCaptureFilter(
  plan: CaptureCutPlan
): (node: Node) => boolean {
  return node => {
    const parent = node.parentElement;
    return !(parent && plan.emptied.has(parent));
  };
}

/** True when `el` is cloned with its contents: neither it nor an ancestor below `root` is emptied. */
function isCloned(el: Element, root: Element, plan: CaptureCutPlan): boolean {
  for (let node: Element | null = el; node && node !== root; ) {
    if (plan.emptied.has(node)) return false;
    node = node.parentElement;
  }
  return true;
}

/** The `img` and `video` elements the capture keeps, the only ones it waits for (R3). */
function keptMedia(
  root: HTMLElement,
  plan: CaptureCutPlan
): Array<HTMLImageElement | HTMLVideoElement> {
  return Array.from(
    root.querySelectorAll<HTMLImageElement | HTMLVideoElement>("img, video")
  ).filter(el => isCloned(el, root, plan));
}

/**
 * How many raster sources the kept part of `root` holds: `img` and `canvas`
 * elements (the library clones a canvas to a data-URL img and counts it,
 * modern-screenshot 4.6.7 `index.mjs:548-555, 1244-1246`) and `url(...)`
 * values in image properties. Gradients are not counted, because the
 * image-decode fix only matters for decoded images (R7).
 */
export function countRasterSources(
  root: HTMLElement,
  plan: CaptureCutPlan
): number {
  const view = root.ownerDocument.defaultView;
  let count = 0;
  for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
    if (!isCloned(el, root, plan)) continue;
    if (el.localName === "img" || el.localName === "canvas") count += 1;
    if (!view) continue;
    const style = view.getComputedStyle(el);
    for (const property of IMAGE_STYLE_PROPERTIES) {
      count += style.getPropertyValue(property).split("url(").length - 1;
    }
  }
  return count;
}

/** A copy of `source` scaled by `factor`, drawn from its pixels, not re-rendered. */
function downscaleCanvas(
  doc: Document,
  source: HTMLCanvasElement,
  factor: number
): HTMLCanvasElement {
  const canvas = doc.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(source.width * factor));
  canvas.height = Math.max(1, Math.floor(source.height * factor));
  // A CPU canvas too, so that encoding it does not start the GL pipeline.
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("No canvas to scale the screenshot down");
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * Resolves in a new task, so the browser can paint and run input handlers in
 * between. A message channel is used rather than `setTimeout(0)`, which
 * browsers clamp to 4 ms once nested and slow down in a background tab.
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => {
    if (typeof MessageChannel !== "function") {
      setTimeout(resolve, 0);
      return;
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/**
 * PURE (given its clock). Returns a function to call once per cloned node: it
 * returns nothing while less than `sliceMs` has passed since the slice began,
 * and once more has passed, a promise that resolves after `yieldToLoop` and
 * starts the next slice.
 */
export function makeCloneYield(
  now: () => number,
  yieldToLoop: () => Promise<void> = yieldToEventLoop,
  sliceMs: number = SCREENSHOT_CLONE_SLICE_MS
): () => Promise<void> | undefined {
  let sliceStart = now();
  return () => {
    if (now() - sliceStart <= sliceMs) return undefined;
    return yieldToLoop().then(() => {
      sliceStart = now();
    });
  };
}

/**
 * True when `frame` holds the sandbox document and that document has finished
 * loading. The library creates its sandbox frame when the clone first needs a
 * default style and then sets its `srcdoc`, which swaps the frame's document
 * a little later. A clone that runs in one task never sees the swap; a clone
 * that yields does, and the library's `getDefaultStyle` then fails on a
 * document with no body yet (`dist/index.mjs:721`). The first load event is
 * the initial `about:blank`, so the location is checked as well.
 */
export function isSandboxLoaded(frame: HTMLIFrameElement): boolean {
  const win = frame.contentWindow;
  if (!win) return false;
  try {
    return (
      win.location.href === "about:srcdoc" &&
      win.document.readyState === "complete" &&
      win.document.body !== null
    );
  } catch {
    return false;
  }
}

/**
 * A hidden sandbox frame like the library's own, appended to `doc.body`, its
 * document still loading. Undefined when the document has no body or the frame
 * cannot be made.
 */
function createSandbox(doc: Document): HTMLIFrameElement | undefined {
  const body = doc.body;
  if (!body) return undefined;
  try {
    const frame = doc.createElement("iframe");
    frame.id = `__SANDBOX__feedback-${Date.now()}`;
    frame.width = "0";
    frame.height = "0";
    frame.style.visibility = "hidden";
    frame.style.position = "fixed";
    body.appendChild(frame);
    frame.srcdoc = SANDBOX_SRCDOC;
    return frame;
  } catch {
    return undefined;
  }
}

/**
 * Waits until {@link isSandboxLoaded} holds for `frame`. False when the frame
 * is removed, the capture is aborted, or {@link SCREENSHOT_SANDBOX_LOAD_MS}
 * passes first.
 */
async function waitForSandbox(
  frame: HTMLIFrameElement,
  signal: AbortSignal
): Promise<boolean> {
  const deadline = Date.now() + SCREENSHOT_SANDBOX_LOAD_MS;
  while (!isSandboxLoaded(frame)) {
    if (signal.aborted || !frame.isConnected || Date.now() >= deadline) {
      return false;
    }
    await new Promise(resolve => setTimeout(resolve, SANDBOX_POLL_MS));
  }
  return true;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Capture `target` as a PNG `File` named `feedback-screenshot-<ms>.png`.
 * Rejects with a {@link CaptureError} when the library fails to load, when the
 * second render also fails, when {@link SCREENSHOT_TOTAL_BUDGET_MS} passes, or
 * when `opts.signal` is aborted.
 */
export async function captureViewportPng(
  target: HTMLElement,
  opts: CaptureScreenshotOptions = {}
): Promise<File> {
  const started = Date.now();
  const controller = new AbortController();
  const signal = controller.signal;
  const budgetTimer = setTimeout(
    () => controller.abort(),
    SCREENSHOT_TOTAL_BUDGET_MS
  );
  const cancel = (): void => controller.abort();
  if (opts.signal?.aborted) controller.abort();
  else opts.signal?.addEventListener("abort", cancel, { once: true });

  let phase: CapturePhase = "load";
  let attempt = 1;
  let earlier: CaptureError | undefined;
  const failure = (reason: string, cause?: unknown): CaptureError =>
    new CaptureError(
      phase,
      attempt,
      Date.now() - started,
      reason,
      earlier ?? cause
    );
  const abortFailure = (): CaptureError =>
    failure(
      opts.signal?.aborted
        ? "cancelled"
        : `over the ${SCREENSHOT_TOTAL_BUDGET_MS} ms limit`
    );
  // Handed to the library as its phase hooks: nothing between them and the
  // render's promise catches, so a throw here ends an abandoned render.
  const throwIfAborted = (): void => {
    if (signal.aborted) throw abortFailure();
  };
  // Rejects as soon as the capture is aborted; the work itself runs on until
  // its next phase hook.
  const inPhase = <T>(next: CapturePhase, work: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      phase = next;
      if (signal.aborted) {
        reject(abortFailure());
        return;
      }
      const onAbort = (): void => reject(abortFailure());
      signal.addEventListener("abort", onAbort, { once: true });
      work().then(
        value => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(
            error instanceof CaptureError
              ? error
              : failure(describeError(error), error)
          );
        }
      );
    });

  let context: Context<HTMLElement> | undefined;
  let destroyContext: ((context: Context) => void) | undefined;
  let pendingRender: Promise<unknown> | undefined;
  // The library's sandbox frame, made and loaded before the clone so the
  // clone may yield (see isSandboxLoaded). Removed on every path.
  let sandbox: HTMLIFrameElement | undefined;
  try {
    // The library stays out of the main chunk (see the file comment).
    const lib = await inPhase("load", () => import("modern-screenshot"));
    destroyContext = lib.destroyContext;
    const doc = target.ownerDocument;
    // Made first, so its document loads while the cut plan below is worked out.
    sandbox = createSandbox(doc);
    const rect = target.getBoundingClientRect();
    const width = rect.width || target.clientWidth;
    const height = rect.height || target.clientHeight;
    const dpr = doc.defaultView?.devicePixelRatio ?? 1;
    const firstScale = computeCaptureScale(width, height, dpr);
    const plan = planCaptureCut(target);
    const styleProperties = captureStyleProperties(doc);
    const rasterSources = countRasterSources(target, plan);
    if (sandbox) {
      const frame = sandbox;
      const loaded = await inPhase("load", () => waitForSandbox(frame, signal));
      if (!loaded) {
        // The clone cannot yield safely: it runs in one piece, as before
        // issue #7244's yield, with a sandbox the library makes itself.
        frame.remove();
        sandbox = undefined;
      }
    }
    const cloneYield = sandbox
      ? makeCloneYield(() => performance.now())
      : undefined;
    const options: Options = {
      width,
      height,
      scale: firstScale,
      maximumCanvasSize: SCREENSHOT_MAX_EDGE_PX,
      timeout: SCREENSHOT_MEDIA_TIMEOUT_MS,
      backgroundColor: resolveCaptureBackground(doc),
      // Off by default in the library: without it a scrolled chat renders from
      // its top, not the part the user is looking at. The other features
      // (including Safari's image-decode fix) stay at their default.
      features: { restoreScrollPosition: true },
      filter: makeCaptureFilter(plan),
      ...(styleProperties.length > 0
        ? { includeStyleProperties: styleProperties }
        : {}),
      // Called after each cloned element. It stops a cancelled or timed-out
      // clone at the next node, and gives the page back to the browser once a
      // slice has run, but only while the render uses the loaded sandbox: with
      // a sandbox the library makes on demand, a yield lets that frame's
      // document change under the clone (see isSandboxLoaded).
      // LIMIT (issue #7244, D-D3): while the clone yields, the page keeps
      // running. A message that streams in, the thread's follow-mode scroll
      // (HappyThread.tsx) or a scroll by the user can change the DOM or a
      // scroll offset mid-clone, so the picture of a view that is changing
      // can mix two states, and a block the cut emptied can show empty if it
      // scrolls into view. A still view is unaffected.
      onCloneEachNode: () => {
        throwIfAborted();
        if (!cloneYield || !sandbox?.isConnected) return undefined;
        return cloneYield()?.then(throwIfAborted);
      },
      onCloneNode: throwIfAborted,
      onEmbedNode: throwIfAborted,
      onCreateForeignObjectSvg: () => {
        throwIfAborted();
        // The count is read after this hook, when the picture is redrawn to
        // let WebKit and Firefox decode its images (renderOnCpuCanvas).
        if (context) {
          context.drawImageCount = Math.min(
            context.drawImageCount,
            SCREENSHOT_MAX_REDRAWS,
            rasterSources
          );
        }
      },
    };

    // A context built on a detached placeholder skips the library's wait on
    // every image under the node (a lazy image out of view costs its whole
    // timeout); the capture then waits only for the images it keeps.
    context = await inPhase("image-wait", async () => {
      try {
        const placeholder = doc.createElement("div");
        const created = await lib.createContext<HTMLElement>(
          placeholder,
          options
        );
        created.node = target;
        // The library uses a context's sandbox when one is set
        // (`getSandBox`) and removes it in `destroyContext`.
        if (sandbox) created.sandbox = sandbox;
        return created;
      } catch {
        // Fallback: the render below lets the library build its own context,
        // as before issue #7244.
        return undefined;
      }
    });
    if (context) {
      const media = keptMedia(target, plan);
      await inPhase("image-wait", () =>
        Promise.all(
          media.map(el =>
            lib.loadMedia(el, {
              timeout: SCREENSHOT_MEDIA_TIMEOUT_MS,
              ownerDocument: doc,
            })
          )
        )
      );
    }

    let lastRenderBlank = false;
    const renderAndEncode = async (
      scale: number
    ): Promise<{ canvas: HTMLCanvasElement; blob: Blob }> => {
      lastRenderBlank = false;
      const canvas = await inPhase("render", () => {
        let render: Promise<HTMLCanvasElement>;
        if (context) {
          context.scale = scale;
          render = renderOnCpuCanvas(lib, context, doc, throwIfAborted);
        } else {
          // The library copies a `sandbox` option onto the context it makes
          // (`createContext` spreads its options), so the fallback render
          // uses the loaded frame too. Its own clean-up after a render that
          // succeeds removes the frame; a later render then goes without it.
          const fallbackOptions: Options & { sandbox?: HTMLIFrameElement } = {
            ...options,
            scale,
            ...(sandbox?.isConnected ? { sandbox } : {}),
          };
          render = lib.domToCanvas(target, fallbackOptions);
        }
        pendingRender = render;
        return render;
      });
      if (isBlankRender(canvas)) {
        lastRenderBlank = true;
        throw failure("rendered a blank image");
      }
      const blob = await inPhase("encode", () => canvasToPng(canvas));
      return { canvas, blob };
    };

    let result: { canvas: HTMLCanvasElement; blob: Blob };
    try {
      result = await renderAndEncode(firstScale);
    } catch (error) {
      // Never a second render after a timeout or a cancel: the first one may
      // still be running, and its clone cost does not shrink with the scale.
      if (signal.aborted) throw error;
      earlier =
        error instanceof CaptureError
          ? error
          : failure(describeError(error), error);
      attempt = 2;
      // A blank render is the final draw timing out, which a smaller canvas
      // would not fix. A failed render or an empty encoding often comes from
      // a canvas too large for the device's memory.
      result = await renderAndEncode(
        lastRenderBlank
          ? firstScale
          : firstScale * SCREENSHOT_RETRY_SCALE_FACTOR
      );
    }

    let blob = result.blob;
    if (opts.maxBytes !== undefined && blob.size > opts.maxBytes) {
      try {
        const smaller = await inPhase("encode", () =>
          canvasToPng(
            downscaleCanvas(doc, result.canvas, SCREENSHOT_RETRY_SCALE_FACTOR)
          )
        );
        if (smaller.size < blob.size) blob = smaller;
      } catch (error) {
        if (signal.aborted) throw error;
        // Keep the larger image: the planner rejects it with its size message.
      }
    }
    return new File([blob], `feedback-screenshot-${Date.now()}.png`, {
      type: "image/png",
    });
  } finally {
    clearTimeout(budgetTimer);
    opts.signal?.removeEventListener("abort", cancel);
    // `destroyContext` removes it too, but not on the fallback path after a
    // failed render, nor when the capture stops before a context exists.
    sandbox?.remove();
    if (context && destroyContext) {
      const ctx = context;
      const destroy = destroyContext;
      // The library skips its own cleanup when a render throws, which would
      // leave its sandbox iframe in the page.
      destroy(ctx);
      if (signal.aborted && pendingRender) {
        // An abandoned render may still be running: clean up again when it
        // stops at its next phase hook.
        void pendingRender.then(
          () => destroy(ctx),
          () => destroy(ctx)
        );
      }
    }
  }
}
