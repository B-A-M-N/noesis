/**
 * ONE shared upload ceiling. The multipart plugin (main.ts), the source
 * route and the PDF extractor must agree — a larger extractor limit behind
 * a smaller multipart cap is dead honesty: files between the two caps can
 * never arrive. 25 MiB is the effective limit; make it the declared one.
 */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
