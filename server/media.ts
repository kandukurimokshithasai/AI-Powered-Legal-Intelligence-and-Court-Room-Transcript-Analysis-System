import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ALL_SUPPORTED_EXTENSIONS,
  sanitizeErrorMessage,
} from './config.ts';

const execFileAsync = promisify(execFile);

export class MediaValidationError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'MediaValidationError';
    this.statusCode = statusCode;
  }
}

export interface ProbedMediaInfo {
  mediaType: 'audio' | 'video';
  detectedFormat: string;
  canonicalExt: string;
  canonicalMimeType: string;
  ffprobeFormatName: string;
  magicContainer: string | null;
  durationSeconds: number;
  hasAudioTrack: boolean;
  hasVideoTrack: boolean;
  audioCodec: string | null;
  videoCodec: string | null;
  sampleRate: number | null;
  channels: number | null;
  claimedExtension: string | null;
  claimedMimeType: string | null;
  extensionMismatch: boolean;
  mimeMismatch: boolean;
  doubleExtensionDetected: boolean;
  formatNotice: string | null;
}

export interface ExtractedWavInfo {
  durationSeconds: number;
  fileSize: number;
  sampleRate: number;
  channels: number;
}

interface FfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  sample_rate?: string;
  channels?: number;
  duration?: string;
  duration_ts?: number;
  disposition?: {
    attached_pic?: number;
  };
}

interface FfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
    size?: string;
    tags?: Record<string, string>;
  };
  streams?: FfprobeStream[];
}

interface MagicDetection {
  container: string | null;
  brand?: string | null;
  rejectionReason?: string | null;
}

function isLikelyPlainText(buf: Buffer): boolean {
  if (buf.length < 16) return false;
  let printable = 0;
  let nullBytes = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0) {
      nullBytes++;
    } else if (b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126)) {
      printable++;
    }
  }
  return nullBytes === 0 && printable / buf.length > 0.96;
}

function detectContainerByMagicBytes(header: Buffer): MagicDetection {
  if (header.length < 4) {
    return { container: null, rejectionReason: 'File is empty or truncated.' };
  }

  // Strip optional UTF-8 BOM for text checks
  const textSample =
    header[0] === 0xef && header[1] === 0xbb && header[2] === 0xbf
      ? header.subarray(3, 96)
      : header.subarray(0, 96);
  const asciiPrefix = textSample.toString('utf8').trimStart().toLowerCase();

  if (
    asciiPrefix.startsWith('<!doctype') ||
    asciiPrefix.startsWith('<html') ||
    asciiPrefix.startsWith('<script') ||
    asciiPrefix.startsWith('<svg') ||
    asciiPrefix.startsWith('<?xml') ||
    asciiPrefix.startsWith('{\\rtf') ||
    asciiPrefix.startsWith('{') ||
    asciiPrefix.startsWith('[')
  ) {
    return {
      container: null,
      rejectionReason: 'File content appears to be text, HTML, SVG, XML, or JSON rather than a valid media recording.',
    };
  }

  // Reject executable, document, image, and archive signatures
  if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) {
    return { container: null, rejectionReason: 'Executable binary files are not permitted.' };
  }
  if (header[0] === 0x4d && header[1] === 0x5a) {
    return { container: null, rejectionReason: 'Executable binary files are not permitted.' };
  }
  if (header.subarray(0, 4).toString('ascii') === '%PDF') {
    return { container: null, rejectionReason: 'PDF documents are not audio or video recordings.' };
  }
  if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) {
    return { container: null, rejectionReason: 'PNG image files are not audio or video recordings.' };
  }
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return { container: null, rejectionReason: 'JPEG image files are not audio or video recordings.' };
  }
  const gifSig = header.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return { container: null, rejectionReason: 'GIF image files are not audio or video recordings.' };
  }
  if (header[0] === 0x42 && header[1] === 0x4d) {
    return { container: null, rejectionReason: 'BMP image files are not audio or video recordings.' };
  }
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString('ascii') === 'RIFF' &&
    header.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { container: null, rejectionReason: 'WebP image files are not audio or video recordings.' };
  }
  if (header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04) {
    return { container: null, rejectionReason: 'Archive or Office document files (ZIP/DOCX) are not permitted.' };
  }
  if (header.subarray(0, 4).toString('ascii') === 'Rar!') {
    return { container: null, rejectionReason: 'RAR archive files are not permitted.' };
  }
  if (
    header.length >= 6 &&
    header[0] === 0x37 &&
    header[1] === 0x7a &&
    header[2] === 0xbc &&
    header[3] === 0xaf &&
    header[4] === 0x27 &&
    header[5] === 0x1c
  ) {
    return { container: null, rejectionReason: '7z archive files are not permitted.' };
  }

  // Known media magic bytes
  if (header.length >= 12 && header.subarray(0, 4).toString('ascii') === 'RIFF') {
    const formType = header.subarray(8, 12).toString('ascii');
    if (formType === 'WAVE') return { container: 'WAV' };
    if (formType === 'AVI ') return { container: 'AVI' };
  }
  if (header.length >= 12 && header.subarray(0, 4).toString('ascii') === 'RF64') {
    if (header.subarray(8, 12).toString('ascii') === 'WAVE') return { container: 'WAV' };
  }
  if (header.length >= 12 && header.subarray(0, 4).toString('ascii') === 'FORM') {
    const aiffType = header.subarray(8, 12).toString('ascii');
    if (aiffType === 'AIFF' || aiffType === 'AIFC') return { container: 'AIFF' };
  }
  if (header.length >= 12 && header.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = header.subarray(8, 12).toString('ascii');
    return { container: 'MP4_ISOBMFF', brand };
  }
  if (header.subarray(0, 3).toString('ascii') === 'ID3') {
    return { container: 'MP3' };
  }
  if (header[0] === 0xff && (header[1] & 0xe0) === 0xe0) {
    // ADTS AAC or MPEG Layer I/II/III frame sync
    const layer = (header[1] >> 1) & 0x03;
    if (layer === 0) return { container: 'AAC' };
    return { container: 'MP3' };
  }
  if (header.subarray(0, 4).toString('ascii') === 'OggS') {
    return { container: 'OGG' };
  }
  if (header.subarray(0, 4).toString('ascii') === 'fLaC') {
    return { container: 'FLAC' };
  }
  if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
    return { container: 'MKV_WEBM' };
  }
  if (header.length >= 5 && header.subarray(0, 5).toString('ascii') === '#!AMR') {
    return { container: 'AMR' };
  }
  if (header.subarray(0, 3).toString('ascii') === 'FLV') {
    return { container: 'FLV' };
  }
  if (
    header.length >= 8 &&
    header[0] === 0x30 &&
    header[1] === 0x26 &&
    header[2] === 0xb2 &&
    header[3] === 0x75 &&
    header[4] === 0x8e &&
    header[5] === 0x66 &&
    header[6] === 0xcf &&
    header[7] === 0x11
  ) {
    return { container: 'ASF' };
  }

  // Catch plain text files disguised with .wav/.mp3/.mp4 extensions
  if (isLikelyPlainText(header.subarray(0, Math.min(header.length, 256)))) {
    return {
      container: null,
      rejectionReason: 'File content is plain text rather than a valid audio or video recording.',
    };
  }

  return { container: null };
}

interface FormatMappingRule {
  probes: string[];
  compatibleExts: string[];
  compatibleMimes: string[];
  resolveFormat: (ctx: {
    ext: string;
    hasVideo: boolean;
    audioCodec: string | null;
    majorBrand: string | null;
  }) => {
    mediaType: 'audio' | 'video';
    formatLabel: string;
    canonicalExt: string;
    canonicalMimeType: string;
  };
}

const FORMAT_RULES: FormatMappingRule[] = [
  {
    probes: ['wav'],
    compatibleExts: ['wav'],
    compatibleMimes: ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'],
    resolveFormat: () => ({
      mediaType: 'audio',
      formatLabel: 'WAV',
      canonicalExt: 'wav',
      canonicalMimeType: 'audio/wav',
    }),
  },
  {
    probes: ['mp3', 'mp2'],
    compatibleExts: ['mp3'],
    compatibleMimes: ['audio/mpeg', 'audio/mp3', 'audio/x-mpeg'],
    resolveFormat: () => ({
      mediaType: 'audio',
      formatLabel: 'MP3',
      canonicalExt: 'mp3',
      canonicalMimeType: 'audio/mpeg',
    }),
  },
  {
    probes: ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2'],
    compatibleExts: ['mp4', 'm4a', 'mov', 'm4v', '3gp'],
    compatibleMimes: [
      'video/mp4',
      'audio/mp4',
      'audio/x-m4a',
      'audio/m4a',
      'video/quicktime',
      'video/x-m4v',
      'video/3gpp',
      'audio/3gpp',
      'audio/aac',
    ],
    resolveFormat: ({ ext, hasVideo, majorBrand }) => {
      const brand = (majorBrand ?? '').trim().toUpperCase();
      if (brand === 'QT') {
        return {
          mediaType: hasVideo ? 'video' : 'audio',
          formatLabel: 'MOV',
          canonicalExt: 'mov',
          canonicalMimeType: hasVideo ? 'video/quicktime' : 'audio/mp4',
        };
      }
      if (brand.startsWith('3GP') || brand.startsWith('3G2') || ext === '3gp') {
        return {
          mediaType: hasVideo ? 'video' : 'audio',
          formatLabel: '3GP',
          canonicalExt: '3gp',
          canonicalMimeType: hasVideo ? 'video/3gpp' : 'audio/3gpp',
        };
      }
      if (brand === 'M4V' || (hasVideo && ext === 'm4v')) {
        return {
          mediaType: 'video',
          formatLabel: 'M4V',
          canonicalExt: 'm4v',
          canonicalMimeType: 'video/x-m4v',
        };
      }
      if (brand === 'M4A' || brand === 'M4B' || (!hasVideo && ext === 'm4a')) {
        return {
          mediaType: 'audio',
          formatLabel: 'M4A',
          canonicalExt: 'm4a',
          canonicalMimeType: 'audio/mp4',
        };
      }
      // If container is MP4 (isom/mp41/mp42) — NEVER treat it as WAV even if named .wav!
      if (hasVideo) {
        return {
          mediaType: 'video',
          formatLabel: ext === 'mov' ? 'MOV' : 'MP4',
          canonicalExt: ext === 'mov' ? 'mov' : 'mp4',
          canonicalMimeType: ext === 'mov' ? 'video/quicktime' : 'video/mp4',
        };
      }
      // Audio-only MP4 container (e.g. brand isom/mp42 or M4A)
      const isExplicitMp4Brand = brand.startsWith('MP4') || brand === 'ISOM' || brand === 'ISO2';
      return {
        mediaType: 'audio',
        formatLabel: isExplicitMp4Brand && ext !== 'm4a' ? 'MP4' : 'M4A',
        canonicalExt: isExplicitMp4Brand && ext !== 'm4a' ? 'mp4' : 'm4a',
        canonicalMimeType: 'audio/mp4',
      };
    },
  },
  {
    probes: ['aac'],
    compatibleExts: ['aac'],
    compatibleMimes: ['audio/aac', 'audio/aacp', 'audio/x-aac'],
    resolveFormat: () => ({
      mediaType: 'audio',
      formatLabel: 'AAC',
      canonicalExt: 'aac',
      canonicalMimeType: 'audio/aac',
    }),
  },
  {
    probes: ['ogg'],
    compatibleExts: ['ogg', 'opus'],
    compatibleMimes: ['audio/ogg', 'video/ogg', 'audio/opus', 'application/ogg'],
    resolveFormat: ({ audioCodec, hasVideo }) => {
      const isOpus = audioCodec === 'opus' && !hasVideo;
      return {
        mediaType: hasVideo ? 'video' : 'audio',
        formatLabel: isOpus ? 'OPUS' : 'OGG',
        canonicalExt: isOpus ? 'opus' : 'ogg',
        canonicalMimeType: isOpus ? 'audio/opus' : hasVideo ? 'video/ogg' : 'audio/ogg',
      };
    },
  },
  {
    probes: ['flac'],
    compatibleExts: ['flac'],
    compatibleMimes: ['audio/flac', 'audio/x-flac'],
    resolveFormat: () => ({
      mediaType: 'audio',
      formatLabel: 'FLAC',
      canonicalExt: 'flac',
      canonicalMimeType: 'audio/flac',
    }),
  },
  {
    probes: ['asf'],
    compatibleExts: ['wma', 'wmv'],
    compatibleMimes: ['audio/x-ms-wma', 'video/x-ms-wmv', 'video/x-ms-asf'],
    resolveFormat: ({ hasVideo }) => ({
      mediaType: hasVideo ? 'video' : 'audio',
      formatLabel: hasVideo ? 'WMV' : 'WMA',
      canonicalExt: hasVideo ? 'wmv' : 'wma',
      canonicalMimeType: hasVideo ? 'video/x-ms-wmv' : 'audio/x-ms-wma',
    }),
  },
  {
    probes: ['aiff'],
    compatibleExts: ['aiff', 'aif'],
    compatibleMimes: ['audio/aiff', 'audio/x-aiff'],
    resolveFormat: () => ({
      mediaType: 'audio',
      formatLabel: 'AIFF',
      canonicalExt: 'aiff',
      canonicalMimeType: 'audio/aiff',
    }),
  },
  {
    probes: ['amr'],
    compatibleExts: ['amr'],
    compatibleMimes: ['audio/amr'],
    resolveFormat: () => ({
      mediaType: 'audio',
      formatLabel: 'AMR',
      canonicalExt: 'amr',
      canonicalMimeType: 'audio/amr',
    }),
  },
  {
    probes: ['mpeg', 'mpegts', 'mpegvideo'],
    compatibleExts: ['mpeg', 'mpg'],
    compatibleMimes: ['video/mpeg', 'audio/mpeg'],
    resolveFormat: ({ hasVideo }) => ({
      mediaType: hasVideo ? 'video' : 'audio',
      formatLabel: 'MPEG',
      canonicalExt: 'mpeg',
      canonicalMimeType: hasVideo ? 'video/mpeg' : 'audio/mpeg',
    }),
  },
  {
    probes: ['avi'],
    compatibleExts: ['avi'],
    compatibleMimes: ['video/x-msvideo', 'video/avi'],
    resolveFormat: ({ hasVideo }) => ({
      mediaType: hasVideo ? 'video' : 'audio',
      formatLabel: 'AVI',
      canonicalExt: 'avi',
      canonicalMimeType: 'video/x-msvideo',
    }),
  },
  {
    probes: ['matroska', 'webm'],
    compatibleExts: ['mkv', 'webm'],
    compatibleMimes: ['video/webm', 'audio/webm', 'video/x-matroska', 'audio/x-matroska'],
    resolveFormat: ({ ext, hasVideo }) => {
      const isWebm = ext === 'webm';
      return {
        mediaType: hasVideo ? 'video' : 'audio',
        formatLabel: isWebm ? 'WEBM' : 'MKV',
        canonicalExt: isWebm ? 'webm' : 'mkv',
        canonicalMimeType: isWebm
          ? hasVideo
            ? 'video/webm'
            : 'audio/webm'
          : 'video/x-matroska',
      };
    },
  },
  {
    probes: ['flv'],
    compatibleExts: ['flv'],
    compatibleMimes: ['video/x-flv'],
    resolveFormat: ({ hasVideo }) => ({
      mediaType: hasVideo ? 'video' : 'audio',
      formatLabel: 'FLV',
      canonicalExt: 'flv',
      canonicalMimeType: 'video/x-flv',
    }),
  },
];

function extractFilenameExtensions(filename: string): string[] {
  const base = path.basename(filename);
  const parts = base.split('.').slice(1).map((p) => p.toLowerCase().trim()).filter(Boolean);
  return parts;
}

function isMimeCompatible(
  claimedMime: string | null,
  rule: FormatMappingRule,
  actualMediaType: 'audio' | 'video',
  actualFormat: string,
): boolean {
  if (!claimedMime) return true;
  const normalized = claimedMime.split(';')[0].trim().toLowerCase();
  if (!normalized || normalized === 'application/octet-stream' || normalized === 'binary/octet-stream') {
    return true;
  }
  if (rule.compatibleMimes.includes(normalized)) {
    return true;
  }
  // Allow audio/mp4 or video/mp4 interchangeably for MP4/M4A if same container family
  if ((actualFormat === 'MP4' || actualFormat === 'M4A') && (normalized === 'audio/mp4' || normalized === 'video/mp4')) {
    return true;
  }
  // Allow audio/webm / video/webm interchangeably for WebM
  if (actualFormat === 'WEBM' && (normalized === 'audio/webm' || normalized === 'video/webm')) {
    return true;
  }
  // Any other specific MIME (like audio/wav on an MP4, or text/plain, image/*) is a mismatch!
  void actualMediaType;
  return false;
}

async function verifyStreamDecodable(filePath: string): Promise<void> {
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-nostdin',
        '-i',
        filePath,
        '-map',
        '0:a:0',
        '-t',
        '2',
        '-f',
        'null',
        '-',
      ],
      { timeout: 20_000, maxBuffer: 1024 * 1024 },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to decode audio stream.';
    throw new MediaValidationError(
      `Audio stream appears corrupted or undecodable: ${sanitizeErrorMessage(message.split('\n')[0])}`,
      400,
    );
  }
}

export async function inspectMediaFile(
  filePath: string,
  originalFilename: string,
  claimedMimeType?: string,
): Promise<ProbedMediaInfo> {
  if (!fs.existsSync(filePath)) {
    throw new MediaValidationError('Uploaded media file is missing from temporary storage.', 400);
  }

  const stats = fs.statSync(filePath);
  if (stats.size === 0) {
    throw new MediaValidationError('Uploaded file is empty (0 bytes).', 400);
  }

  let magic: MagicDetection = { container: null };
  const fd = fs.openSync(filePath, 'r');
  try {
    const headerBuf = Buffer.alloc(Math.min(512, stats.size));
    fs.readSync(fd, headerBuf, 0, headerBuf.length, 0);
    magic = detectContainerByMagicBytes(headerBuf);
    if (magic.rejectionReason) {
      throw new MediaValidationError(magic.rejectionReason, 400);
    }
  } finally {
    fs.closeSync(fd);
  }

  const filenameExts = extractFilenameExtensions(originalFilename);
  const rawExt = filenameExts.length > 0 ? filenameExts[filenameExts.length - 1] : '';
  const doubleExtensionDetected =
    filenameExts.length >= 2 &&
    filenameExts.slice(-2).every((e) => ALL_SUPPORTED_EXTENSIONS.has(e));

  if (rawExt && !ALL_SUPPORTED_EXTENSIONS.has(rawExt)) {
    throw new MediaValidationError(
      `Unsupported file extension ".${rawExt}". Supported audio: MP3, WAV, M4A, AAC, OGG, FLAC, OPUS, WMA, AIFF, AMR. Supported video: MP4, MPEG, MPG, MOV, AVI, MKV, WebM, WMV, FLV, M4V, 3GP.`,
      400,
    );
  }

  let stdout = '';
  try {
    const res = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    );
    stdout = res.stdout;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to inspect media container.';
    throw new MediaValidationError(
      `Corrupted or unrecognized media file. FFprobe validation failed: ${sanitizeErrorMessage(message.split('\n')[0])}`,
      400,
    );
  }

  let probe: FfprobeOutput;
  try {
    probe = JSON.parse(stdout) as FfprobeOutput;
  } catch {
    throw new MediaValidationError('Unable to parse media container metadata.', 400);
  }

  const streams = probe.streams ?? [];
  const formatName = probe.format?.format_name ?? '';
  if (!formatName || streams.length === 0) {
    throw new MediaValidationError('File contains no valid media streams or is corrupted.', 400);
  }

  const audioStream = streams.find(
    (s) => s.codec_type === 'audio' && s.codec_name && s.codec_name !== 'unknown',
  );
  const videoStream = streams.find(
    (s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1,
  );
  const hasAudioTrack = Boolean(audioStream);
  const hasVideoTrack = Boolean(videoStream);

  if (!hasAudioTrack && hasVideoTrack) {
    throw new MediaValidationError(
      'This video file does not contain an audio stream. At least one audio stream is required for transcription.',
      422,
    );
  }

  if (!hasAudioTrack) {
    throw new MediaValidationError(
      'No valid decodable audio stream was found in the uploaded file.',
      400,
    );
  }

  const fmtList = formatName
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const matchedRule = FORMAT_RULES.find((rule) =>
    rule.probes.some((probeName) => fmtList.includes(probeName)),
  );

  if (!matchedRule) {
    throw new MediaValidationError(
      `Unsupported actual media container format (${formatName}). Supported formats: WAV, MP3, M4A, MP4 (with audio), AAC, OGG, FLAC, OPUS, MOV, AVI, MKV, WebM.`,
      400,
    );
  }

  const majorBrand = probe.format?.tags?.major_brand ?? magic.brand ?? null;
  const resolved = matchedRule.resolveFormat({
    ext: rawExt,
    hasVideo: hasVideoTrack,
    audioCodec: audioStream?.codec_name ?? null,
    majorBrand,
  });

  const parsedDuration = Number.parseFloat(
    probe.format?.duration ?? audioStream?.duration ?? videoStream?.duration ?? '0',
  );
  const durationSeconds = Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : 0;

  // Reject header-only / 0-sample WAV or AIFF files right away
  if ((resolved.formatLabel === 'WAV' || resolved.formatLabel === 'AIFF') && durationSeconds <= 0 && stats.size <= 128) {
    throw new MediaValidationError(
      `The ${resolved.formatLabel} file contains a header with no audio samples (0 seconds).`,
      400,
    );
  }

  // If duration metadata was missing or there is an extension mismatch, verify stream actually decodes
  const normalizedClaimedMime = claimedMimeType?.trim() ? claimedMimeType.trim() : null;
  const extensionMismatch = Boolean(rawExt && !matchedRule.compatibleExts.includes(rawExt));
  const mimeMismatch = !isMimeCompatible(
    normalizedClaimedMime,
    matchedRule,
    resolved.mediaType,
    resolved.formatLabel,
  );

  if (durationSeconds <= 0 || extensionMismatch) {
    await verifyStreamDecodable(filePath);
  }

  let formatNotice: string | null = null;
  if (extensionMismatch || mimeMismatch) {
    const claimedDesc = [
      rawExt ? `extension .${rawExt}` : null,
      normalizedClaimedMime && normalizedClaimedMime !== 'application/octet-stream'
        ? `MIME ${normalizedClaimedMime}`
        : null,
    ]
      .filter(Boolean)
      .join(' / ');
    formatNotice = `Format mismatch detected: "${originalFilename}" (${claimedDesc || 'unspecified'}) actually contains ${resolved.formatLabel} (${audioStream?.codec_name ?? 'audio'}). Stored and extracted using actual ${resolved.formatLabel} container.`;
  } else if (doubleExtensionDetected) {
    formatNotice = `Multi-extension filename "${originalFilename}" verified from actual file contents as ${resolved.formatLabel} (${audioStream?.codec_name ?? 'audio'}).`;
  }

  return {
    mediaType: resolved.mediaType,
    detectedFormat: resolved.formatLabel,
    canonicalExt: resolved.canonicalExt,
    canonicalMimeType: resolved.canonicalMimeType,
    ffprobeFormatName: formatName,
    magicContainer: magic.container,
    durationSeconds,
    hasAudioTrack,
    hasVideoTrack,
    audioCodec: audioStream?.codec_name ?? null,
    videoCodec: videoStream?.codec_name ?? null,
    sampleRate: audioStream?.sample_rate ? Number.parseInt(audioStream.sample_rate, 10) : null,
    channels: audioStream?.channels ?? null,
    claimedExtension: rawExt || null,
    claimedMimeType: normalizedClaimedMime,
    extensionMismatch,
    mimeMismatch,
    doubleExtensionDetected,
    formatNotice,
  };
}

export async function extractAudioToWav(
  inputPath: string,
  outputWavPath: string,
  durationSeconds: number,
  onProgress?: (percent: number) => void,
): Promise<ExtractedWavInfo> {
  if (!fs.existsSync(inputPath)) {
    throw new MediaValidationError('Source recording file is missing from local storage.', 404);
  }

  const outputDir = path.dirname(outputWavPath);
  fs.mkdirSync(outputDir, { recursive: true });

  // Clean up any stale output before starting
  if (fs.existsSync(outputWavPath)) {
    fs.rmSync(outputWavPath, { force: true });
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const args = [
        '-y',
        '-hide_banner',
        '-nostdin',
        '-i',
        inputPath,
        '-map',
        '0:a:0',
        '-vn',
        '-sn',
        '-dn',
        '-acodec',
        'pcm_s16le',
        '-ar',
        '16000',
        '-ac',
        '1',
        '-progress',
        'pipe:1',
        '-nostats',
        outputWavPath,
      ];

      const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderrLogs = '';

      child.stdout.on('data', (chunk: Buffer) => {
        if (!onProgress || durationSeconds <= 0) return;
        const lines = chunk.toString('utf8').split(/\r?\n/);
        for (const line of lines) {
          if (line.startsWith('out_time_ms=')) {
            const us = Number.parseInt(line.slice('out_time_ms='.length), 10);
            if (Number.isFinite(us) && us >= 0) {
              const elapsedSeconds = us / 1_000_000;
              const pct = Math.min(
                99,
                Math.max(1, Math.round((elapsedSeconds / durationSeconds) * 100)),
              );
              onProgress(pct);
            }
          }
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrLogs += chunk.toString('utf8');
        if (stderrLogs.length > 4000) {
          stderrLogs = stderrLogs.slice(-4000);
        }
      });

      child.on('error', (err) => {
        reject(new Error(`Failed to invoke FFmpeg: ${err.message}`));
      });

      child.on('close', (code) => {
        if (code === 0 && fs.existsSync(outputWavPath) && fs.statSync(outputWavPath).size > 44) {
          resolve();
        } else {
          const tail = stderrLogs.trim().split('\n').slice(-3).join(' ');
          reject(
            new Error(
              sanitizeErrorMessage(
                `FFmpeg audio extraction failed (exit code ${code ?? 'unknown'}). ${tail || 'Source audio stream may be corrupted.'}`,
              ),
            ),
          );
        }
      });
    });

    // Verify the generated WAV file is structurally valid and has real decoded audio samples
    const probeRes = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', outputWavPath],
      { timeout: 15_000 },
    );

    const wavProbe = JSON.parse(probeRes.stdout) as FfprobeOutput;
    const wavStream = wavProbe.streams?.find((s) => s.codec_type === 'audio');
    const wavDuration = Number.parseFloat(
      wavProbe.format?.duration ?? wavStream?.duration ?? '0',
    );
    const wavFileSize = fs.statSync(outputWavPath).size;
    const sampleRate = wavStream?.sample_rate ? Number.parseInt(wavStream.sample_rate, 10) : 0;
    const channels = wavStream?.channels ?? 0;

    if (
      !wavStream ||
      wavStream.codec_name !== 'pcm_s16le' ||
      sampleRate !== 16000 ||
      channels !== 1 ||
      !Number.isFinite(wavDuration) ||
      wavDuration <= 0.02 ||
      wavFileSize <= 78
    ) {
      throw new MediaValidationError(
        'Audio extraction produced an empty or invalid WAV file (no decodable audio samples). The source recording may be corrupted.',
        422,
      );
    }

    onProgress?.(100);
    return {
      durationSeconds: wavDuration,
      fileSize: wavFileSize,
      sampleRate,
      channels,
    };
  } catch (err) {
    if (fs.existsSync(outputWavPath)) {
      fs.rmSync(outputWavPath, { force: true });
    }
    throw err;
  }
}

export async function splitWavIntoChunks(
  wavPath: string,
  chunkDir: string,
  durationSeconds: number,
  chunkDurationSeconds = 300,
): Promise<Array<{ chunkPath: string; offsetSeconds: number; durationSeconds: number }>> {
  fs.mkdirSync(chunkDir, { recursive: true });

  const wavSize = fs.statSync(wavPath).size;
  const effectiveDuration =
    durationSeconds > 0 ? durationSeconds : Math.max(1, (wavSize - 44) / (16000 * 2));

  // Single chunk if short enough (< 5 minutes -> < 9.6 MB WAV)
  if (effectiveDuration <= chunkDurationSeconds && wavSize <= 10 * 1024 * 1024) {
    return [{ chunkPath: wavPath, offsetSeconds: 0, durationSeconds: effectiveDuration }];
  }

  const patternPath = path.join(chunkDir, 'chunk_%03d.wav');
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i',
      wavPath,
      '-f',
      'segment',
      '-segment_time',
      String(chunkDurationSeconds),
      '-c',
      'copy',
      patternPath,
    ],
    { timeout: 120_000 },
  );

  const files = fs
    .readdirSync(chunkDir)
    .filter((f) => f.startsWith('chunk_') && f.endsWith('.wav'))
    .sort();

  return files.map((file, idx) => {
    const offsetSeconds = idx * chunkDurationSeconds;
    const chunkDur = Math.max(1, Math.min(chunkDurationSeconds, effectiveDuration - offsetSeconds));
    return {
      chunkPath: path.join(chunkDir, file),
      offsetSeconds,
      durationSeconds: chunkDur,
    };
  });
}

export async function verifyFfmpegAvailable(): Promise<{ ffmpeg: boolean; ffprobe: boolean }> {
  const check = async (bin: string) => {
    try {
      await execFileAsync(bin, ['-version'], { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  };
  const [ffmpeg, ffprobe] = await Promise.all([check('ffmpeg'), check('ffprobe')]);
  return { ffmpeg, ffprobe };
}
