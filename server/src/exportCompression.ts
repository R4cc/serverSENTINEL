import type { FileArchiveEntry } from "./downloadArchive.js";

const fastCompressionThresholdBytes = 256 * 1024;
const precompressedExportSuffix = /\.(?:7z|aac|avif|br|bz2|flac|gif|gz|heic|heif|jar|jpe?g|lz4|lzma|m4a|m4v|mkv|mp3|mp4|ogg|opus|png|rar|tbz2|tgz|txz|webm|webp|woff2|xz|zip|zst)(?:\.disabled)?$/i;
const regionFileSuffix = /\.(?:mca|mcr)$/i;

/** Shared by panel-side exports and the remote-node export fast path. */
export function exportArchiveCompressionLevel(entry: FileArchiveEntry) {
  if (precompressedExportSuffix.test(entry.archivePath)) return 0;
  if (regionFileSuffix.test(entry.archivePath) || entry.size >= fastCompressionThresholdBytes) return 1;
  return 6;
}
