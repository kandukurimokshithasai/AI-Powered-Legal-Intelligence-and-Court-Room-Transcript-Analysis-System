import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Download,
  FileAudio,
  FileText,
  Loader2,
  RefreshCw,
  Scale,
  Search,
  ShieldAlert,
  Trash2,
  Users,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { JobProgressState, LegalAnalysisRecord, PublicMediaFile } from '../types';
import { authFetch, downloadProtectedFile } from '../utils/authFetch';
import { formatBytes, formatDateShort, formatDateTime, formatDuration } from '../utils/format';

interface FileDetailViewProps {
  fileId: string;
  onBack: () => void;
  onFileUpdated: () => void;
  onDeleteFile: (fileId: string) => Promise<void>;
}

type DetailTab = 'transcript' | 'entities' | 'contradictions' | 'report';

export function FileDetailView({ fileId, onBack, onFileUpdated, onDeleteFile }: FileDetailViewProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [file, setFile] = useState<PublicMediaFile | null>(null);
  const [analysis, setAnalysis] = useState<LegalAnalysisRecord | null>(null);
  const [progress, setProgress] = useState<JobProgressState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<DetailTab>('transcript');
  const [transcriptQuery, setTranscriptQuery] = useState('');
  const [reprocessing, setReprocessing] = useState(false);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [audioBlobUrl, setAudioBlobUrl] = useState<string | null>(null);
  const [audioLoadError, setAudioLoadError] = useState<string | null>(null);

  const fetchDetail = async () => {
    try {
      const res = await authFetch(`/api/files/${fileId}`);
      const data = (await res.json()) as {
        file?: PublicMediaFile;
        analysis?: LegalAnalysisRecord | null;
        progress?: JobProgressState | null;
        error?: string;
      };
      if (!res.ok || !data.file) {
        throw new Error(data.error ?? 'Unable to load recording details.');
      }
      setFile(data.file);
      setAnalysis(data.analysis ?? null);
      setProgress(data.progress ?? null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load recording.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setLoading(true);
    setConfirmDelete(false);
    void fetchDetail();
  }, [fileId]);

  useEffect(() => {
    if (!file?.hasExtractedAudio) {
      setAudioBlobUrl(null);
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    setAudioLoadError(null);

    void (async () => {
      try {
        const res = await authFetch(`/api/files/${file.id}/audio`);
        if (!res.ok) {
          throw new Error(`Audio stream unavailable (HTTP ${res.status}).`);
        }
        const blob = await res.blob();
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setAudioBlobUrl(createdUrl);
      } catch (err) {
        if (!cancelled) {
          setAudioLoadError(err instanceof Error ? err.message : 'Unable to load audio playback.');
        }
      }
    })();

    return () => {
      cancelled = true;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [file?.id, file?.hasExtractedAudio]);

  useEffect(() => {
    if (!file) return;
    const stillRunning =
      file.processingStatus === 'extracting_audio' ||
      file.processingStatus === 'validating' ||
      file.transcriptionStatus === 'pending' ||
      file.transcriptionStatus === 'transcribing' ||
      file.transcriptionStatus === 'analyzing';

    if (!stillRunning) return;

    const timer = window.setInterval(() => {
      void fetchDetail().then(() => onFileUpdated());
    }, 2000);
    return () => window.clearInterval(timer);
  }, [file?.processingStatus, file?.transcriptionStatus, fileId]);

  const seekAudio = (seconds: number) => {
    if (!audioRef.current) return;
    audioRef.current.currentTime = Math.max(0, seconds);
    void audioRef.current.play().catch(() => {});
  };

  const handleReprocess = async () => {
    setReprocessing(true);
    setError(null);
    try {
      const res = await authFetch(`/api/files/${fileId}/reprocess`, { method: 'POST' });
      if (!res.ok) {
        const d = (await res.json()) as { error?: string };
        throw new Error(d.error ?? 'Failed to reprocess recording.');
      }
      await fetchDetail();
      onFileUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reprocess failed.');
    } finally {
      setReprocessing(false);
    }
  };

  const handleDownload = async (key: string, url: string, fallbackName: string) => {
    setDownloadingKey(key);
    setError(null);
    try {
      await downloadProtectedFile(url, fallbackName);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setDownloadingKey(null);
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    setError(null);
    try {
      await onDeleteFile(fileId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete recording.');
      setDeleting(false);
    }
  };

  const filteredSegments = useMemo(() => {
    const segments = analysis?.transcriptSegments ?? [];
    const q = transcriptQuery.trim().toLowerCase();
    if (!q) return segments;
    return segments.filter(
      (s) =>
        s.text.toLowerCase().includes(q) ||
        s.speakerName.toLowerCase().includes(q) ||
        s.speakerRole.toLowerCase().includes(q),
    );
  }, [analysis?.transcriptSegments, transcriptQuery]);

  if (loading && !file) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-8 flex items-center gap-3 text-sm text-slate-600">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading recording & legal analysis...
      </div>
    );
  }

  if (error && !file) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-8 space-y-4">
        <div className="text-sm text-red-700">{error}</div>
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 rounded-md cursor-pointer"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          Back to Dashboard
        </button>
      </div>
    );
  }

  if (!file) return null;

  const isRunning =
    file.processingStatus === 'extracting_audio' ||
    file.transcriptionStatus === 'pending' ||
    file.transcriptionStatus === 'transcribing' ||
    file.transcriptionStatus === 'analyzing';

  return (
    <div className="space-y-6">
      {/* Header Bar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Back to Recordings
          </button>
          <h1 className="text-xl font-semibold text-slate-900 break-words">{file.filename}</h1>
          <div className="text-xs text-slate-500 font-mono tabular-nums">
            {file.caseNumber} · {file.caseTitle} · {file.fileFormat} ({file.mediaType}) ·{' '}
            {formatDuration(file.durationSeconds)} · {formatBytes(file.fileSize)} · Uploaded{' '}
            {formatDateTime(file.uploadDate)} · Retain until {formatDateShort(file.retentionExpiresAt)}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {file.hasOriginalFile && (
            <button
              type="button"
              disabled={downloadingKey === 'original'}
              onClick={() => handleDownload('original', `/api/files/${file.id}/original`, file.filename)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md transition-colors whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Original ({file.fileFormat})
            </button>
          )}
          {file.hasExtractedAudio && (
            <button
              type="button"
              disabled={downloadingKey === 'wav'}
              onClick={() => handleDownload('wav', `/api/files/${file.id}/audio`, `${file.filename}.wav`)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md transition-colors whitespace-nowrap cursor-pointer"
            >
              <FileAudio className="w-3.5 h-3.5" />
              Extracted WAV
            </button>
          )}
          {file.hasReport && (
            <>
              <button
                type="button"
                disabled={downloadingKey === 'md'}
                onClick={() =>
                  handleDownload('md', `/api/files/${file.id}/report?format=md`, `${file.filename}_legal_report.md`)
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap cursor-pointer"
              >
                <FileText className="w-3.5 h-3.5" />
                Export Report (.md)
              </button>
              <button
                type="button"
                disabled={downloadingKey === 'json'}
                onClick={() =>
                  handleDownload('json', `/api/files/${file.id}/report?format=json`, `${file.filename}_legal_report.json`)
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md transition-colors whitespace-nowrap cursor-pointer"
              >
                JSON
              </button>
            </>
          )}
          {confirmDelete ? (
            <div className="inline-flex items-center gap-1.5">
              <button
                type="button"
                disabled={deleting}
                onClick={handleDelete}
                className="px-3 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md whitespace-nowrap cursor-pointer"
              >
                {deleting ? 'Deleting...' : 'Confirm Delete'}
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md whitespace-nowrap cursor-pointer"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-md transition-colors whitespace-nowrap cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Delete
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-md text-xs text-red-800">
          {error}
        </div>
      )}

      {file.formatNotice && (
        <div className="p-3 bg-amber-50 border border-amber-200 rounded-md flex items-start gap-2 text-xs text-amber-900">
          <AlertTriangle className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
          <span>{file.formatNotice}</span>
        </div>
      )}

      {/* Extracted WAV Audio Player */}
      {file.hasExtractedAudio && (
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 mb-2">
            <span className="font-medium text-slate-800">
              Extracted 16kHz PCM WAV Playback
            </span>
            <span>Click any transcript timestamp below to seek audio</span>
          </div>
          {audioLoadError ? (
            <div className="text-xs text-red-700 py-2">{audioLoadError}</div>
          ) : audioBlobUrl ? (
            <audio
              ref={audioRef}
              controls
              preload="metadata"
              src={audioBlobUrl}
              className="w-full h-10"
            />
          ) : (
            <div className="text-xs text-slate-500 py-2 flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Loading authenticated WAV audio stream...
            </div>
          )}
        </div>
      )}

      {/* Active Processing or Error Banner */}
      {isRunning && (
        <div className="bg-white border border-slate-200 rounded-lg p-5 flex items-center gap-3">
          <Loader2 className="w-5 h-5 animate-spin text-slate-700 shrink-0" />
          <div className="text-sm text-slate-700">
            <span className="font-medium text-slate-900">
              Processing in progress{progress?.pipelineStep ? ` (Stage ${progress.pipelineStep}/11)` : ''}:
            </span>{' '}
            {progress?.detail ?? `Status: ${file.transcriptionStatus}`}
          </div>
        </div>
      )}

      {(file.transcriptionStatus === 'failed' || file.processingStatus === 'failed') && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-red-600 mt-0.5 shrink-0" />
            <div>
              <div className="text-sm font-semibold text-red-900">Processing / Transcription Error</div>
              <div className="text-xs text-red-800 mt-1">
                {file.errorMessage ?? 'Unable to complete processing.'}
              </div>
            </div>
          </div>
          {(file.hasExtractedAudio || file.hasOriginalFile) && (
            <button
              type="button"
              disabled={reprocessing}
              onClick={handleReprocess}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${reprocessing ? 'animate-spin' : ''}`} />
              {file.hasExtractedAudio ? 'Retry Transcription & Analysis' : 'Retry Audio Extraction & Analysis'}
            </button>
          )}
        </div>
      )}

      {/* Analysis Tabs */}
      {analysis && (
        <div className="bg-white border border-slate-200 rounded-lg">
          <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md overflow-x-auto max-w-full">
              {(
                [
                  {
                    id: 'transcript',
                    label: `Transcript & Speakers (${analysis.transcriptSegments.length})`,
                  },
                  {
                    id: 'entities',
                    label: `Entities & Evidence (${analysis.legalEntities.length + analysis.evidenceReferences.length})`,
                  },
                  {
                    id: 'contradictions',
                    label: `Contradictions & Risks (${analysis.contradictions.length + analysis.riskIndicators.length})`,
                  },
                  { id: 'report', label: 'Case Summary & Report' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    activeTab === tab.id
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {activeTab === 'transcript' && (
              <div className="relative min-w-[220px]">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={transcriptQuery}
                  onChange={(e) => setTranscriptQuery(e.target.value)}
                  placeholder="Filter transcript..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
                />
              </div>
            )}
          </div>

          <div className="p-4 sm:p-6">
            {/* TAB 1: Transcript & Speakers */}
            {activeTab === 'transcript' && (
              <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
                <div className="lg:col-span-1 space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
                    <Users className="w-4 h-4 text-slate-500" />
                    Identified Speakers ({analysis.speakers.length})
                  </div>
                  <div className="space-y-2">
                    {analysis.speakers.length === 0 ? (
                      <div className="text-xs text-slate-500">No speakers diarized.</div>
                    ) : (
                      analysis.speakers.map((sp) => (
                        <div
                          key={sp.speakerId}
                          className="p-3 bg-slate-50 border border-slate-200 rounded-md"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="text-xs font-semibold text-slate-900">{sp.label}</div>
                            {sp.confidence === 'uncertain' && (
                              <span className="text-[11px] font-medium text-amber-800 bg-amber-100 px-1.5 py-0.5 rounded">
                                Uncertain
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-slate-600 mt-0.5">
                            {sp.inferredRole} · <span className="font-mono tabular-nums">{sp.speakingTurns}</span> turns
                          </div>
                          {sp.notes && <div className="text-xs text-slate-500 mt-1">{sp.notes}</div>}
                        </div>
                      ))
                    )}
                  </div>
                </div>

                <div className="lg:col-span-3 space-y-3">
                  {filteredSegments.length === 0 ? (
                    <div className="text-sm text-slate-500 py-8 text-center">
                      {analysis.rawTranscript || 'No transcript segments available.'}
                    </div>
                  ) : (
                    filteredSegments.map((seg) => (
                      <div
                        key={seg.id}
                        className="p-3.5 border border-slate-200 rounded-md hover:border-slate-300 transition-colors"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                          <div className="text-xs font-semibold text-slate-900 flex flex-wrap items-center gap-1.5">
                            <span>{seg.speakerName}</span>
                            <span className="font-normal text-slate-500">· {seg.speakerRole}</span>
                            {seg.speakerConfidence === 'uncertain' && (
                              <span className="text-[11px] font-medium text-amber-800 bg-amber-100 px-1.5 py-0.5 rounded">
                                Uncertain speaker
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => seekAudio(seg.startSeconds)}
                            className="font-mono tabular-nums text-xs text-blue-800 hover:underline cursor-pointer"
                            title="Seek audio to this timestamp"
                          >
                            {seg.startTime} – {seg.endTime}
                          </button>
                        </div>
                        <p className="text-sm text-slate-800 leading-relaxed">{seg.text}</p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {/* TAB 2: Legal Entities & Evidence References */}
            {activeTab === 'entities' && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="space-y-3">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Legal Entities Extracted ({analysis.legalEntities.length})
                  </h3>
                  {analysis.legalEntities.length === 0 ? (
                    <p className="text-xs text-slate-500">No legal entities extracted.</p>
                  ) : (
                    <div className="divide-y divide-slate-200 border border-slate-200 rounded-md">
                      {analysis.legalEntities.map((entity, idx) => (
                        <div key={`${entity.name}-${idx}`} className="p-3.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-medium text-slate-900">{entity.name}</span>
                            <span className="text-xs font-mono text-slate-500">
                              {entity.category} · {entity.firstMentionTime}
                            </span>
                          </div>
                          <p className="text-xs text-slate-600 mt-1">{entity.context}</p>
                          {entity.supportingQuote && (
                            <p className="text-xs text-slate-500 italic mt-1">
                              "{entity.supportingQuote}"
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-3">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Evidence References ({analysis.evidenceReferences.length})
                  </h3>
                  {analysis.evidenceReferences.length === 0 ? (
                    <p className="text-xs text-slate-500">No evidence references detected.</p>
                  ) : (
                    <div className="divide-y divide-slate-200 border border-slate-200 rounded-md">
                      {analysis.evidenceReferences.map((ev, idx) => (
                        <div key={`${ev.title}-${idx}`} className="p-3.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-medium text-slate-900">{ev.title}</span>
                            <span className="text-xs font-mono text-slate-500">
                              {ev.referenceType} · {ev.timestamp}
                            </span>
                          </div>
                          <p className="text-xs text-slate-600 mt-1">{ev.description}</p>
                          {ev.supportingQuote && (
                            <p className="text-xs text-slate-500 italic mt-1">
                              "{ev.supportingQuote}"
                            </p>
                          )}
                          <div className="text-xs text-slate-500 mt-1">Referenced by {ev.speaker}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 3: Statement Contradictions & Risk Indicators */}
            {activeTab === 'contradictions' && (
              <div className="space-y-8">
                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                    <Scale className="w-4 h-4 text-amber-700" />
                    Statement Contradiction Analysis ({analysis.contradictions.length})
                  </div>
                  {analysis.contradictions.length === 0 ? (
                    <div className="p-4 border border-slate-200 rounded-md text-xs text-slate-600 flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 text-emerald-700" />
                      No material statement contradictions identified in this recording.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {analysis.contradictions.map((c) => (
                        <div key={c.id} className="border border-slate-200 rounded-md p-4 space-y-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-semibold text-slate-900">{c.topic}</span>
                            <span
                              className={`text-xs font-medium uppercase ${
                                c.severity === 'high'
                                  ? 'text-red-700'
                                  : c.severity === 'medium'
                                    ? 'text-amber-700'
                                    : 'text-slate-600'
                              }`}
                            >
                              {c.severity} severity
                            </span>
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                            <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                              <div className="font-medium text-slate-800 mb-1">
                                Statement A · {c.speakerA} ({c.timestampA})
                              </div>
                              <p className="text-slate-700">"{c.statementA}"</p>
                            </div>
                            <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                              <div className="font-medium text-slate-800 mb-1">
                                Statement B · {c.speakerB} ({c.timestampB})
                              </div>
                              <p className="text-slate-700">"{c.statementB}"</p>
                            </div>
                          </div>
                          <p className="text-xs text-slate-700">{c.analysis}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                    <ShieldAlert className="w-4 h-4 text-red-700" />
                    Legal Risk Indicators ({analysis.riskIndicators.length})
                  </div>
                  {analysis.riskIndicators.length === 0 ? (
                    <div className="p-4 border border-slate-200 rounded-md text-xs text-slate-600">
                      No elevated legal risk indicators detected.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-200 border border-slate-200 rounded-md">
                      {analysis.riskIndicators.map((risk) => (
                        <div key={risk.id} className="p-4 space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-semibold text-slate-900">{risk.title}</span>
                            <span
                              className={`text-xs font-medium uppercase ${
                                risk.severity === 'critical' || risk.severity === 'high'
                                  ? 'text-red-700'
                                  : risk.severity === 'medium'
                                    ? 'text-amber-700'
                                    : 'text-slate-600'
                              }`}
                            >
                              {risk.severity} · {risk.category} · {risk.timestamp}
                            </span>
                          </div>
                          <p className="text-xs text-slate-700">{risk.description}</p>
                          <p className="text-xs text-slate-600">
                            <span className="font-medium text-slate-800">Counsel Action:</span>{' '}
                            {risk.recommendation}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 4: Case Summary & Structured Legal Report */}
            {activeTab === 'report' && (
              <div className="space-y-6 max-w-3xl">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">Executive Case Summary</h3>
                  <p className="mt-2 text-sm text-slate-700 leading-relaxed whitespace-pre-line">
                    {analysis.caseSummary}
                  </p>
                </div>

                {analysis.structuredReport && (
                  <div className="space-y-5 pt-4 border-t border-slate-200">
                    <div className="text-xs font-mono text-slate-500">
                      Report ID: {analysis.structuredReport.reportId} · Generated{' '}
                      {formatDateTime(analysis.structuredReport.generatedAt)}
                    </div>

                    <div>
                      <h4 className="text-sm font-semibold text-slate-900">Executive Overview</h4>
                      <p className="mt-1 text-sm text-slate-700 leading-relaxed">
                        {analysis.structuredReport.executiveOverview}
                      </p>
                    </div>

                    <div>
                      <h4 className="text-sm font-semibold text-slate-900">Procedural Posture</h4>
                      <p className="mt-1 text-sm text-slate-700 leading-relaxed">
                        {analysis.structuredReport.proceduralPosture}
                      </p>
                    </div>

                    <div>
                      <h4 className="text-sm font-semibold text-slate-900">Key Admissions & Findings</h4>
                      <ul className="mt-2 list-disc list-inside space-y-1 text-sm text-slate-700">
                        {analysis.structuredReport.keyAdmissionsAndFindings.map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>

                    <div>
                      <h4 className="text-sm font-semibold text-slate-900">Credibility Assessment</h4>
                      <p className="mt-1 text-sm text-slate-700 leading-relaxed">
                        {analysis.structuredReport.credibilityAssessment}
                      </p>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-2">
                      <div>
                        <h4 className="text-sm font-semibold text-slate-900">Evidentiary Checklist</h4>
                        <ul className="mt-2 list-disc list-inside space-y-1 text-xs text-slate-700">
                          {analysis.structuredReport.evidentiaryChecklist.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>
                      <div>
                        <h4 className="text-sm font-semibold text-slate-900">Recommended Next Steps</h4>
                        <ul className="mt-2 list-disc list-inside space-y-1 text-xs text-slate-700">
                          {analysis.structuredReport.recommendedNextSteps.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
