import React, { useEffect, useRef, useState, useCallback } from 'react';
import { uploadPresigned } from '@vercel/blob/client';
import { apiFetch, DIRECT_UPLOAD_THRESHOLD_BYTES } from './lib/apiClient';
import {
  deleteCachedTemplate,
  fetchTemplatePdfFile,
  listCachedTemplates,
  migrateTemplateDraft,
  parseApiErrorMessage,
  saveCachedTemplate,
  updateCachedTemplateMappings,
  updateCachedTemplateScraped,
} from './lib/templateCache';
import {
  AlertTriangle,
  FileUp,
  Moon,
  Plus,
  Smartphone,
  Sun,
  Upload,
  CheckCircle2,
  X,
} from 'lucide-react';
import { useTheme } from './lib/theme';
import FileConverter from './components/FileConverter';
import FormFiller from './components/FormFiller';
import PdfEditor from './components/PdfEditor';
import PdfOrganizer from './components/PdfOrganizer';
import TemplateBuilder from './components/TemplateBuilder';

export default function App() {
  const { isDark, toggleTheme } = useTheme();
  const [activeTab, setActiveTab] = useState('filler'); // 'filler' | 'builder'
  const [templates, setTemplates] = useState([]);
  const [loadingTemplates, setLoadingTemplates] = useState(true);
  const [selectedTemplateId, setSelectedTemplateId] = useState(null);
  const [uploadingPdf, setUploadingPdf] = useState(false);
  const [isDraggingPdf, setIsDraggingPdf] = useState(false);
  const [appNotice, setAppNotice] = useState(null);
  const [deferredPrompt, setDeferredPrompt] = useState(null);
  const [editorHandoff, setEditorHandoff] = useState(null);
  const [organizerHandoff, setOrganizerHandoff] = useState(null);
  const dragCounterRef = useRef(0);

  const activeTemplate =
    templates.find((t) => t.id === Number(selectedTemplateId)) || templates[0] || null;
  const templatesRef = useRef([]);
  const selectedFilenameRef = useRef(null);

  useEffect(() => {
    templatesRef.current = templates;
  }, [templates]);

  useEffect(() => {
    selectedFilenameRef.current = activeTemplate?.pdf_filename || null;
  }, [activeTemplate?.pdf_filename]);

  const fetchTemplates = useCallback(async (preferredId = null, preferredFilename = null) => {
    let serverTemplates = null;
    try {
      const res = await apiFetch('/api/templates');
      if (res.ok) {
        serverTemplates = await res.json();
      }
    } catch (err) {
      console.error('Failed to fetch templates:', err);
    }

    let cachedList = [];
    try {
      cachedList = await listCachedTemplates();
    } catch {
      cachedList = [];
    }

    const baseServer = Array.isArray(serverTemplates) ? serverTemplates : [];
    const serverByFn = new Set();
    baseServer.forEach((t) => {
      if (t?.pdf_filename) {
        serverByFn.add(t.pdf_filename);
        // Sync server metadata into cache without wiping stored pdfBlob/scrapedContent
        saveCachedTemplate(t);
      }
    });

    const localFallbacks = cachedList
      .filter((c) => c?.pdf_filename && !serverByFn.has(c.pdf_filename))
      .map((c) => ({
        id: c.localId,
        name: c.name,
        pdf_filename: c.pdf_filename,
        blob_url: c.blob_url || null,
        blob_pathname: c.blob_pathname || null,
        page_count: c.page_count || 1,
        analysis_method: c.analysis_method || 'manual',
        analysis_summary: c.analysis_summary || null,
        created_at: c.created_at,
        mappings: Array.isArray(c.mappings) ? c.mappings : [],
        isLocalFallback: true,
      }));

    // Preserve previous selection if backend request briefly failed and returned null
    const merged =
      serverTemplates === null && localFallbacks.length === 0
        ? templatesRef.current
        : [...baseServer, ...localFallbacks];

    setTemplates(merged);

    if (preferredId != null && merged.some((t) => t.id === preferredId)) {
      setSelectedTemplateId(preferredId);
    } else if (preferredFilename && merged.some((t) => t.pdf_filename === preferredFilename)) {
      const match = merged.find((t) => t.pdf_filename === preferredFilename);
      setSelectedTemplateId(match.id);
    } else {
      setSelectedTemplateId((prev) => {
        if (prev != null && merged.some((t) => t.id === prev)) return prev;
        const prevFn = selectedFilenameRef.current;
        if (prevFn) {
          const byFn = merged.find((t) => t.pdf_filename === prevFn);
          if (byFn) return byFn.id;
        }
        return merged.length > 0 ? merged[0].id : null;
      });
    }
    setLoadingTemplates(false);
  }, []);

  useEffect(() => {
    fetchTemplates();

    const handleBeforeInstallPrompt = (e) => {
      e.preventDefault();
      setDeferredPrompt(e);
    };
    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    return () => window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
  }, [fetchTemplates]);

  useEffect(() => {
    if (!appNotice || appNotice.type === 'error') return undefined;
    const t = setTimeout(() => setAppNotice(null), 5000);
    return () => clearTimeout(t);
  }, [appNotice]);

  const uploadPdfToBackend = useCallback(async (file) => {
    let res;

    const uploadMultipartFallback = async () => {
      const uploadOnce = async (useVisionFlag) => {
        const fd = new FormData();
        fd.append('auto_analyze', 'true');
        fd.append('use_vision', useVisionFlag ? 'true' : 'false');
        fd.append('pdf_file', file);
        return apiFetch('/api/templates', {
          method: 'POST',
          body: fd,
        });
      };

      let r = await uploadOnce(true);
      if (r.status === 504 || r.status === 502) {
        r = await uploadOnce(false);
      }
      return r;
    };

    if (file.size > DIRECT_UPLOAD_THRESHOLD_BYTES) {
      let blob = null;
      try {
        blob = await uploadPresigned(file.name, file, {
          access: 'private',
          handleUploadUrl: '/api/blob-upload',
        });
      } catch (blobErr) {
        const isLocalhost =
          window.location.hostname === 'localhost' ||
          window.location.hostname === '127.0.0.1';
        if (isLocalhost) {
          res = await uploadMultipartFallback();
        } else {
          throw blobErr;
        }
      }

      if (blob) {
        const ingestFromBlob = async (useVisionFlag) =>
          apiFetch('/api/templates/from-blob', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              blob_url: blob.url,
              blob_pathname: blob.pathname,
              filename: file.name,
              auto_analyze: true,
              use_vision: useVisionFlag,
            }),
          });

        res = await ingestFromBlob(true);
        if (res.status === 504 || res.status === 502) {
          res = await ingestFromBlob(false);
        }
      }
    } else {
      res = await uploadMultipartFallback();
    }

    if (!res.ok) {
      const fallback =
        res.status === 413
          ? 'PDF exceeds upload size limit. Please ensure Vercel Blob is configured or reduce the file size.'
          : `Failed to upload PDF (HTTP ${res.status})`;
      throw new Error(await parseApiErrorMessage(res, fallback));
    }

    const created = await res.json();
    await saveCachedTemplate(created, file);

    // Non-blocking cache warm for Scraped Data tab
    if (created?.id > 0 && created?.pdf_filename) {
      apiFetch(`/api/templates/${created.id}/scraped-content`)
        .then((sr) => (sr.ok ? sr.json() : null))
        .then((scraped) => {
          if (scraped) updateCachedTemplateScraped(created.pdf_filename, scraped);
        })
        .catch(() => {});
    }

    return created;
  }, []);

  const handleUploadPdf = useCallback(
    async (file) => {
      if (!file || !file.name.toLowerCase().endsWith('.pdf')) {
        setAppNotice({
          type: 'error',
          text: 'Please choose a valid .pdf document.',
        });
        return;
      }
      const maxBytes = 25 * 1024 * 1024;
      if (file.size > maxBytes) {
        setAppNotice({
          type: 'error',
          text: 'PDF exceeds the 25 MB maximum upload size.',
        });
        return;
      }
      setUploadingPdf(true);
      setAppNotice(null);
      try {
        const created = await uploadPdfToBackend(file);
        await fetchTemplates(created.id, created.pdf_filename);
        setSelectedTemplateId(created.id);
        setAppNotice({
          type: 'success',
          text: `Opened "${created.name}" (${created.mappings?.length || 0} fields detected).`,
        });
      } catch (err) {
        setAppNotice({ type: 'error', text: err.message });
      } finally {
        setUploadingPdf(false);
      }
    },
    [fetchTemplates, uploadPdfToBackend]
  );

  const handleUpdateTemplateMappingsLocally = useCallback(async (template, nextMappings) => {
    if (!template) return;
    const safeMappings = Array.isArray(nextMappings) ? nextMappings.map((m) => ({ ...m })) : [];
    if (template.pdf_filename) {
      await updateCachedTemplateMappings(template.pdf_filename, safeMappings);
    }
    setTemplates((prev) =>
      prev.map((t) =>
        (template.pdf_filename && t.pdf_filename === template.pdf_filename) || t.id === template.id
          ? { ...t, mappings: safeMappings }
          : t
      )
    );
  }, []);

  const handleReanalyzeTemplate = useCallback(
    async (template) => {
      if (!template) throw new Error('No document selected.');

      if (!template.isLocalFallback && template.id > 0) {
        const expQs = template.pdf_filename
          ? `&expected_pdf_filename=${encodeURIComponent(template.pdf_filename)}`
          : '';
        const res = await apiFetch(`/api/templates/${template.id}/analyze?use_vision=true${expQs}`, {
          method: 'POST',
        });
        if (res.ok) {
          const updated = await res.json();
          await saveCachedTemplate(updated);
          if (updated?.id > 0 && updated?.pdf_filename) {
            apiFetch(`/api/templates/${updated.id}/scraped-content`)
              .then((sr) => (sr.ok ? sr.json() : null))
              .then((scraped) => {
                if (scraped) updateCachedTemplateScraped(updated.pdf_filename, scraped);
              })
              .catch(() => {});
          }
          await fetchTemplates(updated.id, updated.pdf_filename);
          return updated;
        }
        if (res.status !== 404) {
          throw new Error(await parseApiErrorMessage(res, 'Failed to re-scan PDF fields'));
        }
      }

      // Container restarted or local-only template -> reuse existing Blob URL if available
      if (template.blob_url) {
        const blobFilename =
          template.name && template.name.toLowerCase().endsWith('.pdf')
            ? template.name
            : `${template.name || 'document'}.pdf`;
        const ingestFromBlob = async (useVisionFlag) =>
          apiFetch('/api/templates/from-blob', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              blob_url: template.blob_url,
              blob_pathname: template.blob_pathname || undefined,
              filename: blobFilename,
              auto_analyze: true,
              use_vision: useVisionFlag,
            }),
          });

        let blobRes = await ingestFromBlob(true);
        if (blobRes.status === 504 || blobRes.status === 502) {
          blobRes = await ingestFromBlob(false);
        }
        if (blobRes.ok) {
          const created = await blobRes.json();
          await saveCachedTemplate(created);
          migrateTemplateDraft(template, created);
          if (template.pdf_filename && template.pdf_filename !== created.pdf_filename) {
            await deleteCachedTemplate(template.pdf_filename);
          }
          await fetchTemplates(created.id, created.pdf_filename);
          setSelectedTemplateId(created.id);
          return created;
        }
      }

      // Otherwise transparently re-upload from local IndexedDB cache
      const pdfFile = await fetchTemplatePdfFile(template);
      if (!pdfFile) {
        throw new Error(
          'This document expired on the server and no local copy was found. Please re-upload the PDF (your filled answers are preserved).'
        );
      }
      const created = await uploadPdfToBackend(pdfFile);
      migrateTemplateDraft(template, created);
      if (template.pdf_filename && template.pdf_filename !== created.pdf_filename) {
        await deleteCachedTemplate(template.pdf_filename);
      }
      await fetchTemplates(created.id, created.pdf_filename);
      setSelectedTemplateId(created.id);
      return created;
    },
    [fetchTemplates, uploadPdfToBackend]
  );

  const handleDeleteTemplate = useCallback(
    async (templateId) => {
      const target = templatesRef.current.find((t) => t.id === templateId);
      try {
        if (target?.pdf_filename) {
          await deleteCachedTemplate(target.pdf_filename);
        }
        if (!target?.isLocalFallback && templateId > 0) {
          const expQs = target?.pdf_filename
            ? `?expected_pdf_filename=${encodeURIComponent(target.pdf_filename)}`
            : '';
          const res = await apiFetch(`/api/templates/${templateId}${expQs}`, { method: 'DELETE' });
          if (!res.ok && res.status !== 404) {
            throw new Error(await parseApiErrorMessage(res, 'Failed to delete document'));
          }
        }
        await fetchTemplates();
        setAppNotice({ type: 'success', text: 'Document deleted.' });
      } catch (err) {
        setAppNotice({ type: 'error', text: `Failed to delete document: ${err.message}` });
      }
    },
    [fetchTemplates]
  );

  // Global drag-and-drop PDF anywhere on window (without hijacking image drops or Edit/Organize/Convert tab drops)
  useEffect(() => {
    if (activeTab === 'organize' || activeTab === 'edit' || activeTab === 'convert') {
      setIsDraggingPdf(false);
      dragCounterRef.current = 0;
      return undefined;
    }

    const isImageDrag = (e) => {
      if (e.target?.closest?.('[data-image-dropzone="true"]')) return true;
      const items = Array.from(e.dataTransfer?.items || []);
      return items.some((it) => it.kind === 'file' && it.type.startsWith('image/'));
    };

    const hasFileDrag = (e) =>
      Array.from(e.dataTransfer?.types || []).includes('Files');

    const onDragEnter = (e) => {
      if (!hasFileDrag(e) || isImageDrag(e)) return;
      e.preventDefault();
      dragCounterRef.current += 1;
      setIsDraggingPdf(true);
    };

    const onDragOver = (e) => {
      if (!hasFileDrag(e) || isImageDrag(e)) return;
      e.preventDefault();
    };

    const onDragLeave = (e) => {
      if (!hasFileDrag(e)) return;
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) {
        setIsDraggingPdf(false);
      }
    };

    const onDrop = (e) => {
      dragCounterRef.current = 0;
      setIsDraggingPdf(false);
      if (e.target?.closest?.('[data-image-dropzone="true"]')) return;
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      if (file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf') {
        e.preventDefault();
        handleUploadPdf(file);
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [handleUploadPdf, activeTab]);

  const handleOpenInFill = useCallback(
    async (file) => {
      if (!file) return;
      setActiveTab('filler');
      await handleUploadPdf(file);
    },
    [handleUploadPdf]
  );

  const handleOpenInEdit = useCallback((file) => {
    if (!file) return;
    setEditorHandoff({ id: Date.now(), file });
    setActiveTab('edit');
  }, []);

  const handleOpenInOrganize = useCallback((file) => {
    if (!file) return;
    setOrganizerHandoff({ id: Date.now(), file });
    setActiveTab('organize');
  }, []);

  const handleInstallClick = async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    setDeferredPrompt(null);
  };

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 transition-colors duration-200">
      {/* Slim Single-Row Header */}
      <header className="sticky top-0 z-40 bg-slate-900 dark:bg-slate-950/95 dark:backdrop-blur-md text-white border-b border-slate-800 shadow-sm">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-3">
          {/* Left: Brand + Document Switcher */}
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-amber-400 text-slate-950 flex items-center justify-center font-black text-sm shrink-0">
              PG
            </div>
            <span className="text-sm font-extrabold tracking-tight text-white shrink-0">
              PDFGuru
            </span>

            {templates.length > 0 && (
              <select
                data-testid="document-template-select"
                aria-label="Select document"
                value={activeTemplate?.id || ''}
                onChange={(e) => setSelectedTemplateId(Number(e.target.value))}
                className="max-w-[200px] sm:max-w-[260px] truncate rounded-full border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-100 focus:outline-none focus:ring-2 focus:ring-amber-400 cursor-pointer"
              >
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Center: Clean Segmented Switcher */}
          <div className="inline-flex rounded-xl bg-slate-800 p-1 border border-slate-700">
            <button
              type="button"
              data-testid="nav-filler-tab"
              onClick={() => setActiveTab('filler')}
              className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                activeTab === 'filler'
                  ? 'bg-amber-400 text-slate-950 shadow-xs'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Fill
            </button>
            <button
              type="button"
              data-testid="nav-edit-tab"
              onClick={() => setActiveTab('edit')}
              className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                activeTab === 'edit'
                  ? 'bg-amber-400 text-slate-950 shadow-xs'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Edit
            </button>
            <button
              type="button"
              data-testid="nav-organize-tab"
              onClick={() => setActiveTab('organize')}
              className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                activeTab === 'organize'
                  ? 'bg-amber-400 text-slate-950 shadow-xs'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Organize
            </button>
            <button
              type="button"
              data-testid="nav-convert-tab"
              onClick={() => setActiveTab('convert')}
              className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                activeTab === 'convert'
                  ? 'bg-amber-400 text-slate-950 shadow-xs'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Convert
            </button>
            {activeTab === 'builder' && (
              <span
                data-testid="nav-builder-active-pill"
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-amber-400 text-slate-950 shadow-xs"
              >
                Adjust Boxes
              </span>
            )}
          </div>

          {/* Right: Single Primary Upload PDF + Theme Toggle + Optional Install */}
          <div className="flex items-center gap-2">
            <label className="inline-flex items-center gap-1.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs px-3.5 py-2 shadow-xs transition cursor-pointer">
              <Plus className="w-3.5 h-3.5" />
              <span>{uploadingPdf ? 'Uploading...' : 'Upload PDF'}</span>
              <input
                type="file"
                accept="application/pdf,.pdf"
                disabled={uploadingPdf}
                data-testid="quick-upload-pdf-input"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleUploadPdf(file);
                  e.target.value = '';
                }}
                className="hidden"
              />
            </label>

            <button
              type="button"
              onClick={toggleTheme}
              data-testid="theme-toggle-btn"
              aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
              title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
              className="inline-flex items-center justify-center w-9 h-9 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 transition cursor-pointer"
            >
              {isDark ? (
                <Sun className="w-4 h-4" />
              ) : (
                <Moon className="w-4 h-4 text-slate-200" />
              )}
            </button>

            {deferredPrompt && (
              <button
                type="button"
                onClick={handleInstallClick}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 transition cursor-pointer"
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Install App</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-5">
        {uploadingPdf && (
          <div
            data-testid="uploading-banner"
            className="mb-4 rounded-xl px-4 py-3 text-xs font-semibold flex items-center gap-3 bg-slate-900 dark:bg-slate-900 dark:border dark:border-slate-700 text-white shadow-sm"
          >
            <div className="w-4 h-4 border-2 border-amber-400 border-t-transparent rounded-full animate-spin shrink-0" />
            <span>Scraping PDF content &amp; detecting fillable fields...</span>
          </div>
        )}

        {appNotice && (
          <div
            className={`mb-4 rounded-xl px-4 py-2.5 text-xs font-medium flex items-center justify-between border ${
              appNotice.type === 'error'
                ? 'bg-red-50 border-red-200 text-red-800 dark:bg-red-950/60 dark:border-red-900/70 dark:text-red-200'
                : 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/60 dark:border-emerald-900/70 dark:text-emerald-200'
            }`}
          >
            <div className="flex items-center gap-2">
              {appNotice.type === 'error' ? (
                <AlertTriangle className="w-4 h-4 shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              )}
              <span>{appNotice.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setAppNotice(null)}
              className="p-0.5 opacity-70 hover:opacity-100 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {activeTab === 'edit' ? (
          <PdfEditor
            activeTemplate={activeTemplate}
            initialHandoff={editorHandoff}
            onOpenInFill={handleOpenInFill}
            onOpenInOrganize={handleOpenInOrganize}
          />
        ) : activeTab === 'organize' ? (
          <PdfOrganizer
            activeTemplate={activeTemplate}
            initialHandoff={organizerHandoff}
            onOpenInFill={handleOpenInFill}
            onOpenInEdit={handleOpenInEdit}
          />
        ) : activeTab === 'convert' ? (
          <FileConverter
            activeTemplate={activeTemplate}
            onOpenInFill={handleOpenInFill}
            onOpenInEdit={handleOpenInEdit}
            onOpenInOrganize={handleOpenInOrganize}
          />
        ) : !loadingTemplates && templates.length === 0 ? (
          <div className="max-w-lg mx-auto mt-16 bg-white dark:bg-slate-900 rounded-3xl border-2 border-dashed border-slate-300 dark:border-slate-700 p-10 text-center space-y-4 shadow-sm">
            <div className="w-14 h-14 rounded-2xl bg-amber-100 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 flex items-center justify-center mx-auto">
              <FileUp className="w-7 h-7" />
            </div>
            <div className="space-y-1">
              <h2 className="text-lg font-bold text-slate-900 dark:text-slate-100">Drop any PDF here to get started</h2>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                Upload any form, application, or contract and we&apos;ll detect the fillable fields automatically.
              </p>
            </div>
            <label className="inline-flex items-center gap-2 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-950 font-semibold text-sm px-5 py-3 shadow-sm transition cursor-pointer">
              <Upload className="w-4 h-4 text-amber-400 dark:text-amber-600" />
              {uploadingPdf ? 'Scanning PDF...' : 'Choose PDF File'}
              <input
                type="file"
                accept="application/pdf,.pdf"
                disabled={uploadingPdf}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleUploadPdf(file);
                  e.target.value = '';
                }}
                className="hidden"
              />
            </label>
          </div>
        ) : activeTab === 'filler' ? (
          <FormFiller
            activeTemplate={activeTemplate}
            onTemplatesRefresh={fetchTemplates}
            onDeleteTemplate={handleDeleteTemplate}
            onOpenMapper={() => setActiveTab('builder')}
            onUpdateTemplateMappingsLocally={handleUpdateTemplateMappingsLocally}
            onReanalyzeTemplate={handleReanalyzeTemplate}
          />
        ) : (
          <TemplateBuilder
            activeTemplate={activeTemplate}
            onTemplatesRefresh={fetchTemplates}
            onUpdateTemplateMappingsLocally={handleUpdateTemplateMappingsLocally}
            onReanalyzeTemplate={handleReanalyzeTemplate}
          />
        )}
      </main>

      {/* Global PDF Drag-and-Drop Overlay */}
      {isDraggingPdf && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-6 pointer-events-none">
          <div className="bg-white dark:bg-slate-900 rounded-3xl border-2 border-dashed border-amber-500 dark:border-amber-400 px-10 py-8 text-center shadow-2xl space-y-2">
            <FileUp className="w-10 h-10 text-amber-600 dark:text-amber-400 mx-auto" />
            <p className="text-base font-bold text-slate-900 dark:text-slate-100">Drop PDF to open</p>
            <p className="text-xs text-slate-500 dark:text-slate-400">We&apos;ll scan all fields automatically</p>
          </div>
        </div>
      )}
    </div>
  );
}
