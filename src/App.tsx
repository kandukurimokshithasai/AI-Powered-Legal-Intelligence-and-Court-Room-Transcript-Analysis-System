import {
  AlertCircle,
  Briefcase,
  HardDrive,
  LayoutDashboard,
  Loader2,
  LogOut,
  Menu,
  Scale,
  Upload,
  UserCheck,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { AuthView } from './components/AuthView';
import { CasesView } from './components/CasesView';
import { DashboardView } from './components/DashboardView';
import { FileDetailView } from './components/FileDetailView';
import { UploadView } from './components/UploadView';
import type { AuthUser, CaseRecord, DashboardStats, PublicMediaFile } from './types';
import { authFetch, setAuthToken, setOnUnauthorized } from './utils/authFetch';
import { formatBytes } from './utils/format';

type ActiveRoute =
  | { view: 'dashboard' }
  | { view: 'upload' }
  | { view: 'cases' }
  | { view: 'detail'; fileId: string };

export default function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [hasUsers, setHasUsers] = useState(true);
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);

  const [route, setRoute] = useState<ActiveRoute>({ view: 'dashboard' });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [files, setFiles] = useState<PublicMediaFile[]>([]);
  const [cases, setCases] = useState<CaseRecord[]>([]);
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [selectedCaseId, setSelectedCaseId] = useState<string>('all');
  const [loading, setLoading] = useState(true);
  const [geminiConfigured, setGeminiConfigured] = useState(true);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);

  const clearSignedInState = useCallback(() => {
    setAuthToken(null);
    setCurrentUser(null);
    setFiles([]);
    setCases([]);
    setStats(null);
    setSelectedCaseId('all');
    setRoute({ view: 'dashboard' });
    setWorkspaceError(null);
  }, []);

  useEffect(() => {
    setOnUnauthorized(() => {
      clearSignedInState();
    });
    return () => setOnUnauthorized(null);
  }, [clearSignedInState]);

  const checkSessionStatus = useCallback(async () => {
    try {
      const [statusRes, healthRes] = await Promise.all([
        authFetch('/api/auth/status'),
        authFetch('/api/health'),
      ]);
      if (healthRes.ok) {
        const h = (await healthRes.json()) as { geminiConfigured?: boolean; hasUsers?: boolean };
        setGeminiConfigured(Boolean(h.geminiConfigured));
        if (typeof h.hasUsers === 'boolean') {
          setHasUsers(h.hasUsers);
        }
      }
      if (statusRes.ok) {
        const s = (await statusRes.json()) as {
          authenticated?: boolean;
          user?: AuthUser | null;
          hasUsers?: boolean;
        };
        if (typeof s.hasUsers === 'boolean') {
          setHasUsers(s.hasUsers);
        }
        if (s.authenticated && s.user) {
          setCurrentUser(s.user);
        } else {
          setCurrentUser(null);
        }
      }
    } catch {
      setWorkspaceError('Unable to reach the backend server.');
    } finally {
      setAuthChecked(true);
    }
  }, []);

  useEffect(() => {
    void checkSessionStatus();
  }, [checkSessionStatus]);

  const loadWorkspaceData = useCallback(async () => {
    if (!currentUser) {
      setLoading(false);
      return;
    }

    try {
      const [filesRes, casesRes, statsRes, healthRes] = await Promise.all([
        authFetch('/api/files'),
        authFetch('/api/cases'),
        authFetch('/api/stats'),
        authFetch('/api/health'),
      ]);

      if (filesRes.ok) {
        const d = (await filesRes.json()) as { files: PublicMediaFile[] };
        setFiles(d.files);
      }
      if (casesRes.ok) {
        const d = (await casesRes.json()) as { cases: CaseRecord[] };
        setCases(d.cases);
      }
      if (statsRes.ok) {
        const d = (await statsRes.json()) as DashboardStats;
        setStats(d);
      }
      if (healthRes.ok) {
        const d = (await healthRes.json()) as { geminiConfigured?: boolean };
        setGeminiConfigured(Boolean(d.geminiConfigured));
      }
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Failed to refresh workspace data.');
    } finally {
      setLoading(false);
    }
  }, [currentUser]);

  useEffect(() => {
    if (currentUser) {
      setLoading(true);
      void loadWorkspaceData();
    }
  }, [currentUser, loadWorkspaceData]);

  useEffect(() => {
    if (!currentUser) return;
    const hasActiveJobs = files.some(
      (f) =>
        f.processingStatus === 'uploaded' ||
        f.processingStatus === 'validating' ||
        f.processingStatus === 'extracting_audio' ||
        f.transcriptionStatus === 'pending' ||
        f.transcriptionStatus === 'transcribing' ||
        f.transcriptionStatus === 'analyzing',
    );
    if (!hasActiveJobs) return;
    const timer = window.setInterval(() => {
      void loadWorkspaceData();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [currentUser, files, loadWorkspaceData]);

  const handleAuthenticated = (user: AuthUser, token: string) => {
    setAuthToken(token);
    setHasUsers(true);
    setCurrentUser(user);
    setWorkspaceError(null);
  };

  const handleSignOut = async () => {
    try {
      await authFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear local session state regardless of network hiccup
    } finally {
      clearSignedInState();
      void checkSessionStatus();
    }
  };

  const handleDeleteFile = async (fileId: string) => {
    setWorkspaceError(null);
    const res = await authFetch(`/api/files/${fileId}`, { method: 'DELETE' });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      const msg = data.error ?? 'Failed to delete recording.';
      setWorkspaceError(msg);
      throw new Error(msg);
    }
    if (route.view === 'detail' && route.fileId === fileId) {
      setRoute({ view: 'dashboard' });
    }
    await loadWorkspaceData();
  };

  const handleReprocessFile = async (fileId: string) => {
    setWorkspaceError(null);
    const res = await authFetch(`/api/files/${fileId}/reprocess`, { method: 'POST' });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      const msg = data.error ?? 'Failed to reprocess recording.';
      setWorkspaceError(msg);
      throw new Error(msg);
    }
    await loadWorkspaceData();
  };

  const handleDeleteCase = async (caseId: string) => {
    setWorkspaceError(null);
    const res = await authFetch(`/api/cases/${caseId}`, { method: 'DELETE' });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      const msg = data.error ?? 'Failed to delete case dossier.';
      setWorkspaceError(msg);
      throw new Error(msg);
    }
    if (selectedCaseId === caseId) {
      setSelectedCaseId('all');
    }
    await loadWorkspaceData();
  };

  const navigateTo = (nextRoute: ActiveRoute) => {
    setRoute(nextRoute);
    setMobileNavOpen(false);
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="flex items-center gap-2.5 text-sm text-slate-600">
          <Loader2 className="w-4 h-4 animate-spin text-slate-800" />
          Verifying secure workspace session...
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return <AuthView hasUsers={hasUsers} onAuthenticated={handleAuthenticated} />;
  }

  const breadcrumbLabel =
    route.view === 'dashboard'
      ? 'Recordings & Briefs'
      : route.view === 'upload'
        ? 'Upload & Process Media'
        : route.view === 'cases'
          ? 'Case Dossiers'
          : 'Legal Insight Brief';

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      {/* Mobile Sidebar Backdrop */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-30 bg-slate-900/50 md:hidden"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Sidebar Navigation (240px on desktop, slide-over drawer on mobile) */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 w-64 md:w-60 md:static shrink-0 bg-slate-900 text-slate-100 flex flex-col justify-between border-r border-slate-800 transition-transform duration-200 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0'
        }`}
      >
        <div>
          <div className="px-5 py-5 border-b border-slate-800 flex items-center justify-between gap-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <Scale className="w-5 h-5 text-slate-200 shrink-0" />
              <span className="font-display text-sm font-semibold tracking-tight truncate">
                Legal Insight Transcriber
              </span>
            </div>
            <button
              type="button"
              onClick={() => setMobileNavOpen(false)}
              className="md:hidden p-1 text-slate-400 hover:text-white rounded cursor-pointer"
              aria-label="Close navigation menu"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <nav className="p-3 space-y-1">
            <button
              type="button"
              onClick={() => navigateTo({ view: 'dashboard' })}
              className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium rounded-md transition-colors cursor-pointer ${
                route.view === 'dashboard' || route.view === 'detail'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-300 hover:bg-slate-800/60 hover:text-white'
              }`}
            >
              <LayoutDashboard className="w-4 h-4 shrink-0" />
              Dashboard
            </button>

            <button
              type="button"
              onClick={() => navigateTo({ view: 'upload' })}
              className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium rounded-md transition-colors cursor-pointer ${
                route.view === 'upload'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-300 hover:bg-slate-800/60 hover:text-white'
              }`}
            >
              <Upload className="w-4 h-4 shrink-0" />
              Upload & Process
            </button>

            <button
              type="button"
              onClick={() => navigateTo({ view: 'cases' })}
              className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm font-medium rounded-md transition-colors cursor-pointer ${
                route.view === 'cases'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-300 hover:bg-slate-800/60 hover:text-white'
              }`}
            >
              <Briefcase className="w-4 h-4 shrink-0" />
              Case Dossiers
            </button>
          </nav>
        </div>

        {/* Account & Storage Summary */}
        <div className="border-t border-slate-800">
          <div className="p-4 text-xs text-slate-400 space-y-1.5 border-b border-slate-800">
            <div className="flex items-center gap-2 text-slate-200 font-medium">
              <HardDrive className="w-3.5 h-3.5 shrink-0" />
              Local Server Storage
            </div>
            <div className="font-mono tabular-nums">
              {formatBytes(stats?.totalStorageBytes ?? 0)} stored · {stats?.maxFileSizeMb ?? 100} MB max
            </div>
            <div>SQLite + FFmpeg WAV pipeline</div>
          </div>

          <div className="p-4 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium text-slate-100 truncate">
                <UserCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span className="truncate">{currentUser.fullName}</span>
              </div>
              <div className="text-[11px] text-slate-400 truncate mt-0.5">{currentUser.email}</div>
            </div>
            <button
              type="button"
              onClick={handleSignOut}
              title="Sign Out"
              className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded transition-colors shrink-0 cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-14 bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="md:hidden p-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-md cursor-pointer"
              aria-label="Open navigation menu"
            >
              <Menu className="w-5 h-5" />
            </button>

            <div className="text-sm text-slate-500 whitespace-nowrap truncate">
              <span className="hidden sm:inline">Workspace</span>
              <span className="hidden sm:inline mx-2 text-slate-300">/</span>
              <span className="font-medium text-slate-900">{breadcrumbLabel}</span>
            </div>
          </div>

          <div className="shrink-0">
            <button
              type="button"
              onClick={() => navigateTo({ view: 'upload' })}
              className="inline-flex items-center gap-1.5 px-3 sm:px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              New Recording
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 max-w-7xl w-full mx-auto">
          {!geminiConfigured && (
            <div className="mb-6 p-4 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900">
              <span className="font-semibold">GEMINI_API_KEY not configured:</span> Local file storage,
              FFmpeg audio extraction, and SQLite indexing are active. Set{' '}
              <code className="font-mono bg-amber-100 px-1 py-0.5 rounded">GEMINI_API_KEY</code> in your
              environment secrets to enable live speech-to-text transcription and legal report generation.
            </div>
          )}

          {workspaceError && (
            <div className="mb-6 p-3.5 bg-red-50 border border-red-200 rounded-lg flex items-center justify-between gap-3 text-xs text-red-800">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                <span>{workspaceError}</span>
              </div>
              <button
                type="button"
                onClick={() => setWorkspaceError(null)}
                className="p-1 text-red-600 hover:text-red-900 rounded cursor-pointer"
                aria-label="Dismiss error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {route.view === 'dashboard' && (
            <DashboardView
              files={files}
              cases={cases}
              stats={stats}
              loading={loading}
              selectedCaseId={selectedCaseId}
              onSelectCaseId={setSelectedCaseId}
              onOpenFile={(fileId) => navigateTo({ view: 'detail', fileId })}
              onNavigateUpload={() => navigateTo({ view: 'upload' })}
              onDeleteFile={handleDeleteFile}
              onReprocessFile={handleReprocessFile}
            />
          )}

          {route.view === 'upload' && (
            <UploadView
              cases={cases}
              maxFileSizeMb={stats?.maxFileSizeMb ?? 100}
              retentionDays={stats?.retentionDays ?? 90}
              defaultCaseId={selectedCaseId}
              onCaseCreated={(created) => {
                setCases((prev) => [created, ...prev]);
                void loadWorkspaceData();
              }}
              onUploadCompleted={() => {
                void loadWorkspaceData();
              }}
              onOpenFile={(fileId) => navigateTo({ view: 'detail', fileId })}
            />
          )}

          {route.view === 'cases' && (
            <CasesView
              cases={cases}
              onCaseCreated={(created) => {
                setCases((prev) => [created, ...prev]);
                void loadWorkspaceData();
              }}
              onDeleteCase={handleDeleteCase}
              onSelectCaseForDashboard={(caseId) => {
                setSelectedCaseId(caseId);
                navigateTo({ view: 'dashboard' });
              }}
            />
          )}

          {route.view === 'detail' && (
            <FileDetailView
              fileId={route.fileId}
              onBack={() => navigateTo({ view: 'dashboard' })}
              onFileUpdated={() => {
                void loadWorkspaceData();
              }}
              onDeleteFile={handleDeleteFile}
            />
          )}
        </main>
      </div>
    </div>
  );
}
