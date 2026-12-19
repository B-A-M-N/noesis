/**
 * Shared web-only data types that genuinely cross feature boundaries.
 *
 * Owns the `PendingSelectionItem` contract produced by the image workspace
 * and consumed by conversation turn submission. Features import the type from
 * here instead of reaching into a sibling feature's internals (§4 boundary
 * rule): internal hooks stay private, only data types are shared.
 */

export interface PendingSelectionItem {
  selectionId: string;
  revisionId: string;
  parentAttachmentId: string | null;
  label: string;
  delivery: "crop" | "crop_and_overview" | "full";
}
