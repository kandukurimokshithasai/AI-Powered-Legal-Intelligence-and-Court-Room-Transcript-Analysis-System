import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileAudio,
  FileText,
  FileVideo,
  FolderOpen,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { CaseRecord, DashboardStats, PublicMediaFile } from '../types';
import { downloadProtectedFile } from '../utils/authFetch';
import { formatBytes, formatDateShort, formatDuration } from '../utils/format';

interface DashboardViewProps {
  files: PublicMediaFile[];
  cases: CaseRecord[];
  stats: DashboardStats | null;
  loading: boolean;
  selectedCaseId: string;
  onSelectCaseId: (caseId: string) => void;
  onOpenFile: (fileId: string) => void;
  onNavigateUpload: () => void;
  onDeleteFile: (fileId: string) => Promise<void>;
  onReprocessFile: (fileId: string) => Promise<void>;
}

type MediaFilter = 'all' | 'audio' | 'video' | 'completed' | 'failed';

export function DashboardView({
  files,
  cases,
  stats,
  loading,
  selectedCaseId,
  onSelectCaseId,
  onOpenFile,
  onNavigateUpload,
  onDeleteFile,
  onReprocessFile,
}: DashboardViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return files.filter((f) => {
      if (selectedCaseId !== 'all' && f.caseId !== selectedCaseId) return false;
      if (mediaFilter === 'audio' && f.mediaType !== 'audio') return false;
      if (mediaFilter === 'video' && f.mediaType !== 'video') return false;
      if (mediaFilter === 'completed' && f.transcriptionStatus !== 'completed') return false;
      if (
        mediaFilter === 'failed' &&
        f.transcriptionStatus !== 'failed' &&
        f.processingStatus !== 'failed'
      ) {
        return false;
      }
      if (!q) return true;
      return (
        f.filename.toLowerCase().includes(q) ||
        (f.caseNumber ?? '').toLowerCase().includes(q) ||
        (f.caseTitle ?? '').toLowerCase().includes(q) ||
        f.fileFormat.toLowerCase().includes(q)
      );
    });
  }, [files, selectedCaseId, mediaFilter, searchQuery]);

  const handleConfirmDelete = async (e: React.MouseEvent, fileId: string) => {
    e.stopPropagation();
    setActionError(null);
    setBusyId(fileId);
    try {
      await onDeleteFile(fileId);
      setConfirmDeleteId(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to delete recording.');
    } finally {
      setBusyId(null);
    }
  };

  const handleReprocess = async (e: React.MouseEvent, fileId: string) => {
    e.stopPropagation();
    setActionError(null);
    setBusyId(fileId);
    try {
      await onReprocessFile(fileId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to retry processing.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDownloadReport = async (e: React.MouseEvent, file: PublicMediaFile) => {
    e.stopPropagation();
    setActionError(null);
    setBusyId(file.id);
    try {
      await downloadProtectedFile(
        `/api/files/${file.id}/report?format=md`,
        `${file.filename}_legal_report.md`,
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to download report.');
    } finally {
      setBusyId(null);
    }
  };

  const renderStatus = (file: PublicMediaFile) => {
    if (file.transcriptionStatus === 'completed') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          Completed
        </span>
      );
    }
    if (file.processingStatus === 'failed' || file.transcriptionStatus === 'failed') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700" title={file.errorMessage ?? ''}>
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          Failed
        </span>
      );
    }
    if (file.processingStatus === 'extracting_audio' || file.processingStatus === 'validating') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700">
          <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
          Extracting WAV
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700">
        <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
        {file.transcriptionStatus === 'analyzing' ? 'Analyzing Legal Insights' : 'Transcribing'}
      </span>
    );
  };

  return (
    <div className="space-y-6">
      {/* 4-Column Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">Total Recordings</div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
              {stats?.totalFiles ?? files.length}
            </span>
            <span className="text-xs text-slate-500 font-mono tabular-nums">
              {formatBytes(stats?.totalStorageBytes ?? 0)}
            </span>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">Completed Legal Briefs</div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
              {stats?.completedFiles ?? 0}
            </span>
            <span className="text-xs text-slate-500">
              Local WAV + Reports
            </span>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">Detected Contradictions</div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-semibold text-amber-700 font-mono tabular-nums">
              {stats?.totalContradictions ?? 0}
            </span>
            <span className="text-xs text-slate-500 font-mono tabular-nums">
              {stats?.totalRiskIndicators ?? 0} risk flags
            </span>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="text-xs font-medium text-slate-500">Active Case Dossiers</div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-semibold text-slate-900 font-mono tabular-nums">
              {stats?.totalCases ?? cases.length}
            </span>
            <span className="text-xs text-slate-500 font-mono tabular-nums">
              {stats?.retentionDays ?? 90}d retention
            </span>
          </div>
        </div>
      </div>

      {actionError && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-md text-xs text-red-800">
          {actionError}
        </div>
      )}

      {/* Filter & Search Toolbar */}
      <div className="bg-white border border-slate-200 rounded-lg">
        <div className="p-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-[220px] flex-1 sm:flex-initial">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search recordings, case numbers, formats..."
                className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15 focus:border-slate-400"
              />
            </div>

            <select
              value={selectedCaseId}
              onChange={(e) => onSelectCaseId(e.target.value)}
              aria-label="Filter by case"
              className="px-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-md text-slate-700 focus:outline-none focus:ring-2 focus:ring-slate-900/15 max-w-full"
            >
              <option value="all">All Cases ({cases.length})</option>
              {cases.map((c) => (
                <option key={c.caseId} value={c.caseId}>
                  {c.caseNumber} — {c.title}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md self-start lg:self-auto overflow-x-auto max-w-full">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'audio', label: 'Audio' },
                { id: 'video', label: 'Video' },
                { id: 'completed', label: 'Completed' },
                { id: 'failed', label: 'Failed' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setMediaFilter(tab.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  mediaFilter === tab.id
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Data Table */}
        {loading && files.length === 0 ? (
          <div className="p-8 space-y-3">
            {[1, 2, 3].map((row) => (
              <div key={row} className="h-10 bg-slate-100 rounded animate-pulse" />
            ))}
          </div>
        ) : filteredFiles.length === 0 ? (
          <div className="px-6 py-14 text-center max-w-md mx-auto">
            <div className="w-11 h-11 rounded-lg bg-slate-100 text-slate-600 flex items-center justify-center mx-auto">
              <FolderOpen className="w-5 h-5" />
            </div>
            <h3 className="mt-4 text-base font-semibold text-slate-900">
              {files.length === 0 ? 'No recordings uploaded yet' : 'No recordings match your filter'}
            </h3>
            <p className="mt-1.5 text-sm text-slate-600 leading-relaxed">
              {files.length === 0
                ? 'Upload an audio or video deposition, hearing, or client interview to extract WAV audio, transcribe speech, identify speakers, and generate a legal report.'
                : 'Clear your search query or switch the active case filter to see stored recordings.'}
            </p>
            <button
              type="button"
              onClick={onNavigateUpload}
              className="mt-5 inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <Upload className="w-4 h-4" />
              Upload Audio or Video
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Recording & Case</th>
                  <th className="py-3 px-4">Format</th>
                  <th className="py-3 px-4 text-right">Duration</th>
                  <th className="py-3 px-4 text-right">Size</th>
                  <th className="py-3 px-4">Uploaded</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Findings</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-sm">
                {filteredFiles.map((file) => (
                  <tr
                    key={file.id}
                    onClick={() => onOpenFile(file.id)}
                    className="hover:bg-slate-50 transition-colors cursor-pointer"
                  >
                    <td className="py-3 px-4 max-w-[300px]">
                      <div className="flex items-start gap-2.5">
                        <div className="mt-0.5 text-slate-500 shrink-0">
                          {file.mediaType === 'video' ? (
                            <FileVideo className="w-4 h-4" />
                          ) : (
                            <FileAudio className="w-4 h-4" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="font-medium text-slate-900 truncate" title={file.filename}>
                            {file.filename}
                          </div>
                          <div className="text-xs text-slate-500 truncate">
                            {file.caseNumber} · {file.caseTitle}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="py-3 px-4 text-xs font-mono text-slate-700 whitespace-nowrap">
                      {file.fileFormat} · {file.mediaType === 'video' ? 'Video→WAV' : 'Audio→WAV'}
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-slate-700 whitespace-nowrap">
                      <span className="inline-flex items-center gap-1">
                        <Clock className="w-3 h-3 text-slate-400" />
                        {formatDuration(file.durationSeconds)}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-xs text-slate-700 whitespace-nowrap">
                      {formatBytes(file.fileSize)}
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-600 whitespace-nowrap">
                      {formatDateShort(file.uploadDate)}
                    </td>
                    <td className="py-3 px-4 whitespace-nowrap">{renderStatus(file)}</td>
                    <td className="py-3 px-4 text-right text-xs font-mono tabular-nums text-slate-600 whitespace-nowrap">
                      {file.transcriptionStatus === 'completed' ? (
                        <span>
                          {file.speakerCount} spk · {file.contradictionCount} con · {file.riskCount} risk
                        </span>
                      ) : (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        {file.hasReport && (
                          <button
                            type="button"
                            disabled={busyId === file.id}
                            onClick={(e) => handleDownloadReport(e, file)}
                            className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded transition-colors cursor-pointer"
                            title="Download Markdown Legal Report"
                          >
                            <FileText className="w-4 h-4" />
                          </button>
                        )}
                        {(file.hasExtractedAudio || file.hasOriginalFile) &&
                          (file.transcriptionStatus === 'failed' || file.processingStatus === 'failed') && (
                          <button
                            type="button"
                            disabled={busyId === file.id}
                            onClick={(e) => handleReprocess(e, file.id)}
                            className="p-1.5 text-amber-700 hover:text-amber-900 hover:bg-amber-50 rounded transition-colors cursor-pointer"
                            title="Retry Processing & Legal Analysis"
                          >
                            <RefreshCw className={`w-4 h-4 ${busyId === file.id ? 'animate-spin' : ''}`} />
                          </button>
                        )}
                        {confirmDeleteId === file.id ? (
                          <div className="inline-flex items-center gap-1 ml-1">
                            <button
                              type="button"
                              disabled={busyId === file.id}
                              onClick={(e) => handleConfirmDelete(e, file.id)}
                              className="px-2 py-1 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded cursor-pointer"
                            >
                              {busyId === file.id ? '...' : 'Confirm'}
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirmDeleteId(null);
                              }}
                              className="px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 rounded cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={busyId === file.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              setConfirmDeleteId(file.id);
                            }}
                            className="p-1.5 text-slate-400 hover:text-red-700 hover:bg-red-50 rounded transition-colors cursor-pointer"
                            title="Delete recording and local files"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
