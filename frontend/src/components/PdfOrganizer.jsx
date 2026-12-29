import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckSquare,
  Copy,
  Download,
  FileImage,
  FilePlus2,
  FileStack,
  FileUp,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Plus,
  Redo2,
  RotateCw,
  Scissors,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  Upload,
} from 'lucide-react';
import { apiUrl } from '../lib/apiClient';
import { fetchTemplatePdfFile } from '../lib/templateCache';
import {
  buildOrganizedPdf,
  imagesToPdf,
  loadPdfSource,
  parsePageRanges,
  pdfToImages,
  splitPdfToZip,
  triggerBlobDownload,
} from '../lib/pdfClientTools';

const SUBTABS = [
  { id: 'organize', label: 'Organize & Merge', icon: Layers },
  { id: 'img2pdf', label: 'Images → PDF', icon: FileImage },
  { id: 'pdf2img', label: 'PDF → Images', icon: ImageIcon },
];

export default function PdfOrganizer({ activeTemplate, initialHandoff, onOpenInFill }) {
  const [subTab, setSubTab] = useState('organize');
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);

  // ---------------------------------------------------------------------------
  // 1. Organize & Merge state (with Undo / Redo)
  // ---------------------------------------------------------------------------
  const sourcesRef = useRef(new Map());
  const lastHandoffIdRef = useRef(null);
  const [pages, setPages] = useState([]);
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [rangeInput, setRangeInput] = useState('');
  const [dragIndex, setDragIndex] = useState(null);
  const [dragOverIndex, setDragOverIndex] = useState(null);
  const [isDroppingOrg, setIsDroppingOrg] = useState(false);
  const [outputName, setOutputName] = useState('PDFGuru_Organized.pdf');

  const [showWatermark, setShowWatermark] = useState(false);
  const [watermark, setWatermark] = useState({
    enabled: false,
    text: 'CONFIDENTIAL',
    opacity: 0.22,
    fontSize: 44,
    colorHex: '#64748b',
    angle: -35,
  });

  const [showPageNums, setShowPageNums] = useState(false);
  const [pageNumbers, setPageNumbers] = useState({
    enabled: false,
    position: 'bottom-center',
    format: 'page_n_of_total',
    startNumber: 1,
    fontSize: 10,
  });

  const uniqueSourceCount = useMemo(() => {
    const ids = new Set(pages.filter((p) => p.kind === 'pdf').map((p) => p.sourceId));
    return ids.size;
  }, [pages]);

  const commitPagesChange = useCallback((updater) => {
    setPages((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      setUndoStack((u) => [...u.slice(-24), prev]);
      setRedoStack([]);
      return next;
    });
  }, []);

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1];
    setUndoStack((u) => u.slice(0, -1));
    setRedoStack((r) => [...r, pages]);
    setPages(previous);
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((u) => [...u, pages]);
    setPages(next);
  };

  const handleAddPdfFiles = useCallback(
    async (fileList) => {
      const pdfFiles = Array.from(fileList || []).filter(
        (f) => f && (f.name.toLowerCase().endsWith('.pdf') || f.type === 'application/pdf')
      );
      if (pdfFiles.length === 0) {
        setStatus({ type: 'error', text: 'Please select one or more .pdf files.' });
        return;
      }
      setBusy(true);
      setStatus(null);
      try {
        const addedPages = [];
        for (const f of pdfFiles) {
          const { source, pages: loadedPages } = await loadPdfSource(f, f.name);
          sourcesRef.current.set(source.id, source);
          addedPages.push(...loadedPages);
        }
        commitPagesChange((prev) => [...prev, ...addedPages]);
        if (pages.length === 0 && pdfFiles.length === 1) {
          const stem = pdfFiles[0].name.replace(/\.pdf$/i, '');
          setOutputName(`${stem}_edited.pdf`);
        }
        setStatus({
          type: 'success',
          text: `Loaded ${addedPages.length} page(s) from ${pdfFiles.length} PDF(s) — running 100% locally in your browser.`,
        });
      } catch (err) {
        setStatus({ type: 'error', text: err.message || 'Failed to read PDF file.' });
      } finally {
        setBusy(false);
      }
    },
    [commitPagesChange, pages.length]
  );

  useEffect(() => {
    if (initialHandoff?.file && initialHandoff.id !== lastHandoffIdRef.current) {
      lastHandoffIdRef.current = initialHandoff.id;
      setSubTab('organize');
      handleAddPdfFiles([initialHandoff.file]);
    }
  }, [initialHandoff, handleAddPdfFiles]);

  const handleLoadActiveTemplate = async () => {
    if (!activeTemplate) return;
    setBusy(true);
    setStatus(null);
    try {
      const file = await fetchTemplatePdfFile(activeTemplate);
      if (!file) throw new Error(`Could not fetch "${activeTemplate.name}". Please upload the PDF directly.`);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const { source, pages: loadedPages } = await loadPdfSource(bytes, `${activeTemplate.name}.pdf`);
      sourcesRef.current.set(source.id, source);
      commitPagesChange((prev) => [...prev, ...loadedPages]);
      setStatus({
        type: 'success',
        text: `Loaded "${activeTemplate.name}" (${loadedPages.length} page(s)) into Organizer.`,
      });
    } catch (err) {
      setStatus({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleInsertBlankPage = (pageSize = 'a4') => {
    const id = `blank_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    commitPagesChange((prev) => [
      ...prev,
      {
        id,
        kind: 'blank',
        pageSize,
        sourceName: `Blank (${pageSize.toUpperCase()})`,
        rotation: 0,
        thumbnailUrl: null,
      },
    ]);
  };

  const handleRotatePage = (id) => {
    commitPagesChange((prev) =>
      prev.map((p) => (p.id === id ? { ...p, rotation: (p.rotation + 90) % 360 } : p))
    );
  };

  const handleDuplicatePage = (index) => {
    commitPagesChange((prev) => {
      const target = prev[index];
      if (!target) return prev;
      const clone = {
        ...target,
        id: `${target.id}_copy_${Math.random().toString(36).slice(2, 6)}`,
      };
      return [...prev.slice(0, index + 1), clone, ...prev.slice(index + 1)];
    });
  };

  const handleDeletePage = (id) => {
    commitPagesChange((prev) => prev.filter((p) => p.id !== id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  const handleMovePage = (fromIdx, toIdx) => {
    if (toIdx < 0 || toIdx >= pages.length || fromIdx === toIdx) return;
    commitPagesChange((prev) => {
      const copy = [...prev];
      const [moved] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, moved);
      return copy;
    });
  };

  const toggleSelected = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectRange = () => {
    const nums = parsePageRanges(rangeInput, pages.length);
    if (nums.length === 0) {
      setStatus({ type: 'error', text: 'Enter page numbers or ranges like "1-3, 5".' });
      return;
    }
    const next = new Set();
    nums.forEach((n) => {
      if (pages[n - 1]) next.add(pages[n - 1].id);
    });
    setSelectedIds(next);
    setStatus({ type: 'info', text: `Selected ${next.size} page(s).` });
  };

  const handleClearOrganizer = () => {
    setPages([]);
    setUndoStack([]);
    setRedoStack([]);
    setSelectedIds(new Set());
    sourcesRef.current.clear();
    setStatus(null);
  };

  const getBuildOptions = () => ({ watermark, pageNumbers });

  const handleExportOrganizedPdf = async (subsetOnly = false, openInFill = false) => {
    const targetPages = subsetOnly ? pages.filter((p) => selectedIds.has(p.id)) : pages;
    if (targetPages.length === 0) {
      setStatus({
        type: 'error',
        text: subsetOnly ? 'Select at least one page first.' : 'Add at least one PDF page first.',
      });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const bytes = await buildOrganizedPdf(targetPages, sourcesRef.current, getBuildOptions());
      const finalName = outputName.toLowerCase().endsWith('.pdf')
        ? outputName
        : `${outputName || 'PDFGuru_Organized'}.pdf`;

      if (openInFill && onOpenInFill) {
        const file = new File([bytes], finalName, { type: 'application/pdf' });
        await onOpenInFill(file);
        return;
      }

      triggerBlobDownload(bytes, finalName);
      setStatus({
        type: 'success',
        text: `Built "${finalName}" (${targetPages.length} page(s)) directly in your browser.`,
      });
    } catch (err) {
      setStatus({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleSplitZip = async (mode) => {
    if (pages.length === 0) return;
    setBusy(true);
    setStatus(null);
    try {
      const { blob, filename, count } = await splitPdfToZip(pages, sourcesRef.current, {
        mode,
        rangeStr: rangeInput,
        baseName: outputName,
        options: getBuildOptions(),
      });
      triggerBlobDownload(blob, filename, 'application/zip');
      setStatus({
        type: 'success',
        text: `Split into ${count} PDF(s) and downloaded "${filename}".`,
      });
    } catch (err) {
      setStatus({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  // ---------------------------------------------------------------------------
  // 2. Images -> PDF state
  // ---------------------------------------------------------------------------
  const [imageItems, setImageItems] = useState([]);
  const [imgPageSize, setImgPageSize] = useState('a4');
  const [imgMarginPt, setImgMarginPt] = useState(24);
  const [imgOutputName, setImgOutputName] = useState('PDFGuru_Images.pdf');
  const imageItemsRef = useRef([]);

  useEffect(() => {
    imageItemsRef.current = imageItems;
  }, [imageItems]);

  useEffect(() => {
    return () => {
      imageItemsRef.current.forEach((it) => {
        if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
      });
    };
  }, []);

  const handleAddImages = (fileList) => {
    const imgs = Array.from(fileList || []).filter((f) => f && f.type.startsWith('image/'));
    if (imgs.length === 0) {
      setStatus({ type: 'error', text: 'Please select PNG, JPG, WEBP, GIF, or BMP image files.' });
      return;
    }
    const next = imgs.map((file) => ({
      id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      file,
      rotation: 0,
      previewUrl: URL.createObjectURL(file),
    }));
    setImageItems((prev) => [...prev, ...next]);
    setStatus({ type: 'success', text: `Added ${next.length} image(s).` });
  };

  const handleRotateImageItem = (id) => {
    setImageItems((prev) =>
      prev.map((it) => (it.id === id ? { ...it, rotation: (it.rotation + 90) % 360 } : it))
    );
  };

  const handleMoveImageItem = (fromIdx, toIdx) => {
    if (toIdx < 0 || toIdx >= imageItems.length || fromIdx === toIdx) return;
    setImageItems((prev) => {
      const copy = [...prev];
      const [moved] = copy.splice(fromIdx, 1);
      copy.splice(toIdx, 0, moved);
      return copy;
    });
  };

  const handleRemoveImageItem = (id) => {
    setImageItems((prev) => {
      const target = prev.find((it) => it.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((it) => it.id !== id);
    });
  };

  const handleBuildImagesPdf = async (openInFill = false) => {
    if (imageItems.length === 0) {
      setStatus({ type: 'error', text: 'Add at least one image first.' });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const bytes = await imagesToPdf(imageItems, {
        pageSize: imgPageSize,
        marginPt: Number(imgMarginPt),
      });
      const finalName = imgOutputName.toLowerCase().endsWith('.pdf')
        ? imgOutputName
        : `${imgOutputName || 'PDFGuru_Images'}.pdf`;

      if (openInFill && onOpenInFill) {
        await onOpenInFill(new File([bytes], finalName, { type: 'application/pdf' }));
        return;
      }

      triggerBlobDownload(bytes, finalName);
      setStatus({
        type: 'success',
        text: `Converted ${imageItems.length} image(s) into "${finalName}".`,
      });
    } catch (err) {
      setStatus({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  // ---------------------------------------------------------------------------
  // 3. PDF -> Images state
  // ---------------------------------------------------------------------------
  const [p2iSource, setP2iSource] = useState(null); // { name, bytes, pageCount }
  const [p2iFormat, setP2iFormat] = useState('png');
  const [p2iScale, setP2iScale] = useState(2);
  const [p2iRange, setP2iRange] = useState('');
  const [p2iProgress, setP2iProgress] = useState(null);

  const handleLoadPdfForImages = async (fileOrBytes, name) => {
    setBusy(true);
    setStatus(null);
    try {
      const { source } = await loadPdfSource(fileOrBytes, name);
      setP2iSource({ name: source.name, bytes: source.bytes, pageCount: source.pageCount });
      setStatus({
        type: 'success',
        text: `Ready to export "${source.name}" (${source.pageCount} page(s)).`,
      });
    } catch (err) {
      setStatus({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  };

  const handleLoadTemplateForImages = async () => {
    if (!activeTemplate) return;
    setBusy(true);
    setStatus(null);
    try {
      const file = await fetchTemplatePdfFile(activeTemplate);
      if (!file) throw new Error(`Could not fetch "${activeTemplate.name}". Please upload the PDF directly.`);
      const bytes = new Uint8Array(await file.arrayBuffer());
      await handleLoadPdfForImages(bytes, `${activeTemplate.name}.pdf`);
    } catch (err) {
      setStatus({ type: 'error', text: err.message });
      setBusy(false);
    }
  };

  const handleExportPdfToImages = async () => {
    if (!p2iSource?.bytes) {
      setStatus({ type: 'error', text: 'Select a PDF first.' });
      return;
    }
    setBusy(true);
    setStatus(null);
    setP2iProgress({ done: 0, total: p2iSource.pageCount });
    try {
      const pageNumbers = p2iRange.trim()
        ? parsePageRanges(p2iRange, p2iSource.pageCount)
        : null;
      if (p2iRange.trim() && (!pageNumbers || pageNumbers.length === 0)) {
        throw new Error('No valid pages matched that range.');
      }

      const { blob, filename, count } = await pdfToImages(p2iSource.bytes, {
        format: p2iFormat,
        scale: Number(p2iScale),
        pageNumbers,
        baseName: p2iSource.name,
        onProgress: (done, total) => setP2iProgress({ done, total }),
      });

      triggerBlobDownload(blob, filename, blob.type || 'application/octet-stream');
      setStatus({
        type: 'success',
        text: `Exported ${count} page image(s) as "${filename}".`,
      });
    } catch (err) {
      setStatus({ type: 'error', text: err.message });
    } finally {
      setBusy(false);
      setP2iProgress(null);
    }
  };

  return (
    <div className="space-y-5" data-testid="pdf-organizer">
      {/* Sub-navigation + Privacy badge */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap rounded-xl bg-slate-100 dark:bg-slate-800 p-1 gap-1">
          {SUBTABS.map((t) => {
            const Icon = t.icon;
            const active = subTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                data-testid={`org-subtab-${t.id}`}
                onClick={() => {
                  setSubTab(t.id);
                  setStatus(null);
                }}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold transition cursor-pointer ${
                  active
                    ? 'bg-slate-900 text-white dark:bg-amber-400 dark:text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${active ? 'text-amber-400 dark:text-slate-950' : ''}`} />
                {t.label}
              </button>
            );
          })}
        </div>

        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 dark:text-emerald-300 dark:bg-emerald-950/60 dark:border-emerald-800/70 px-3 py-1.5 rounded-full">
          <Sparkles className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
          100% Client-Side • Instant • No Size Limit
        </span>
      </div>

      {status && (
        <div
          className={`rounded-xl px-4 py-2.5 text-xs font-medium border flex items-center justify-between ${
            status.type === 'error'
              ? 'bg-red-50 border-red-200 text-red-800 dark:bg-red-950/60 dark:border-red-900/70 dark:text-red-200'
              : status.type === 'info'
              ? 'bg-slate-100 border-slate-200 text-slate-800 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200'
              : 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-emerald-950/60 dark:border-emerald-900/70 dark:text-emerald-200'
          }`}
        >
          <span>{status.text}</span>
          <button
            type="button"
            onClick={() => setStatus(null)}
            className="text-xs font-bold opacity-60 hover:opacity-100 cursor-pointer ml-3"
          >
            ✕
          </button>
        </div>
      )}

      {/* ================================================================= */}
      {/* SUB-TAB 1: ORGANIZE & MERGE                                       */}
      {/* ================================================================= */}
      {subTab === 'organize' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left 8 cols: Toolbar + Thumbnail Grid */}
          <div className="lg:col-span-8 space-y-4">
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm p-3.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-1.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs px-3.5 py-2 shadow-xs transition cursor-pointer">
                  <Plus className="w-3.5 h-3.5" />
                  Add PDF(s)
                  <input
                    type="file"
                    accept="application/pdf,.pdf"
                    multiple
                    disabled={busy}
                    data-testid="organizer-add-pdfs-input"
                    onChange={(e) => {
                      if (e.target.files?.length) handleAddPdfFiles(e.target.files);
                      e.target.value = '';
                    }}
                    className="hidden"
                  />
                </label>

                {activeTemplate && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleLoadActiveTemplate}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 font-semibold text-xs px-3 py-2 transition cursor-pointer disabled:opacity-50"
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    Load &ldquo;{activeTemplate.name.slice(0, 22)}
                    {activeTemplate.name.length > 22 ? '…' : ''}&rdquo;
                  </button>
                )}

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleInsertBlankPage('a4')}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 font-semibold text-xs px-3 py-2 transition cursor-pointer"
                >
                  <FilePlus2 className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                  + Blank A4
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleUndo}
                  disabled={undoStack.length === 0}
                  title="Undo"
                  className="p-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <Undo2 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={handleRedo}
                  disabled={redoStack.length === 0}
                  title="Redo"
                  className="p-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  <Redo2 className="w-3.5 h-3.5" />
                </button>
                {pages.length > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedIds((prev) =>
                          prev.size === pages.length
                            ? new Set()
                            : new Set(pages.map((p) => p.id))
                        )
                      }
                      className="px-2.5 py-1.5 rounded-lg border border-slate-200 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 cursor-pointer"
                    >
                      {selectedIds.size === pages.length ? 'Deselect All' : 'Select All'}
                    </button>
                    <button
                      type="button"
                      onClick={handleClearOrganizer}
                      className="px-2.5 py-1.5 rounded-lg border border-red-200 text-[11px] font-semibold text-red-700 hover:bg-red-50 dark:border-red-900/70 dark:text-red-400 dark:hover:bg-red-950/50 cursor-pointer"
                    >
                      Clear
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Dropzone / Grid */}
            <div
              onDragOver={(e) => {
                if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
                  e.preventDefault();
                  setIsDroppingOrg(true);
                }
              }}
              onDragLeave={() => setIsDroppingOrg(false)}
              onDrop={(e) => {
                setIsDroppingOrg(false);
                if (e.dataTransfer?.files?.length) {
                  e.preventDefault();
                  handleAddPdfFiles(e.dataTransfer.files);
                }
              }}
              className={`rounded-2xl border-2 transition p-4 min-h-[340px] ${
                isDroppingOrg
                  ? 'border-amber-500 bg-amber-50/40 dark:border-amber-400 dark:bg-amber-950/30'
                  : pages.length === 0
                  ? 'border-dashed border-slate-300 bg-white dark:border-slate-700 dark:bg-slate-900 flex flex-col items-center justify-center text-center'
                  : 'border-slate-200/90 bg-white dark:border-slate-800 dark:bg-slate-900 shadow-sm'
              }`}
            >
              {pages.length === 0 ? (
                <div className="max-w-sm space-y-3 py-10">
                  <div className="w-12 h-12 rounded-2xl bg-amber-100 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 flex items-center justify-center mx-auto">
                    <FileStack className="w-6 h-6" />
                  </div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    Drop PDFs here to merge, split, or reorder pages
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Add multiple PDFs, drag pages to reorder, rotate or delete pages, stamp watermarks or page numbers, and download instantly.
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                  {pages.map((page, idx) => {
                    const isSelected = selectedIds.has(page.id);
                    const isOver = dragOverIndex === idx && dragIndex !== idx;
                    return (
                      <div
                        key={page.id}
                        draggable
                        onDragStart={(e) => {
                          setDragIndex(idx);
                          e.dataTransfer.effectAllowed = 'move';
                        }}
                        onDragOver={(e) => {
                          if (dragIndex !== null) {
                            e.preventDefault();
                            setDragOverIndex(idx);
                          }
                        }}
                        onDrop={(e) => {
                          if (dragIndex !== null) {
                            e.preventDefault();
                            handleMovePage(dragIndex, idx);
                          }
                          setDragIndex(null);
                          setDragOverIndex(null);
                        }}
                        onDragEnd={() => {
                          setDragIndex(null);
                          setDragOverIndex(null);
                        }}
                        className={`group rounded-xl border p-2 transition flex flex-col justify-between bg-slate-50 dark:bg-slate-950/70 cursor-grab active:cursor-grabbing ${
                          isOver
                            ? 'border-amber-500 ring-2 ring-amber-300 dark:border-amber-400 dark:ring-amber-400/50'
                            : isSelected
                            ? 'border-slate-900 ring-1 ring-slate-900 bg-amber-50/30 dark:border-amber-400 dark:ring-amber-400 dark:bg-amber-950/25'
                            : 'border-slate-200 hover:border-slate-300 dark:border-slate-800 dark:hover:border-slate-700'
                        }`}
                      >
                        {/* Top bar: checkbox + page number */}
                        <div className="flex items-center justify-between gap-1 mb-1.5">
                          <button
                            type="button"
                            onClick={() => toggleSelected(page.id)}
                            className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-700 dark:text-slate-200 cursor-pointer"
                          >
                            {isSelected ? (
                              <CheckSquare className="w-3.5 h-3.5 text-slate-900 dark:text-amber-400" />
                            ) : (
                              <Square className="w-3.5 h-3.5 text-slate-400 dark:text-slate-500" />
                            )}
                            <span>P.{idx + 1}</span>
                          </button>

                          {uniqueSourceCount > 1 && (
                            <span
                              title={page.sourceName}
                              className="max-w-[90px] truncate text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                            >
                              {page.sourceName}
                            </span>
                          )}
                        </div>

                        {/* Thumbnail */}
                        <div className="relative aspect-[3/4] bg-white rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden flex items-center justify-center mb-2">
                          {page.kind === 'blank' ? (
                            <span className="text-[11px] font-semibold text-slate-400">
                              Blank ({page.pageSize?.toUpperCase() || 'A4'})
                            </span>
                          ) : (
                            <img
                              src={page.thumbnailUrl}
                              alt={`Page ${idx + 1}`}
                              style={{ transform: `rotate(${page.rotation}deg)` }}
                              className="max-w-full max-h-full object-contain transition-transform duration-200 pointer-events-none select-none dark:brightness-[0.92]"
                            />
                          )}
                        </div>

                        {/* Action buttons */}
                        <div className="flex items-center justify-between gap-1">
                          <div className="flex items-center gap-0.5">
                            <button
                              type="button"
                              onClick={() => handleMovePage(idx, idx - 1)}
                              disabled={idx === 0}
                              title="Move left"
                              className="p-1 rounded hover:bg-slate-200 text-slate-600 dark:hover:bg-slate-800 dark:text-slate-300 disabled:opacity-30 cursor-pointer"
                            >
                              <ArrowLeft className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleMovePage(idx, idx + 1)}
                              disabled={idx === pages.length - 1}
                              title="Move right"
                              className="p-1 rounded hover:bg-slate-200 text-slate-600 dark:hover:bg-slate-800 dark:text-slate-300 disabled:opacity-30 cursor-pointer"
                            >
                              <ArrowRight className="w-3 h-3" />
                            </button>
                          </div>

                          <div className="flex items-center gap-0.5">
                            <button
                              type="button"
                              onClick={() => handleRotatePage(page.id)}
                              title="Rotate 90°"
                              className="p-1 rounded hover:bg-slate-200 text-slate-700 dark:hover:bg-slate-800 dark:text-slate-300 cursor-pointer"
                            >
                              <RotateCw className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDuplicatePage(idx)}
                              title="Duplicate page"
                              className="p-1 rounded hover:bg-slate-200 text-slate-700 dark:hover:bg-slate-800 dark:text-slate-300 cursor-pointer"
                            >
                              <Copy className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeletePage(page.id)}
                              title="Delete page"
                              className="p-1 rounded hover:bg-red-100 text-red-600 dark:hover:bg-red-950/60 dark:text-red-400 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Right 4 cols: Split, Watermark, Page Numbers, Export */}
          <div className="lg:col-span-4 space-y-4">
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm p-4 space-y-4">
              <div>
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-800 dark:text-slate-200">
                  Export &amp; Split ({pages.length} page{pages.length === 1 ? '' : 's'})
                </h3>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                  Output Filename
                </label>
                <input
                  type="text"
                  value={outputName}
                  onChange={(e) => setOutputName(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:ring-amber-400"
                />
              </div>

              {/* Range & Split */}
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2">
                <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Page Range (select or split, e.g. <code>1-3, 5</code>)
                </label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    placeholder="1-3, 5"
                    value={rangeInput}
                    onChange={(e) => setRangeInput(e.target.value)}
                    className="flex-1 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:ring-amber-400"
                  />
                  <button
                    type="button"
                    disabled={pages.length === 0}
                    onClick={handleSelectRange}
                    className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-semibold text-slate-800 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
                  >
                    Select
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    disabled={busy || pages.length === 0}
                    onClick={() => handleSplitZip('each')}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 py-2 px-2 disabled:opacity-40 cursor-pointer"
                  >
                    <Scissors className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    Split Each (ZIP)
                  </button>
                  <button
                    type="button"
                    disabled={busy || pages.length === 0 || !rangeInput.trim()}
                    onClick={() => handleSplitZip('ranges')}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-[11px] font-semibold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 py-2 px-2 disabled:opacity-40 cursor-pointer"
                  >
                    <Scissors className="w-3.5 h-3.5 text-slate-600 dark:text-slate-400" />
                    Split Ranges (ZIP)
                  </button>
                </div>
              </div>

              {/* Watermark */}
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowWatermark((v) => !v)}
                  className="w-full flex items-center justify-between text-xs font-bold text-slate-800 dark:text-slate-200 cursor-pointer py-1"
                >
                  <span>Watermark {watermark.enabled ? '• On' : ''}</span>
                  <span className="text-[11px] text-slate-400">{showWatermark ? 'Hide' : 'Configure'}</span>
                </button>
                {showWatermark && (
                  <div className="mt-2 space-y-2.5 text-xs">
                    <label className="flex items-center gap-2 font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={watermark.enabled}
                        onChange={(e) =>
                          setWatermark((w) => ({ ...w, enabled: e.target.checked }))
                        }
                      />
                      Apply diagonal watermark
                    </label>
                    <input
                      type="text"
                      value={watermark.text}
                      onChange={(e) => setWatermark((w) => ({ ...w, text: e.target.value }))}
                      placeholder="Watermark text"
                      className="w-full rounded-lg border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-2.5 py-1.5 text-xs"
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <label className="text-[11px] text-slate-600 dark:text-slate-400">
                        Opacity ({Math.round(watermark.opacity * 100)}%)
                        <input
                          type="range"
                          min="0.08"
                          max="0.7"
                          step="0.02"
                          value={watermark.opacity}
                          onChange={(e) =>
                            setWatermark((w) => ({ ...w, opacity: Number(e.target.value) }))
                          }
                          className="w-full"
                        />
                      </label>
                      <label className="text-[11px] text-slate-600 dark:text-slate-400">
                        Color
                        <input
                          type="color"
                          value={watermark.colorHex}
                          onChange={(e) =>
                            setWatermark((w) => ({ ...w, colorHex: e.target.value }))
                          }
                          className="block w-full h-7 rounded border border-slate-300 dark:border-slate-700 dark:bg-slate-950 cursor-pointer"
                        />
                      </label>
                    </div>
                  </div>
                )}
              </div>

              {/* Page Numbers */}
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowPageNums((v) => !v)}
                  className="w-full flex items-center justify-between text-xs font-bold text-slate-800 dark:text-slate-200 cursor-pointer py-1"
                >
                  <span>Page Numbers {pageNumbers.enabled ? '• On' : ''}</span>
                  <span className="text-[11px] text-slate-400">{showPageNums ? 'Hide' : 'Configure'}</span>
                </button>
                {showPageNums && (
                  <div className="mt-2 space-y-2 text-xs">
                    <label className="flex items-center gap-2 font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={pageNumbers.enabled}
                        onChange={(e) =>
                          setPageNumbers((pn) => ({ ...pn, enabled: e.target.checked }))
                        }
                      />
                      Stamp page numbers
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <select
                        value={pageNumbers.position}
                        onChange={(e) =>
                          setPageNumbers((pn) => ({ ...pn, position: e.target.value }))
                        }
                        className="rounded-lg border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-2 py-1.5 text-[11px]"
                      >
                        <option value="bottom-center">Bottom Center</option>
                        <option value="bottom-right">Bottom Right</option>
                        <option value="bottom-left">Bottom Left</option>
                        <option value="top-right">Top Right</option>
                      </select>
                      <select
                        value={pageNumbers.format}
                        onChange={(e) =>
                          setPageNumbers((pn) => ({ ...pn, format: e.target.value }))
                        }
                        className="rounded-lg border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-2 py-1.5 text-[11px]"
                      >
                        <option value="page_n_of_total">Page 1 of N</option>
                        <option value="page_n">Page 1</option>
                        <option value="n_slash_total">1 / N</option>
                        <option value="number">1</option>
                      </select>
                    </div>
                  </div>
                )}
              </div>

              {/* Primary Export Buttons */}
              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
                {selectedIds.size > 0 && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleExportOrganizedPdf(true, false)}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-xl border border-slate-900 bg-white hover:bg-slate-50 text-slate-900 dark:border-slate-600 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-100 font-bold text-xs py-2.5 px-3 transition cursor-pointer disabled:opacity-50"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Extract Selected ({selectedIds.size}) as PDF
                  </button>
                )}

                <button
                  type="button"
                  disabled={busy || pages.length === 0}
                  data-testid="organizer-download-pdf-btn"
                  onClick={() => handleExportOrganizedPdf(false, false)}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-950 font-bold text-xs py-2.5 px-3 shadow-xs transition cursor-pointer disabled:opacity-50"
                >
                  <Download className="w-4 h-4 text-amber-400 dark:text-amber-600" />
                  {busy ? 'Building PDF...' : 'Download PDF'}
                </button>

                {onOpenInFill && (
                  <button
                    type="button"
                    disabled={busy || pages.length === 0}
                    onClick={() => handleExportOrganizedPdf(false, true)}
                    className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs py-2.5 px-3 shadow-xs transition cursor-pointer disabled:opacity-50"
                  >
                    <FileUp className="w-4 h-4" />
                    Open Result in Fill
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* SUB-TAB 2: IMAGES -> PDF                                          */}
      {/* ================================================================= */}
      {subTab === 'img2pdf' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <div className="lg:col-span-8 space-y-4">
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm p-3.5 flex items-center justify-between gap-2">
              <label className="inline-flex items-center gap-1.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs px-3.5 py-2 shadow-xs transition cursor-pointer">
                <Plus className="w-3.5 h-3.5" />
                Add Images (PNG, JPG, WEBP)
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  disabled={busy}
                  onChange={(e) => {
                    if (e.target.files?.length) handleAddImages(e.target.files);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
              </label>

              {imageItems.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    imageItems.forEach((it) => it.previewUrl && URL.revokeObjectURL(it.previewUrl));
                    setImageItems([]);
                  }}
                  className="px-2.5 py-1.5 rounded-lg border border-red-200 text-[11px] font-semibold text-red-700 hover:bg-red-50 dark:border-red-900/70 dark:text-red-400 dark:hover:bg-red-950/50 cursor-pointer"
                >
                  Clear All
                </button>
              )}
            </div>

            <div
              onDragOver={(e) => {
                if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
                  e.preventDefault();
                }
              }}
              onDrop={(e) => {
                if (e.dataTransfer?.files?.length) {
                  e.preventDefault();
                  handleAddImages(e.dataTransfer.files);
                }
              }}
              className={`rounded-2xl border-2 p-4 min-h-[300px] ${
                imageItems.length === 0
                  ? 'border-dashed border-slate-300 bg-white dark:border-slate-700 dark:bg-slate-900 flex flex-col items-center justify-center text-center'
                  : 'border-slate-200/90 bg-white dark:border-slate-800 dark:bg-slate-900 shadow-sm'
              }`}
            >
              {imageItems.length === 0 ? (
                <div className="max-w-sm space-y-2 py-10">
                  <FileImage className="w-10 h-10 text-amber-600 dark:text-amber-400 mx-auto" />
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    Combine photos or scans into one PDF
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Drop PNG, JPG, or WEBP images here, reorder or rotate them, and export a clean PDF.
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                  {imageItems.map((it, idx) => (
                    <div
                      key={it.id}
                      className="rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950/70 p-2 flex flex-col justify-between"
                    >
                      <div className="text-[11px] font-bold text-slate-700 dark:text-slate-200 truncate mb-1">
                        #{idx + 1} • {it.file.name}
                      </div>
                      <div className="aspect-[3/4] bg-white rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden flex items-center justify-center mb-2">
                        <img
                          src={it.previewUrl}
                          alt={it.file.name}
                          style={{ transform: `rotate(${it.rotation}deg)` }}
                          className="max-w-full max-h-full object-contain transition-transform duration-200"
                        />
                      </div>
                      <div className="flex items-center justify-between gap-1">
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => handleMoveImageItem(idx, idx - 1)}
                            disabled={idx === 0}
                            className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 disabled:opacity-30 cursor-pointer"
                          >
                            <ArrowLeft className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleMoveImageItem(idx, idx + 1)}
                            disabled={idx === imageItems.length - 1}
                            className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 disabled:opacity-30 cursor-pointer"
                          >
                            <ArrowRight className="w-3 h-3" />
                          </button>
                        </div>
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => handleRotateImageItem(it.id)}
                            className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer"
                          >
                            <RotateCw className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemoveImageItem(it.id)}
                            className="p-1 rounded hover:bg-red-100 text-red-600 dark:hover:bg-red-950/60 dark:text-red-400 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="lg:col-span-4 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm p-4 space-y-3.5">
            <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-800 dark:text-slate-200">
              Image → PDF Settings
            </h3>

            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                Page Size
              </label>
              <select
                value={imgPageSize}
                onChange={(e) => setImgPageSize(e.target.value)}
                className="w-full rounded-xl border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-3 py-2 text-xs"
              >
                <option value="a4">A4 (Standard)</option>
                <option value="letter">US Letter</option>
                <option value="fit">Fit to Each Image</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                Margin
              </label>
              <select
                value={imgMarginPt}
                onChange={(e) => setImgMarginPt(Number(e.target.value))}
                className="w-full rounded-xl border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-3 py-2 text-xs"
              >
                <option value={0}>No Margin (Full Bleed)</option>
                <option value={18}>Small (18 pt)</option>
                <option value={24}>Standard (24 pt)</option>
                <option value={36}>Wide (36 pt)</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                Output Filename
              </label>
              <input
                type="text"
                value={imgOutputName}
                onChange={(e) => setImgOutputName(e.target.value)}
                className="w-full rounded-xl border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-3 py-2 text-xs"
              />
            </div>

            <div className="pt-2 space-y-2">
              <button
                type="button"
                disabled={busy || imageItems.length === 0}
                onClick={() => handleBuildImagesPdf(false)}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-950 font-bold text-xs py-2.5 px-3 transition cursor-pointer disabled:opacity-50"
              >
                <Download className="w-4 h-4 text-amber-400 dark:text-amber-600" />
                {busy ? 'Creating PDF...' : 'Create & Download PDF'}
              </button>
              {onOpenInFill && (
                <button
                  type="button"
                  disabled={busy || imageItems.length === 0}
                  onClick={() => handleBuildImagesPdf(true)}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs py-2.5 px-3 transition cursor-pointer disabled:opacity-50"
                >
                  <FileUp className="w-4 h-4" />
                  Open in Fill
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* SUB-TAB 3: PDF -> IMAGES                                          */}
      {/* ================================================================= */}
      {subTab === 'pdf2img' && (
        <div className="max-w-2xl mx-auto bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/90 dark:border-slate-800 shadow-sm p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">Export PDF Pages as Images</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Single page downloads directly; multi-page PDFs download as a .zip archive.
              </p>
            </div>
            {activeTemplate && (
              <button
                type="button"
                disabled={busy}
                onClick={handleLoadTemplateForImages}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 px-3 py-2 cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                Use &ldquo;{activeTemplate.name.slice(0, 20)}&rdquo;
              </button>
            )}
          </div>

          <label className="block rounded-2xl border-2 border-dashed border-slate-300 hover:border-amber-400 bg-slate-50/60 dark:border-slate-700 dark:hover:border-amber-400 dark:bg-slate-950/60 p-6 text-center cursor-pointer transition">
            <Upload className="w-7 h-7 text-amber-600 dark:text-amber-400 mx-auto mb-2" />
            <p className="text-xs font-bold text-slate-800 dark:text-slate-200">
              {p2iSource
                ? `${p2iSource.name} (${p2iSource.pageCount} page${p2iSource.pageCount === 1 ? '' : 's'})`
                : 'Choose a PDF file to export as images'}
            </p>
            <input
              type="file"
              accept="application/pdf,.pdf"
              disabled={busy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleLoadPdfForImages(f, f.name);
                e.target.value = '';
              }}
              className="hidden"
            />
          </label>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">Format</label>
              <select
                value={p2iFormat}
                onChange={(e) => setP2iFormat(e.target.value)}
                className="w-full rounded-xl border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-3 py-2 text-xs"
              >
                <option value="png">PNG (Lossless)</option>
                <option value="jpeg">JPG (Compact)</option>
                <option value="webp">WEBP (Modern)</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                Resolution
              </label>
              <select
                value={p2iScale}
                onChange={(e) => setP2iScale(Number(e.target.value))}
                className="w-full rounded-xl border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 px-3 py-2 text-xs"
              >
                <option value={1.5}>Standard (1.5x)</option>
                <option value={2}>High (2x)</option>
                <option value={3}>Ultra (3x)</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-1">
                Pages (blank = all)
              </label>
              <input
                type="text"
                placeholder="e.g. 1-3, 5"
                value={p2iRange}
                onChange={(e) => setP2iRange(e.target.value)}
                className="w-full rounded-xl border border-slate-300 bg-white text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500 px-3 py-2 text-xs"
              />
            </div>
          </div>

          {p2iProgress && (
            <div className="space-y-1">
              <div className="flex justify-between text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                <span>Rendering pages...</span>
                <span>
                  {p2iProgress.done} / {p2iProgress.total}
                </span>
              </div>
              <div className="h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-amber-400 transition-all"
                  style={{
                    width: `${Math.round((p2iProgress.done / Math.max(1, p2iProgress.total)) * 100)}%`,
                  }}
                />
              </div>
            </div>
          )}

          <button
            type="button"
            disabled={busy || !p2iSource}
            onClick={handleExportPdfToImages}
            className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-950 font-bold text-xs py-3 px-4 transition cursor-pointer disabled:opacity-50"
          >
            <Download className="w-4 h-4 text-amber-400 dark:text-amber-600" />
            {busy ? 'Rendering Images...' : 'Export & Download Images'}
          </button>
        </div>
      )}
    </div>
  );
}
