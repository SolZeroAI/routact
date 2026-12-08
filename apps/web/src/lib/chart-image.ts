import { domToCanvas } from "modern-screenshot";
import { SHARE_HIDDEN } from "@/lib/chart-share";

const SCALE = 2;
const MARGIN = 20;
const FOOTER = 36;
const LOGO = 16;
const WATERMARK = "relay.kinhin.dev";

// The styles the image needs. Copying every computed style of every node takes seconds on a chart
// with hundreds of runs (thousands of SVG nodes); this list keeps it well under one.
const STYLES = [
  "display",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "z-index",
  "box-sizing",
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "flex-direction",
  "flex-wrap",
  "flex-grow",
  "flex-shrink",
  "flex-basis",
  "align-items",
  "align-self",
  "align-content",
  "justify-content",
  "justify-items",
  "justify-self",
  "gap",
  "row-gap",
  "column-gap",
  "grid-template-columns",
  "grid-template-rows",
  "grid-column-start",
  "grid-column-end",
  "grid-row-start",
  "grid-row-end",
  "grid-auto-flow",
  "order",
  "overflow-x",
  "overflow-y",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-top-style",
  "border-right-style",
  "border-bottom-style",
  "border-left-style",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-left-radius",
  "border-bottom-right-radius",
  "background-color",
  "background-image",
  "box-shadow",
  "opacity",
  "visibility",
  "transform",
  "translate",
  "scale",
  "rotate",
  "transform-origin",
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant-numeric",
  "font-feature-settings",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-decoration-line",
  "text-transform",
  "text-overflow",
  "white-space",
  "vertical-align",
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "stroke-linecap",
  "stroke-linejoin",
  "text-anchor",
  "dominant-baseline",
  "shape-rendering",
  "mix-blend-mode",
  "clip-path",
  "mask-image",
];

// The capture leaves out styles that match the browser's defaults. Firefox reads those defaults
// with no heading or paragraph margins, so the image got them back and text slid down. The app
// resets these margins anyway.
const RESET = "h1,h2,h3,h4,h5,h6,p{margin:0}";

function addReset(clone: Node) {
  const style = document.createElement("style");
  style.textContent = RESET;
  (clone as Element).prepend(style);
}

let logo: Promise<HTMLImageElement> | undefined;

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = src;
  });
}

/** Cuts `text` with an ellipsis until it fits `width`. */
function fit(ctx: CanvasRenderingContext2D, text: string, width: number) {
  if (ctx.measureText(text).width <= width) return text;
  let end = text.length;

  while (end > 0 && ctx.measureText(`${text.slice(0, end)}…`).width > width) end--;

  return end ? `${text.slice(0, end)}…` : "";
}

const toPng = (canvas: HTMLCanvasElement) =>
  new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("No image"))), "image/png"),
  );

/**
 * Draws a share card (components/share-card.tsx) as a PNG at twice its size. The card is shown
 * scaled down in its preview, so the capture undoes that.
 */
export async function cardImage(card: HTMLElement, size: { width: number; height: number }) {
  const canvas = await domToCanvas(card, {
    ...size,
    scale: SCALE,
    includeStyleProperties: STYLES,
    style: { transform: "none" },
    onCloneNode: addReset,
  });

  return toPng(canvas);
}

/**
 * Draws a chart card as a PNG: the card as it shows, less its controls, on the page background.
 * Under it, `scope` (the workspace, and the repo when the chart covers one) sits on the left and
 * a small relay.kinhin.dev mark on the right. Follows the dashboard's light or dark theme.
 */
export async function chartImage(card: HTMLElement, scope: string): Promise<Blob> {
  const page = getComputedStyle(document.body);

  const [shot, mark] = await Promise.all([
    domToCanvas(card, {
      scale: SCALE,
      includeStyleProperties: STYLES,
      filter: (node) => !(node instanceof Element && node.matches(SHARE_HIDDEN)),
      onCloneNode: addReset,
    }),
    (logo ??= loadImage("/runner-head.svg")),
  ]);

  const canvas = document.createElement("canvas");
  canvas.width = shot.width + MARGIN * 2 * SCALE;
  canvas.height = shot.height + (MARGIN + FOOTER) * SCALE;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = page.backgroundColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(shot, MARGIN * SCALE, MARGIN * SCALE);

  // The strip under the card: scope on the left, the mark on the right.
  ctx.scale(SCALE, SCALE);
  const width = canvas.width / SCALE;
  const middle = canvas.height / SCALE - FOOTER / 2;
  ctx.font = `500 12px ${page.fontFamily}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  const muted = getComputedStyle(card).getPropertyValue("--muted-foreground") || page.color;
  ctx.fillStyle = muted;
  const right = width - MARGIN;
  ctx.fillText(WATERMARK, right, middle);
  const markLeft = right - ctx.measureText(WATERMARK).width - 6 - LOGO;
  ctx.drawImage(mark, markLeft, middle - LOGO / 2, LOGO, LOGO);

  ctx.textAlign = "left";
  ctx.fillStyle = page.color;
  ctx.fillText(fit(ctx, scope, markLeft - MARGIN * 2), MARGIN, middle);

  return toPng(canvas);
}
