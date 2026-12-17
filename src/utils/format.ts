export const AUDIO_FORMAT_LABELS = [
  'MP3',
  'WAV',
  'M4A',
  'AAC',
  'OGG',
  'FLAC',
  'OPUS',
  'WMA',
  'AIFF',
  'AMR',
] as const;

export const VIDEO_FORMAT_LABELS = [
  'MP4',
  'MPEG',
  'MPG',
  'MOV',
  'AVI',
  'MKV',
  'WebM',
  'WMV',
  'FLV',
  'M4V',
  '3GP',
] as const;

export const SUPPORTED_EXTENSIONS = new Set([
  'mp3',
  'wav',
  'm4a',
  'aac',
  'ogg',
  'flac',
  'opus',
  'wma',
  'aiff',
  'aif',
  'amr',
  'mp4',
  'mpeg',
  'mpg',
  'mov',
  'avi',
  'mkv',
  'webm',
  'wmv',
  'flv',
  'm4v',
  '3gp',
]);

export const FILE_INPUT_ACCEPT = [
  'audio/*',
  'video/*',
  '.mp3,.wav,.m4a,.aac,.ogg,.flac,.opus,.wma,.aiff,.aif,.amr',
  '.mp4,.mpeg,.mpg,.mov,.avi,.mkv,.webm,.wmv,.flv,.m4v,.3gp',
].join(',');

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, exp);
  return `${value >= 10 || exp === 0 ? value.toFixed(1) : value.toFixed(2)} ${units[exp]}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '00:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatDateShort(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function validateSelectedMediaFile(
  file: File,
  maxSizeMb: number,
): { valid: boolean; error?: string; warning?: string; extension: string } {
  const nameParts = file.name.split('.');
  const ext = nameParts.length > 1 ? nameParts.pop()!.toLowerCase() : '';
  const priorExt = nameParts.length > 1 ? nameParts[nameParts.length - 1].toLowerCase() : '';

  if (!ext || !SUPPORTED_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      extension: ext,
      error: `Unsupported file format "${ext ? `.${ext}` : 'unknown'}". Supported audio: MP3, WAV, M4A, AAC, OGG, FLAC, OPUS, WMA, AIFF, AMR. Supported video: MP4, MPEG, MPG, MOV, AVI, MKV, WebM, WMV, FLV, M4V, 3GP.`,
    };
  }
  if (file.size === 0) {
    return {
      valid: false,
      extension: ext,
      error: 'Selected file is empty (0 bytes).',
    };
  }

  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  if (
    mime &&
    mime !== 'application/octet-stream' &&
    mime !== 'application/ogg' &&
    !mime.startsWith('audio/') &&
    !mime.startsWith('video/')
  ) {
    return {
      valid: false,
      extension: ext,
      error: `Selected file reports non-media MIME type (${mime}). Please select a valid audio or video recording.`,
    };
  }

  const maxBytes = maxSizeMb * 1024 * 1024;
  if (file.size > maxBytes) {
    return {
      valid: false,
      extension: ext,
      error: `File size (${formatBytes(file.size)}) exceeds the ${maxSizeMb} MB maximum limit.`,
    };
  }

  let warning: string | undefined;
  if (priorExt && SUPPORTED_EXTENSIONS.has(priorExt) && priorExt !== ext) {
    warning = `Multi-extension filename detected (.${priorExt}.${ext}). The server will inspect actual file bytes with FFprobe rather than relying on the filename extension.`;
  }

  return { valid: true, extension: ext, warning };
}
