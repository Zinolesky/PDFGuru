import { useEffect, useState } from 'react';
import { apiFetch, apiUrl } from './apiClient';

const DB_NAME = 'pdfguru_client_cache_v1';
const DB_VERSION = 1;
const STORE_NAME = 'templates';
const MAX_CACHED_TEMPLATES = 15;
const DRAFT_PREFIX = 'pdfguru_draft_v3_';

const memoryStore = new Map();
let dbPromise = null;

function hashFilenameToNegativeId(pdfFilename) {
  const s = String(pdfFilename || '');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  const abs = Math.abs(h);
  return -(abs === 0 ? 1 : abs);
}

function openCacheDb() {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'pdf_filename' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

async function idbGet(key) {
  const db = await openCacheDb();
  if (!db) return memoryStore.get(key) || null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result || memoryStore.get(key) || null);
      req.onerror = () => resolve(memoryStore.get(key) || null);
    } catch {
      resolve(memoryStore.get(key) || null);
    }
  });
}

async function idbPut(record) {
  if (!record?.pdf_filename) return;
  memoryStore.set(record.pdf_filename, record);
  const db = await openCacheDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbGetAll() {
  const db = await openCacheDb();
  if (!db) {
    return Array.from(memoryStore.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        const merged = new Map();
        rows.forEach((r) => {
          if (r?.pdf_filename) merged.set(r.pdf_filename, r);
        });
        memoryStore.forEach((r, k) => {
          if (!merged.has(k) || (r.updatedAt || 0) > (merged.get(k)?.updatedAt || 0)) {
            merged.set(k, r);
          }
        });
        resolve(
          Array.from(merged.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        );
      };
      req.onerror = () => {
        resolve(
          Array.from(memoryStore.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        );
      };
    } catch {
      resolve(
        Array.from(memoryStore.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      );
    }
  });
}

async function idbDelete(key) {
  memoryStore.delete(key);
  const db = await openCacheDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function pruneOldRecords() {
  try {
    const all = await idbGetAll();
    if (all.length <= MAX_CACHED_TEMPLATES) return;
    const toRemove = all.slice(MAX_CACHED_TEMPLATES);
    for (const item of toRemove) {
      await idbDelete(item.pdf_filename);
    }
  } catch {
    // ignore pruning errors
  }
}

export async function saveCachedTemplate(template, pdfBlob = null, scrapedContent = null) {
  if (!template?.pdf_filename) return null;
  try {
    const existing = (await idbGet(template.pdf_filename)) || {};
    const record = {
      pdf_filename: template.pdf_filename,
      localId:
        typeof existing.localId === 'number' && existing.localId < 0
          ? existing.localId
          : typeof template.id === 'number' && template.id < 0
            ? template.id
            : hashFilenameToNegativeId(template.pdf_filename),
      serverId:
        typeof template.id === 'number' && template.id > 0
          ? template.id
          : existing.serverId ?? null,
      name: template.name || existing.name || 'Document',
      blob_url: template.blob_url || existing.blob_url || null,
      blob_pathname: template.blob_pathname || existing.blob_pathname || null,
      page_count: template.page_count || existing.page_count || 1,
      analysis_method: template.analysis_method || existing.analysis_method || 'manual',
      analysis_summary:
        template.analysis_summary !== undefined
          ? template.analysis_summary
          : existing.analysis_summary ?? null,
      created_at: template.created_at || existing.created_at || new Date().toISOString(),
      mappings: Array.isArray(template.mappings)
        ? template.mappings.map((m) => ({ ...m }))
        : existing.mappings || [],
      pdfBlob: pdfBlob || existing.pdfBlob || null,
      scrapedContent:
        scrapedContent !== null && scrapedContent !== undefined
          ? scrapedContent
          : existing.scrapedContent ?? null,
      updatedAt: Date.now(),
    };
    await idbPut(record);
    await pruneOldRecords();
    return record;
  } catch {
    return null;
  }
}

export async function updateCachedTemplateMappings(pdfFilename, mappings) {
  if (!pdfFilename) return null;
  try {
    const existing = await idbGet(pdfFilename);
    if (!existing) return null;
    const next = {
      ...existing,
      mappings: Array.isArray(mappings) ? mappings.map((m) => ({ ...m })) : [],
      updatedAt: Date.now(),
    };
    await idbPut(next);
    return next;
  } catch {
    return null;
  }
}

export async function updateCachedTemplateScraped(pdfFilename, scrapedContent) {
  if (!pdfFilename || !scrapedContent) return null;
  try {
    const existing = await idbGet(pdfFilename);
    if (!existing) return null;
    const next = {
      ...existing,
      scrapedContent,
      updatedAt: Date.now(),
    };
    await idbPut(next);
    return next;
  } catch {
    return null;
  }
}

export async function updateCachedTemplateBlobMeta(pdfFilename, blobUrl, blobPathname) {
  if (!pdfFilename) return null;
  try {
    const existing = await idbGet(pdfFilename);
    if (!existing) return null;
    const next = {
      ...existing,
      blob_url: blobUrl || existing.blob_url || null,
      blob_pathname: blobPathname || existing.blob_pathname || null,
      updatedAt: Date.now(),
    };
    await idbPut(next);
    return next;
  } catch {
    return null;
  }
}

export async function getCachedTemplate(pdfFilename) {
  if (!pdfFilename) return null;
  return idbGet(pdfFilename);
}

export async function getCachedTemplatePdf(pdfFilename) {
  if (!pdfFilename) return null;
  const rec = await idbGet(pdfFilename);
  return rec?.pdfBlob || null;
}

export async function listCachedTemplates() {
  return idbGetAll();
}

export async function deleteCachedTemplate(pdfFilename) {
  if (!pdfFilename) return;
  await idbDelete(pdfFilename);
}

export function getTemplateDraftStorageKey(template) {
  if (template?.pdf_filename) {
    return `${DRAFT_PREFIX}fn_${template.pdf_filename}`;
  }
  return `${DRAFT_PREFIX}${template?.id ?? 'default'}`;
}

export function readTemplateDraft(template) {
  if (!template) return {};
  try {
    const primaryKey = getTemplateDraftStorageKey(template);
    let raw = localStorage.getItem(primaryKey);
    if (!raw && template.id != null && template.id > 0) {
      raw = localStorage.getItem(`${DRAFT_PREFIX}${template.id}`);
    }
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function writeTemplateDraft(template, formData) {
  if (!template) return;
  const key = getTemplateDraftStorageKey(template);
  try {
    const hasAny = Object.values(formData || {}).some(
      (v) => v !== null && v !== undefined && String(v).trim() !== ''
    );
    if (hasAny) {
      localStorage.setItem(key, JSON.stringify(formData));
    } else {
      localStorage.removeItem(key);
      if (template.id != null && template.id > 0) {
        localStorage.removeItem(`${DRAFT_PREFIX}${template.id}`);
      }
    }
  } catch {
    // ignore storage quota errors
  }
}

export function clearTemplateDraft(template) {
  if (!template) return;
  try {
    localStorage.removeItem(getTemplateDraftStorageKey(template));
    if (template.id != null && template.id > 0) {
      localStorage.removeItem(`${DRAFT_PREFIX}${template.id}`);
    }
  } catch {
    // ignore
  }
}

export function migrateTemplateDraft(oldTemplate, newTemplate) {
  if (!oldTemplate || !newTemplate) return;
  try {
    const data = readTemplateDraft(oldTemplate);
    if (data && Object.keys(data).length > 0) {
      writeTemplateDraft(newTemplate, data);
      if (oldTemplate.pdf_filename && oldTemplate.pdf_filename !== newTemplate.pdf_filename) {
        localStorage.removeItem(getTemplateDraftStorageKey(oldTemplate));
      }
    }
  } catch {
    // ignore
  }
}

export async function fetchTemplatePdfFile(template) {
  if (!template) return null;
  const safeName = `${template.name || 'document'}.pdf`;

  if (template.pdf_filename) {
    try {
      const cachedBlob = await getCachedTemplatePdf(template.pdf_filename);
      if (cachedBlob && cachedBlob.size > 0) {
        return new File([cachedBlob], safeName, { type: 'application/pdf' });
      }
    } catch {
      // fall through to network sources
    }
  }

  if (template.blob_pathname) {
    try {
      const res = await apiFetch(
        `/api/blob-url?pathname=${encodeURIComponent(template.blob_pathname)}`
      );
      if (res.ok) {
        const blob = await res.blob();
        if (blob.size > 0) {
          if (template.pdf_filename) {
            await saveCachedTemplate(template, blob);
          }
          return new File([blob], safeName, { type: 'application/pdf' });
        }
      }
    } catch {
      // fall through
    }
  }

  if (!template.isLocalFallback && template.id > 0) {
    try {
      const res = await apiFetch(`/api/templates/${template.id}/pdf`);
      if (res.ok) {
        const blob = await res.blob();
        if (blob.size > 0) {
          if (template.pdf_filename) {
            await saveCachedTemplate(template, blob);
          }
          return new File([blob], safeName, { type: 'application/pdf' });
        }
      }
    } catch {
      // return null
    }
  }

  return null;
}

export function useTemplatePdfSource(activeTemplate, pageNumber = 1) {
  const [state, setState] = useState({
    pdfUrl: null,
    fallbackImageUrl: null,
    isLocal: false,
  });

  useEffect(() => {
    let cancelled = false;
    let objectUrl = null;

    if (!activeTemplate) {
      setState({ pdfUrl: null, fallbackImageUrl: null, isLocal: false });
      return undefined;
    }

    const serverPdfUrl =
      !activeTemplate.isLocalFallback && activeTemplate.id > 0
        ? apiUrl(`/api/templates/${activeTemplate.id}/pdf`)
        : activeTemplate.blob_pathname
          ? apiUrl(`/api/blob-url?pathname=${encodeURIComponent(activeTemplate.blob_pathname)}`)
          : null;

    const serverFallbackImg =
      !activeTemplate.isLocalFallback && activeTemplate.id > 0
        ? apiUrl(`/api/templates/${activeTemplate.id}/page-image/${pageNumber}`)
        : null;

    setState({
      pdfUrl: serverPdfUrl,
      fallbackImageUrl: serverFallbackImg,
      isLocal: Boolean(activeTemplate.isLocalFallback),
    });

    if (activeTemplate.pdf_filename) {
      (async () => {
        try {
          const cachedBlob = await getCachedTemplatePdf(activeTemplate.pdf_filename);
          if (!cancelled && cachedBlob && cachedBlob.size > 0) {
            objectUrl = URL.createObjectURL(cachedBlob);
            setState({
              pdfUrl: objectUrl,
              fallbackImageUrl: serverFallbackImg,
              isLocal: true,
            });
          }
        } catch {
          // keep server URL fallback
        }
      })();
    }

    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [
    activeTemplate?.id,
    activeTemplate?.pdf_filename,
    activeTemplate?.blob_pathname,
    activeTemplate?.isLocalFallback,
    pageNumber,
  ]);

  return state;
}

export async function parseApiErrorMessage(res, fallbackMessage = 'Request failed') {
  try {
    const rawText = await res.text();
    if (!rawText) return fallbackMessage;
    try {
      const parsed = JSON.parse(rawText);
      if (typeof parsed?.detail === 'string' && parsed.detail.trim()) {
        return parsed.detail.trim();
      }
      if (typeof parsed?.error === 'string' && parsed.error.trim()) {
        return parsed.error.trim();
      }
    } catch {
      return rawText.slice(0, 300);
    }
    return rawText.slice(0, 300);
  } catch {
    return fallbackMessage;
  }
}
