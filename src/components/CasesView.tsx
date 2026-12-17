import { Briefcase, FolderPlus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { CaseRecord } from '../types';
import { authFetch } from '../utils/authFetch';
import { formatDateShort } from '../utils/format';

interface CasesViewProps {
  cases: CaseRecord[];
  onCaseCreated: (created: CaseRecord) => void;
  onDeleteCase: (caseId: string) => Promise<void>;
  onSelectCaseForDashboard: (caseId: string) => void;
}

export function CasesView({
  cases,
  onCaseCreated,
  onDeleteCase,
  onSelectCaseForDashboard,
}: CasesViewProps) {
  const [showForm, setShowForm] = useState(false);
  const [caseNumber, setCaseNumber] = useState('');
  const [title, setTitle] = useState('');
  const [clientName, setClientName] = useState('');
  const [opposingParty, setOpposingParty] = useState('');
  const [matterType, setMatterType] = useState('Civil Litigation');
  const [jurisdiction, setJurisdiction] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await authFetch('/api/cases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          caseNumber,
          title,
          clientName,
          opposingParty,
          matterType,
          jurisdiction,
          notes,
        }),
      });
      const data = (await res.json()) as { caseRecord?: CaseRecord; error?: string };
      if (!res.ok || !data.caseRecord) {
        throw new Error(data.error ?? 'Failed to create case.');
      }
      onCaseCreated(data.caseRecord);
      setCaseNumber('');
      setTitle('');
      setClientName('');
      setOpposingParty('');
      setJurisdiction('');
      setNotes('');
      setShowForm(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create case.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDeleteCase = async (e: React.MouseEvent, caseId: string) => {
    e.stopPropagation();
    setError(null);
    setDeletingId(caseId);
    try {
      await onDeleteCase(caseId);
      setConfirmDeleteId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete case dossier.');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Case Dossiers</h2>
          <p className="text-sm text-slate-500">
            SQLite-backed matter records linking original media, extracted WAV tracks, and structured legal reports.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowForm((prev) => !prev)}
          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer self-start sm:self-auto"
        >
          <FolderPlus className="w-4 h-4" />
          {showForm ? 'Close Form' : 'New Case Dossier'}
        </button>
      </div>

      {error && !showForm && (
        <div className="p-3 bg-red-50 border border-red-200 rounded text-xs text-red-800">
          {error}
        </div>
      )}

      {showForm && (
        <form
          onSubmit={handleSubmit}
          className="bg-white border border-slate-200 rounded-lg p-6 space-y-4"
        >
          <h3 className="text-base font-semibold text-slate-900">Create Case Dossier</h3>
          {error && (
            <div className="p-3 bg-red-50 border border-red-200 rounded text-xs text-red-800">
              {error}
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Case Number *</label>
              <input
                type="text"
                required
                value={caseNumber}
                onChange={(e) => setCaseNumber(e.target.value)}
                placeholder="e.g. CV-2026-884"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Matter Title *</label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Halcyon Biotech Licensing Dispute"
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Client Name</label>
              <input
                type="text"
                value={clientName}
                onChange={(e) => setClientName(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Opposing Party</label>
              <input
                type="text"
                value={opposingParty}
                onChange={(e) => setOpposingParty(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Matter Type</label>
              <select
                value={matterType}
                onChange={(e) => setMatterType(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
              >
                <option value="Civil Litigation">Civil Litigation</option>
                <option value="Criminal Defense">Criminal Defense</option>
                <option value="Corporate / M&A">Corporate / M&A</option>
                <option value="Employment & Labor">Employment & Labor</option>
                <option value="Regulatory Investigation">Regulatory Investigation</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Jurisdiction</label>
              <input
                type="text"
                value={jurisdiction}
                onChange={(e) => setJurisdiction(e.target.value)}
                placeholder="e.g. S.D.N.Y."
                className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Case Notes</label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900/15"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded-md cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md cursor-pointer"
            >
              {submitting ? 'Saving...' : 'Save Case Dossier'}
            </button>
          </div>
        </form>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {cases.map((c) => (
          <div
            key={c.caseId}
            onClick={() => onSelectCaseForDashboard(c.caseId)}
            className="bg-white border border-slate-200 rounded-lg p-5 hover:border-slate-300 transition-colors cursor-pointer flex flex-col justify-between"
          >
            <div>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-mono text-slate-500">
                    {c.caseNumber} · {c.matterType}
                  </div>
                  <h3 className="mt-1 text-base font-semibold text-slate-900">{c.title}</h3>
                </div>
                <Briefcase className="w-4 h-4 text-slate-400 shrink-0 mt-1" />
              </div>

              <div className="mt-3 text-xs text-slate-600 space-y-1">
                {c.clientName && (
                  <div>
                    Client: <span className="font-medium text-slate-800">{c.clientName}</span>
                    {c.opposingParty ? ` · Opposing: ${c.opposingParty}` : ''}
                  </div>
                )}
                {c.notes && <p className="text-slate-500 line-clamp-2">{c.notes}</p>}
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between gap-2 text-xs text-slate-500">
              <div className="flex items-center gap-3">
                <span className="font-mono tabular-nums">{c.fileCount ?? 0} recordings</span>
                <span>Updated {formatDateShort(c.updatedAt)}</span>
              </div>

              <div onClick={(e) => e.stopPropagation()}>
                {confirmDeleteId === c.caseId ? (
                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      disabled={deletingId === c.caseId}
                      onClick={(e) => handleConfirmDeleteCase(e, c.caseId)}
                      className="px-2 py-1 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded cursor-pointer"
                    >
                      {deletingId === c.caseId ? 'Deleting...' : 'Confirm'}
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
                    onClick={(e) => {
                      e.stopPropagation();
                      setConfirmDeleteId(c.caseId);
                    }}
                    className="p-1 text-slate-400 hover:text-red-700 hover:bg-red-50 rounded transition-colors cursor-pointer"
                    title="Delete case dossier and associated recordings"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
