import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  FileAudio,
  FileText,
  FileVideo,
  FolderPlus,
  Loader2,
  RefreshCw,
  UploadCloud,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CaseRecord, JobProgressState, PublicMediaFile } from '../types';
import { authFetch, downloadProtectedFile, getAuthHeaders, triggerUnauthorized } from '../utils/authFetch';
import {
  AUDIO_FORMAT_LABELS,
  FILE_INPUT_ACCEPT,
  VIDEO_FORMAT_LABELS,
  formatBytes,
  validateSelectedMediaFile,
} from '../utils/format';

interface UploadViewProps {
  cases: CaseRecord[];
  maxFileSizeMb: number;
  retentionDays: number;
  defaultCaseId: string;
  onCaseCreated: (created: CaseRecord) => void;
  onUploadCompleted: (file: PublicMediaFile) => void;
  onOpenFile: (fileId: string) => void;
}

const PIPELINE_STAGES = [
  { step: 1, key: 'upload', label: 'Local File Upload' },
  { step: 2, key: 'format_validation', label: 'Audio Format Validation' },
  { step: 3, key: 'wav_conversion', label: 'Audio Extraction & WAV Conversion' },
  { step: 4, key: 'transcription', label: 'Speech-to-Text Transcription' },
  { step: 5, key: 'timestamps', label: 'Timestamp Generation' },
  { step: 6, key: 'diarization', label: 'Speaker Diarization' },
  { step: 7, key: 'entities', label: 'Legal Entity Extraction' },
  { step: 8, key: 'evidence', label: 'Evidence & Statement Extraction' },
  { step: 9, key: 'contradictions', label: 'Contradiction Detection' },
  { step: 10, key: 'summarization', label: 'Legal Case Summarization' },
  { step: 11, key: 'report', label: 'Final Structured Report Generation' },
] as const;

export function UploadView({
  cases,
  maxFileSizeMb,
  retentionDays,
  defaultCaseId,
  onCaseCreated,
  onUploadCompleted,
  onOpenFile,
}: UploadViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sseAbortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const activeXhrRef = useRef<XMLHttpRequest | null>(null);
  const uploadAbortedRef = useRef(false);

  const [selectedCaseId, setSelectedCaseId] = useState(
    defaultCaseId !== 'all' ? defaultCaseId : cases[0]?.caseId ?? 'default-intake-matter',
  );
  const [showNewCaseForm, setShowNewCaseForm] = useState(false);
  const [newCaseNumber, setNewCaseNumber] = useState('');
  const [newCaseTitle, setNewCaseTitle] = useState('');
  const [newClientName, setNewClientName] = useState('');
  const [newMatterType, setNewMatterType] = useState('Civil Litigation');
  const [creatingCase, setCreatingCase] = useState(false);

  const [isDragging, setIsDragging] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [selectedExt, setSelectedExt] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [validationWarning, setValidationWarning] = useState<string | null>(null);

  const [isProcessing, setIsProcessing] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [extractionProgress, setExtractionProgress] = useState(0);
  const [transcriptionProgress, setTranscriptionProgress] = useState(0);
  const [currentPipelineStep, setCurrentPipelineStep] = useState(0);
  const [pipelineStage, setPipelineStage] = useState<
    'idle' | 'uploading' | 'extracting_audio' | 'transcribing' | 'analyzing' | 'completed' | 'failed'
  >('idle');
  const [statusDetail, setStatusDetail] = useState('');
  const [processingError, setProcessingError] = useState<string | null>(null);
  const [uploadedRecord, setUploadedRecord] = useState<PublicMediaFile | null>(null);

  const stopLiveListeners = () => {
    if (sseAbortRef.current) {
      sseAbortRef.current.abort();
      sseAbortRef.current = null;
    }
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      uploadAbortedRef.current = true;
      if (activeXhrRef.current) {
        activeXhrRef.current.abort();
      }
      stopLiveListeners();
    };
  }, []);

  useEffect(() => {
    if (cases.length > 0 && !cases.some((c) => c.caseId === selectedCaseId)) {
      setSelectedCaseId(cases[0].caseId);
    }
  }, [cases, selectedCaseId]);

  const handleFileSelection = (file: File | null) => {
    if (!file) return;
    setValidationError(null);
    setValidationWarning(null);
    setProcessingError(null);
    setUploadedRecord(null);
    setPipelineStage('idle');
    setCurrentPipelineStep(0);
    setUploadProgress(0);
    setExtractionProgress(0);
    setTranscriptionProgress(0);

    const check = validateSelectedMediaFile(file, maxFileSizeMb);
    setSelectedExt(check.extension.toUpperCase());
    if (!check.valid) {
      setSelectedFile(null);
      setValidationError(check.error ?? 'Invalid media file.');
      return;
    }
    if (check.warning) {
      setValidationWarning(check.warning);
    }
    setSelectedFile(file);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (isProcessing) return;
    const droppedFile = e.dataTransfer.files?.[0] ?? null;
    handleFileSelection(droppedFile);
  };

  const handleCreateCase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCaseNumber.trim() || !newCaseTitle.trim()) return;
    setCreatingCase(true);
    try {
      const res = await authFetch('/api/cases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          caseNumber: newCaseNumber.trim(),
          title: newCaseTitle.trim(),
          clientName: newClientName.trim(),
          matterType: newMatterType,
        }),
      });
      const data = (await res.json()) as { caseRecord?: CaseRecord; error?: string };
      if (!res.ok || !data.caseRecord) {
        throw new Error(data.error ?? 'Unable to create case.');
      }
      onCaseCreated(data.caseRecord);
      setSelectedCaseId(data.caseRecord.caseId);
      setNewCaseNumber('');
      setNewCaseTitle('');
      setNewClientName('');
      setShowNewCaseForm(false);
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : 'Failed to create case.');
    } finally {
      setCreatingCase(false);
    }
  };

  const resetUploadState = () => {
    stopLiveListeners();
    setSelectedFile(null);
    setSelectedExt('');
    setValidationError(null);
    setValidationWarning(null);
    setProcessingError(null);
    setUploadedRecord(null);
    setPipelineStage('idle');
    setCurrentPipelineStep(0);
    setUploadProgress(0);
    setExtractionProgress(0);
    setTranscriptionProgress(0);
    setStatusDetail('');
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const startPollingFallback = (fileId: string) => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
    }
    pollTimerRef.current = window.setInterval(async () => {
      try {
        const res = await authFetch(`/api/files/${fileId}`);
        if (!res.ok) return;
        const data = (await res.json()) as {
          file: PublicMediaFile;
          progress: JobProgressState | null;
        };
        if (data.progress) {
          setExtractionProgress(data.progress.extractionProgress);
          setTranscriptionProgress(data.progress.transcriptionProgress);
          setStatusDetail(data.progress.detail);
          if (data.progress.pipelineStep) {
            setCurrentPipelineStep(data.progress.pipelineStep);
          }
        }
        if (data.file.transcriptionStatus === 'completed') {
          stopLiveListeners();
          setExtractionProgress(100);
          setTranscriptionProgress(100);
          setCurrentPipelineStep(11);
          setPipelineStage('completed');
          setUploadedRecord(data.file);
          setIsProcessing(false);
          onUploadCompleted(data.file);
        } else if (
          data.file.transcriptionStatus === 'failed' ||
          data.file.processingStatus === 'failed'
        ) {
          stopLiveListeners();
          setPipelineStage('failed');
          setProcessingError(data.file.errorMessage ?? 'Processing failed.');
          setUploadedRecord(data.file);
          setIsProcessing(false);
          onUploadCompleted(data.file);
        }
      } catch {
        // Keep polling quietly
      }
    }, 1500);
  };

  const applyProgressState = async (fileId: string, state: JobProgressState) => {
    setExtractionProgress(state.extractionProgress);
    setTranscriptionProgress(state.transcriptionProgress);
    setStatusDetail(state.detail);
    if (state.pipelineStep) {
      setCurrentPipelineStep(state.pipelineStep);
    }

    if (state.stage === 'extracting_audio' || state.stage === 'validating' || state.stage === 'uploaded') {
      setPipelineStage('extracting_audio');
    } else if (state.stage === 'transcribing') {
      setPipelineStage('transcribing');
    } else if (state.stage === 'analyzing') {
      setPipelineStage('analyzing');
    } else if (state.stage === 'completed') {
      stopLiveListeners();
      setCurrentPipelineStep(11);
      setPipelineStage('completed');
      setIsProcessing(false);
      const detailRes = await authFetch(`/api/files/${fileId}`);
      if (detailRes.ok) {
        const payload = (await detailRes.json()) as { file: PublicMediaFile };
        setUploadedRecord(payload.file);
        onUploadCompleted(payload.file);
      }
    } else if (state.stage === 'failed') {
      stopLiveListeners();
      setPipelineStage('failed');
      setProcessingError(state.errorMessage ?? state.detail);
      setIsProcessing(false);
      const detailRes = await authFetch(`/api/files/${fileId}`);
      if (detailRes.ok) {
        const payload = (await detailRes.json()) as { file: PublicMediaFile };
        setUploadedRecord(payload.file);
        onUploadCompleted(payload.file);
      }
    }
  };

  const subscribeToProgress = (fileId: string) => {
    stopLiveListeners();

    const controller = new AbortController();
    sseAbortRef.current = controller;

    void (async () => {
      try {
        const res = await authFetch(`/api/files/${fileId}/progress`, {
          headers: { Accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          startPollingFallback(fileId);
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finished = false;

        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const events = buffer.split('\n\n');
          buffer = events.pop() ?? '';

          for (const rawEvent of events) {
            const dataLines = rawEvent
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join('\n')) as JobProgressState;
              await applyProgressState(fileId, parsed);
              if (parsed.stage === 'completed' || parsed.stage === 'failed') {
                finished = true;
                break;
              }
            } catch {
              // Ignore malformed SSE event
            }
          }
          if (finished) break;
        }

        if (!finished && !controller.signal.aborted) {
          startPollingFallback(fileId);
        }
      } catch {
        if (!controller.signal.aborted) {
          startPollingFallback(fileId);
        }
      }
    })();
  };

  const parseJsonSafe = async (res: Response): Promise<Record<string, unknown>> => {
    const raw = await res.text();
    if (!raw.trim()) {
      return {};
    }
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      const stripped = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const snippet = stripped ? `: ${stripped.slice(0, 140)}` : '';
      throw new Error(
        `Server returned HTTP ${res.status} (${res.statusText || 'non-JSON response'})${snippet}`,
      );
    }
  };

  const uploadChunkWithProgress = (
    uploadSessionId: string,
    chunkIndex: number,
    blob: Blob,
    onChunkProgress: (loadedBytes: number) => void,
  ): Promise<void> => {
    return new Promise((resolve, reject) => {
      const formData = new FormData();
      formData.append('uploadSessionId', uploadSessionId);
      formData.append('chunkIndex', String(chunkIndex));
      formData.append('chunk', blob, `chunk_${chunkIndex}.bin`);

      const xhr = new XMLHttpRequest();
      activeXhrRef.current = xhr;
      xhr.open('POST', '/api/upload/chunk');
      xhr.withCredentials = true;
      const authHeaders = getAuthHeaders();
      for (const [k, v] of Object.entries(authHeaders)) {
        xhr.setRequestHeader(k, v);
      }

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          onChunkProgress(Math.min(blob.size, event.loaded));
        }
      };

      xhr.onload = () => {
        activeXhrRef.current = null;
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve();
          return;
        }
        if (xhr.status === 401) {
          triggerUnauthorized();
        }
        let message = `Chunk ${chunkIndex + 1} failed with HTTP ${xhr.status}`;
        try {
          const parsed = JSON.parse(xhr.responseText || '{}') as { error?: string };
          if (parsed.error) {
            message = parsed.error;
          }
        } catch {
          const textHint = (xhr.responseText || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          if (textHint) {
            message = `HTTP ${xhr.status} (${xhr.statusText || 'Error'}): ${textHint.slice(0, 140)}`;
          }
        }
        reject(new Error(message));
      };

      xhr.onerror = () => {
        activeXhrRef.current = null;
        reject(new Error('Network error interrupted chunk transfer to local backend storage.'));
      };

      xhr.onabort = () => {
        activeXhrRef.current = null;
        reject(new Error('Upload cancelled.'));
      };

      xhr.send(formData);
    });
  };

  const handleStartUpload = async () => {
    if (!selectedFile || isProcessing) return;

    uploadAbortedRef.current = false;
    setIsProcessing(true);
    setProcessingError(null);
    setValidationError(null);
    setUploadedRecord(null);
    setUploadProgress(0);
    setExtractionProgress(0);
    setTranscriptionProgress(0);
    setCurrentPipelineStep(1);
    setPipelineStage('uploading');
    setStatusDetail(`Stage 1/11: Initializing local upload session for ${selectedFile.name}...`);

    let uploadSessionId = '';

    try {
      const initRes = await authFetch('/api/upload/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          caseId: selectedCaseId,
          filename: selectedFile.name,
          fileSize: selectedFile.size,
          mimeType: selectedFile.type || 'application/octet-stream',
        }),
      });
      const initData = (await parseJsonSafe(initRes)) as {
        uploadSessionId?: string;
        chunkSizeBytes?: number;
        totalChunks?: number;
        error?: string;
      };

      if (!initRes.ok || !initData.uploadSessionId) {
        throw new Error(initData.error ?? `Upload initialization failed (HTTP ${initRes.status}).`);
      }

      uploadSessionId = initData.uploadSessionId;
      const chunkSize = initData.chunkSizeBytes ?? 1024 * 1024;
      const totalChunks = Math.max(1, Math.ceil(selectedFile.size / chunkSize));

      let uploadedBaseBytes = 0;
      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
        if (uploadAbortedRef.current) {
          throw new Error('Upload cancelled.');
        }

        const start = chunkIndex * chunkSize;
        const end = Math.min(selectedFile.size, start + chunkSize);
        const chunkBlob = selectedFile.slice(start, end);

        let lastErr: Error | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await uploadChunkWithProgress(uploadSessionId, chunkIndex, chunkBlob, (loadedInChunk) => {
              const totalLoaded = Math.min(selectedFile.size, uploadedBaseBytes + loadedInChunk);
              const pct = Math.min(99, Math.round((totalLoaded / selectedFile.size) * 100));
              setUploadProgress(pct);
              setStatusDetail(
                `Stage 1/11: Uploading ${selectedFile.name} (${formatBytes(totalLoaded)} / ${formatBytes(selectedFile.size)})`,
              );
            });
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err instanceof Error ? err : new Error('Chunk upload failed.');
            if (uploadAbortedRef.current || lastErr.message === 'Upload cancelled.') {
              throw lastErr;
            }
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
            }
          }
        }

        if (lastErr) {
          throw lastErr;
        }

        uploadedBaseBytes = end;
        const pct = Math.round((uploadedBaseBytes / selectedFile.size) * 100);
        setUploadProgress(pct);
        setStatusDetail(
          `Stage 1/11: Uploading ${selectedFile.name} (${formatBytes(uploadedBaseBytes)} / ${formatBytes(selectedFile.size)})`,
        );
      }

      setUploadProgress(100);
      setPipelineStage('extracting_audio');
      setCurrentPipelineStep(2);
      setExtractionProgress(3);
      setStatusDetail('Stage 2/11: Upload complete (100%). Validating actual file contents with FFprobe...');

      const completeRes = await authFetch('/api/upload/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadSessionId }),
      });
      const completeData = (await parseJsonSafe(completeRes)) as {
        file?: PublicMediaFile;
        error?: string;
      };

      if (!completeRes.ok || !completeData.file) {
        throw new Error(
          completeData.error ?? `Audio validation failed with HTTP ${completeRes.status}.`,
        );
      }

      uploadSessionId = ''; // Session finalized on server
      setUploadedRecord(completeData.file);
      setCurrentPipelineStep(3);
      setStatusDetail(
        completeData.file.formatNotice
          ? `${completeData.file.formatNotice} Extracting 16kHz PCM WAV...`
          : `Stage 3/11: Validated ${completeData.file.fileFormat}. Extracting 16kHz PCM WAV with FFmpeg...`,
      );
      onUploadCompleted(completeData.file);
      subscribeToProgress(completeData.file.id);
    } catch (err) {
      if (uploadSessionId) {
        void authFetch(`/api/upload/${uploadSessionId}`, { method: 'DELETE' }).catch(() => {});
      }
      setPipelineStage('failed');
      setExtractionProgress(0);
      setProcessingError(err instanceof Error ? err.message : 'Upload failed.');
      setIsProcessing(false);
    }
  };

  const handleRetryExistingRecord = async () => {
    if (!uploadedRecord || isProcessing) return;
    setIsProcessing(true);
    setProcessingError(null);
    setPipelineStage(uploadedRecord.hasExtractedAudio ? 'transcribing' : 'extracting_audio');
    setCurrentPipelineStep(uploadedRecord.hasExtractedAudio ? 4 : 3);
    setTranscriptionProgress(0);
    setStatusDetail(
      uploadedRecord.hasExtractedAudio
        ? 'Stage 4/11: Retrying speech-to-text transcription and legal analysis...'
        : 'Stage 3/11: Retrying audio extraction and full processing pipeline...',
    );
    try {
      const res = await authFetch(`/api/files/${uploadedRecord.id}/reprocess`, { method: 'POST' });
      const data = (await parseJsonSafe(res)) as { file?: PublicMediaFile; error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? `Retry failed (HTTP ${res.status}).`);
      }
      if (data.file) {
        setUploadedRecord(data.file);
      }
      subscribeToProgress(uploadedRecord.id);
    } catch (err) {
      setPipelineStage('failed');
      setProcessingError(err instanceof Error ? err.message : 'Failed to retry processing.');
      setIsProcessing(false);
    }
  };

  const isVideoExtension = (VIDEO_FORMAT_LABELS as readonly string[]).some(
    (fmt) => fmt.toLowerCase() === selectedExt.toLowerCase(),
  );

  return (
    <div className="max-w-4xl space-y-6">
      {/* Case Selection Card */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">1. Assign Legal Case Dossier</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Recordings, extracted WAV tracks, and structured legal reports are indexed by case in SQLite.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowNewCaseForm((prev) => !prev)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FolderPlus className="w-3.5 h-3.5" />
            {showNewCaseForm ? 'Cancel New Case' : 'New Case'}
          </button>
        </div>

        <div className="mt-4">
          <label htmlFor="case-select" className="block text-xs font-medium text-slate-700 mb-1.5">
            Target Case
          </label>
          <select
            id="case-select"
            value={selectedCaseId}
            disabled={isProcessing}
            onChange={(e) => setSelectedCaseId(e.target.value)}
            className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-md text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900/15"
          >
            {cases.map((c) => (
              <option key={c.caseId} value={c.caseId}>
                {c.caseNumber} — {c.title} {c.clientName ? `(${c.clientName})` : ''}
              </option>
            ))}
          </select>
        </div>

        {showNewCaseForm && (
          <form onSubmit={handleCreateCase} className="mt-4 pt-4 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Case Number *</label>
              <input
                type="text"
                required
                value={newCaseNumber}
                onChange={(e) => setNewCaseNumber(e.target.value)}
                placeholder="e.g. CV-2026-418"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Case Title *</label>
              <input
                type="text"
                required
                value={newCaseTitle}
                onChange={(e) => setNewCaseTitle(e.target.value)}
                placeholder="e.g. Mercer v. Apex Logistics"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Client Name</label>
              <input
                type="text"
                value={newClientName}
                onChange={(e) => setNewClientName(e.target.value)}
                placeholder="Optional client name"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Matter Type</label>
              <select
                value={newMatterType}
                onChange={(e) => setNewMatterType(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
              >
                <option value="Civil Litigation">Civil Litigation</option>
                <option value="Criminal Defense">Criminal Defense</option>
                <option value="Corporate / M&A">Corporate / M&A</option>
                <option value="Employment & Labor">Employment & Labor</option>
                <option value="Regulatory Investigation">Regulatory Investigation</option>
              </select>
            </div>
            <div className="sm:col-span-2 flex justify-end">
              <button
                type="submit"
                disabled={creatingCase}
                className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors cursor-pointer"
              >
                {creatingCase ? 'Creating...' : 'Create & Select Case'}
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Drag & Drop Media Upload Zone */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">2. Upload Audio or Video Evidence</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Saved directly to local server storage with content-based validation and FFmpeg 16kHz WAV conversion. Max {maxFileSizeMb} MB · {retentionDays}-day retention.
            </p>
          </div>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept={FILE_INPUT_ACCEPT}
          className="hidden"
          onChange={(e) => handleFileSelection(e.target.files?.[0] ?? null)}
        />

        <div
          onDragOver={(e) => {
            e.preventDefault();
            if (!isProcessing) setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          onClick={() => !isProcessing && fileInputRef.current?.click()}
          className={`border-2 border-dashed rounded-lg p-8 text-center transition-colors ${
            isProcessing
              ? 'border-slate-200 bg-slate-50/50 cursor-not-allowed'
              : isDragging
                ? 'border-slate-900 bg-slate-100/70 cursor-pointer'
                : 'border-slate-300 hover:border-slate-400 bg-slate-50/40 cursor-pointer'
          }`}
        >
          <div className="w-12 h-12 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center mx-auto">
            <UploadCloud className="w-6 h-6" />
          </div>
          <p className="mt-3 text-sm font-medium text-slate-900">
            Drag and drop an audio or video recording here, or click to browse
          </p>
          <p className="mt-1.5 text-xs text-slate-500">
            Audio: {AUDIO_FORMAT_LABELS.join(', ')}
          </p>
          <p className="mt-0.5 text-xs text-slate-500">
            Video: {VIDEO_FORMAT_LABELS.join(', ')} (audio track extracted automatically to WAV)
          </p>
        </div>

        {/* Selected File Display */}
        {selectedFile && (
          <div className="mt-4 p-4 bg-slate-50 border border-slate-200 rounded-md flex items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded bg-white border border-slate-200 flex items-center justify-center text-slate-700 shrink-0">
                {isVideoExtension ? <FileVideo className="w-4 h-4" /> : <FileAudio className="w-4 h-4" />}
              </div>
              <div className="min-w-0">
                <div className="text-sm font-medium text-slate-900 truncate">{selectedFile.name}</div>
                <div className="text-xs text-slate-500 font-mono tabular-nums mt-0.5">
                  Claimed .{selectedExt.toLowerCase()} · {formatBytes(selectedFile.size)} ·{' '}
                  {uploadedRecord
                    ? `Verified: ${uploadedRecord.fileFormat} (${uploadedRecord.mediaType})`
                    : isVideoExtension
                      ? 'Video (FFmpeg WAV extraction)'
                      : 'Content verified on upload'}
                </div>
              </div>
            </div>

            {!isProcessing && pipelineStage === 'idle' && (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedFile(null);
                    setValidationError(null);
                    setValidationWarning(null);
                  }}
                  className="p-2 text-slate-400 hover:text-slate-700 rounded transition-colors cursor-pointer"
                  title="Clear selected file"
                >
                  <X className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={handleStartUpload}
                  className="px-4 py-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap cursor-pointer"
                >
                  Upload & Process Recording
                </button>
              </div>
            )}
          </div>
        )}

        {/* Client Multi-Extension Notice */}
        {validationWarning && !validationError && (
          <div className="mt-3 p-3 bg-amber-50 border border-amber-200 rounded-md flex items-start gap-2.5 text-xs text-amber-900">
            <AlertTriangle className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
            <div>{validationWarning}</div>
          </div>
        )}

        {/* Server Detected Format/MIME Mismatch Notice */}
        {uploadedRecord?.formatNotice && (
          <div className="mt-3 p-3 bg-amber-50 border border-amber-200 rounded-md flex items-start gap-2.5 text-xs text-amber-900">
            <AlertTriangle className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
            <div>{uploadedRecord.formatNotice}</div>
          </div>
        )}

        {/* Validation Error */}
        {validationError && (
          <div className="mt-4 p-3.5 bg-red-50 border border-red-200 rounded-md flex items-start gap-2.5 text-sm text-red-800">
            <AlertCircle className="w-4 h-4 text-red-600 mt-0.5 shrink-0" />
            <div>{validationError}</div>
          </div>
        )}

        {/* Multi-Stage Live Progress Panel */}
        {pipelineStage !== 'idle' && (
          <div className="mt-6 pt-5 border-t border-slate-200 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <span className="text-sm font-semibold text-slate-900">Processing Pipeline (11 Stages)</span>
              <span className="text-xs text-slate-600">{statusDetail}</span>
            </div>

            {/* Step 1: Upload Progress */}
            <div>
              <div className="flex items-center justify-between text-xs mb-1">
                <span className="font-medium text-slate-700">1. Local File Upload</span>
                <span className="font-mono tabular-nums text-slate-600">{uploadProgress}%</span>
              </div>
              <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                <div
                  className="h-full bg-slate-900 transition-all duration-200"
                  style={{ width: `${uploadProgress}%` }}
                />
              </div>
            </div>

            {/* Step 2-3: Format Validation & WAV Extraction Progress */}
            <div>
              <div className="flex items-center justify-between text-xs mb-1">
                <span className="font-medium text-slate-700">
                  2–3. Audio Format Validation & WAV Extraction
                </span>
                <span className="font-mono tabular-nums text-slate-600">{extractionProgress}%</span>
              </div>
              <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all duration-200 ${
                    pipelineStage === 'failed' && extractionProgress < 100
                      ? 'bg-red-600'
                      : 'bg-blue-700'
                  }`}
                  style={{ width: `${extractionProgress}%` }}
                />
              </div>
            </div>

            {/* Step 4-11: Transcription, Diarization & Legal Analysis Progress */}
            <div>
              <div className="flex items-center justify-between text-xs mb-1">
                <span className="font-medium text-slate-700">
                  4–11. Speech-to-Text, Speaker Diarization & Structured Legal Report
                </span>
                <span className="font-mono tabular-nums text-slate-600">{transcriptionProgress}%</span>
              </div>
              <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all duration-200 ${
                    pipelineStage === 'completed'
                      ? 'bg-emerald-600'
                      : pipelineStage === 'failed' && extractionProgress === 100
                        ? 'bg-red-600'
                        : 'bg-slate-700'
                  }`}
                  style={{ width: `${transcriptionProgress}%` }}
                />
              </div>
            </div>

            {/* Sequential 11-Stage Checklist */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 pt-1">
              {PIPELINE_STAGES.map((item) => {
                const isDone =
                  pipelineStage === 'completed' ||
                  (item.step === 1 && uploadProgress === 100) ||
                  (item.step <= 3 && extractionProgress === 100) ||
                  currentPipelineStep > item.step;
                const isFailedHere =
                  pipelineStage === 'failed' &&
                  ((currentPipelineStep === item.step) ||
                    (currentPipelineStep === 0 && item.step === 1));
                const isActive =
                  !isDone &&
                  !isFailedHere &&
                  isProcessing &&
                  currentPipelineStep === item.step;

                return (
                  <div
                    key={item.key}
                    className={`px-2.5 py-1.5 rounded border text-xs flex items-center gap-2 ${
                      isDone
                        ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                        : isFailedHere
                          ? 'bg-red-50 border-red-200 text-red-900'
                          : isActive
                            ? 'bg-blue-50 border-blue-200 text-blue-900'
                            : 'bg-slate-50 border-slate-200 text-slate-500'
                    }`}
                  >
                    {isDone ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    ) : isFailedHere ? (
                      <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                    ) : isActive ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
                    ) : (
                      <span className="w-3.5 h-3.5 rounded-full border border-slate-300 shrink-0 inline-block" />
                    )}
                    <span className="truncate">
                      {item.step}. {item.label}
                    </span>
                  </div>
                );
              })}
            </div>

            {isProcessing && (
              <div className="flex items-center gap-2 text-xs text-slate-600">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-700" />
                <span>Processing directly on local backend server...</span>
              </div>
            )}

            {pipelineStage === 'failed' && processingError && (
              <div className="p-4 bg-red-50 border border-red-200 rounded-md flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-sm text-red-800">
                <div className="flex items-start gap-2.5">
                  <AlertCircle className="w-4 h-4 text-red-600 mt-0.5 shrink-0" />
                  <div className="space-y-1">
                    <div className="font-medium">Processing Error</div>
                    <div className="text-xs text-red-700">{processingError}</div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {uploadedRecord && (uploadedRecord.hasExtractedAudio || uploadedRecord.hasOriginalFile) ? (
                    <button
                      type="button"
                      onClick={handleRetryExistingRecord}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Retry Processing
                    </button>
                  ) : selectedFile ? (
                    <button
                      type="button"
                      onClick={handleStartUpload}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Retry Upload
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={resetUploadState}
                    className="px-3 py-1.5 text-xs font-medium text-red-900 bg-white border border-red-300 rounded-md hover:bg-red-100/50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Try Another File
                  </button>
                </div>
              </div>
            )}

            {pipelineStage === 'completed' && uploadedRecord && (
              <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-md flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-5 h-5 text-emerald-700 mt-0.5 shrink-0" />
                  <div>
                    <div className="text-sm font-semibold text-emerald-950">
                      Processing Complete & Saved to SQLite
                    </div>
                    <div className="text-xs text-emerald-800 mt-0.5">
                      Format verified ({uploadedRecord.fileFormat}), 16kHz WAV extracted, speakers diarized, and legal report generated.
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={resetUploadState}
                    className="px-3 py-2 text-xs font-medium text-emerald-900 bg-white border border-emerald-300 rounded-md hover:bg-emerald-100/50 transition-colors whitespace-nowrap cursor-pointer"
                  >
                    Upload Another
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void downloadProtectedFile(
                        `/api/files/${uploadedRecord.id}/report?format=md`,
                        `${uploadedRecord.filename}_legal_report.md`,
                      ).catch((err) => {
                        setProcessingError(err instanceof Error ? err.message : 'Download failed.');
                      });
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-emerald-900 bg-white border border-emerald-300 rounded-md hover:bg-emerald-100/50 transition-colors whitespace-nowrap cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5" />
                    Download Report
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenFile(uploadedRecord.id)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap cursor-pointer"
                  >
                    Open Legal Brief
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
