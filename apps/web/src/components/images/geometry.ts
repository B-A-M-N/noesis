export interface ViewTransform {
  /** Scale from upright source pixels to CSS stage pixels. */
  scale: number;
  /** Offset in CSS stage pixels. */
  offsetX: number;
  offsetY: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface SourceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function fitTransform(stageWidth: number, stageHeight: number, imgWidth: number, imgHeight: number, padding = 16): ViewTransform {
  if (stageWidth <= 0 || stageHeight <= 0 || imgWidth <= 0 || imgHeight <= 0) {
    return { scale: 1, offsetX: 0, offsetY: 0 };
  }
  const availW = Math.max(1, stageWidth - padding * 2);
  const availH = Math.max(1, stageHeight - padding * 2);
  const scale = Math.min(availW / imgWidth, availH / imgHeight, 1);
  const offsetX = (stageWidth - imgWidth * scale) / 2;
  const offsetY = (stageHeight - imgHeight * scale) / 2;
  return { scale, offsetX, offsetY };
}

/**
 * Convert pointer viewport coordinates to upright source pixel coordinates
 * through the exact inverse view transform. Accounts for stage bounds and
 * CSS scale once (DPR only affects canvas backing store, never logical coords).
 */
export function viewportToSource(
  clientX: number,
  clientY: number,
  stageRect: { left: number; top: number },
  transform: ViewTransform,
): Point2D {
  const stageX = clientX - stageRect.left;
  const stageY = clientY - stageRect.top;
  return {
    x: (stageX - transform.offsetX) / transform.scale,
    y: (stageY - transform.offsetY) / transform.scale,
  };
}

/** Zoom around a CSS pivot point inside the stage so the pixel under the pointer stays stationary. */
export function zoomAtPoint(
  transform: ViewTransform,
  factor: number,
  pivotStageX: number,
  pivotStageY: number,
  minScale = 0.1,
  maxScale = 16,
): ViewTransform {
  const nextScale = Math.max(minScale, Math.min(maxScale, transform.scale * factor));
  const ratio = nextScale / transform.scale;
  return {
    scale: nextScale,
    offsetX: pivotStageX - (pivotStageX - transform.offsetX) * ratio,
    offsetY: pivotStageY - (pivotStageY - transform.offsetY) * ratio,
  };
}

export function clampSourceBox(box: SourceBox, imgWidth: number, imgHeight: number): SourceBox {
  const x = Math.max(0, Math.min(Math.floor(box.x), Math.max(0, imgWidth - 1)));
  const y = Math.max(0, Math.min(Math.floor(box.y), Math.max(0, imgHeight - 1)));
  const width = Math.max(1, Math.min(Math.ceil(box.width), imgWidth - x));
  const height = Math.max(1, Math.min(Math.ceil(box.height), imgHeight - y));
  return { x, y, width, height };
}

export function boxFromPoints(a: Point2D, b: Point2D, imgWidth: number, imgHeight: number): SourceBox {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const width = Math.max(1, Math.abs(b.x - a.x));
  const height = Math.max(1, Math.abs(b.y - a.y));
  return clampSourceBox({ x, y, width, height }, imgWidth, imgHeight);
}
