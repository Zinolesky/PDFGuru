import React, { useState } from 'react';
import {
  Users,
  Wand2,
  ScanSearch,
  FileSearch,
  Sliders,
  Trash2,
  AlertTriangle,
} from 'lucide-react';

export default function DocumentPickerCard({
  activeTemplate,
  docSpec,
  reanalyzing,
  onOpenProfiles,
  onLoadDemo,
  onReanalyze,
  onViewScraped,
  onOpenMapper,
  onDeleteTemplate,
}) {
  const [deleting, setDeleting] = useState(false);

  if (!activeTemplate) return null;

  const warnings = activeTemplate.analysis_summary?.warnings || [];
  const totalFields =
    (docSpec.nonImageFields?.length || 0) + (docSpec.imageFields?.length || 0);

  const handleDeleteClick = async () => {
    if (!onDeleteTemplate) return;
    const confirmed = window.confirm(
      `Delete "${activeTemplate.name}" and remove its PDF file?`
    );
    if (!confirmed) return;
    setDeleting(true);
    try {
      await onDeleteTemplate(activeTemplate.id);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-xs px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
      {/* Left: Title + Subtle Metadata + Concise Warning */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
        <h1 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate max-w-md">
          {activeTemplate.name}
        </h1>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {activeTemplate.page_count} {activeTemplate.page_count === 1 ? 'page' : 'pages'} •{' '}
          {totalFields} {totalFields === 1 ? 'field' : 'fields'}
        </span>
        {warnings.length > 0 && (
          <span
            className="inline-flex items-center gap-1 text-[11px] font-medium bg-amber-50 text-amber-900 border border-amber-200 dark:bg-amber-950/50 dark:text-amber-200 dark:border-amber-800/70 px-2.5 py-0.5 rounded-full"
            title={warnings.join(' ')}
          >
            <AlertTriangle className="w-3 h-3 text-amber-600 dark:text-amber-400 shrink-0" />
            <span className="truncate max-w-xs sm:max-w-md">{warnings[0]}</span>
          </span>
        )}
      </div>

      {/* Right: All Document Actions Inline */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={onOpenProfiles}
          data-testid="open-profiles-btn"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200/70 dark:text-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:border-slate-700/80 px-2.5 py-1.5 rounded-xl transition disabled:opacity-50 cursor-pointer"
        >
          <Users className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
          Profiles
        </button>

        <button
          type="button"
          onClick={onLoadDemo}
          data-testid="load-sample-dictionary-btn"
          title="Load Sample Answers & Media"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200/70 dark:text-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:border-slate-700/80 px-2.5 py-1.5 rounded-xl transition disabled:opacity-50 cursor-pointer"
        >
          <Wand2 className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
          Sample Data
        </button>

        <button
          type="button"
          disabled={reanalyzing}
          onClick={onReanalyze}
          data-testid="rescan-template-btn"
          title="Re-scan PDF for Fields"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200/70 dark:text-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:border-slate-700/80 px-2.5 py-1.5 rounded-xl transition disabled:opacity-50 cursor-pointer"
        >
          <ScanSearch className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
          {reanalyzing ? 'Scanning...' : 'Re-scan'}
        </button>

        <button
          type="button"
          onClick={() => {
            if (onViewScraped) onViewScraped();
          }}
          data-testid="view-scraped-content-btn"
          title="View Scraped PDF Text"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200/70 dark:text-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:border-slate-700/80 px-2.5 py-1.5 rounded-xl transition disabled:opacity-50 cursor-pointer"
        >
          <FileSearch className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
          Scraped Text
        </button>

        <button
          type="button"
          onClick={onOpenMapper}
          data-testid="adjust-boxes-btn"
          title="Adjust Box Positions"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200/70 dark:text-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:border-slate-700/80 px-2.5 py-1.5 rounded-xl transition disabled:opacity-50 cursor-pointer"
        >
          <Sliders className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" />
          Adjust Boxes
        </button>

        <div className="hidden sm:block h-5 w-px bg-slate-200 dark:bg-slate-800 mx-0.5" />

        <button
          type="button"
          disabled={deleting}
          onClick={handleDeleteClick}
          data-testid="delete-template-btn"
          title="Delete Document"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-600 bg-red-50 hover:bg-red-100 border border-red-200/80 dark:text-red-400 dark:bg-red-950/40 dark:hover:bg-red-950/80 dark:border-red-900/60 px-2.5 py-1.5 rounded-xl transition disabled:opacity-50 cursor-pointer"
        >
          <Trash2 className="w-3.5 h-3.5" />
          Delete
        </button>
      </div>
    </div>
  );
}
