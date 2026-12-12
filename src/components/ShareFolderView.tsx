import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { auth } from '../firebase';
import {
  downloadCompanyDriveFile,
} from '../services/driveService';
import {
  buildShareStoragePath,
  deleteFirebaseStorageFile,
  downloadFirebaseStorageFile,
  fetchFirebaseStorageBlob,
  FirebaseStorageSetupError,
  formatFileSize,
  getCachedFileBlob,
  getConfiguredStorageFolderUri,
  getInAppPreviewKind,
  InAppPreviewKind,
  inferMimeTypeFromFileName,
  invalidateCachedFileBlob,
  isFirebaseStoragePath,
  isSafeHttpUrl,
  replaceFirebaseStorageFile,
  uploadFileToFirebaseStorage,
} from '../services/firebaseStorageService';
import {
  DirectoryEntry,
  isDeveloperRole,
  ShareAccessScope,
  SHARED_FILE_CATEGORIES,
  SharedFileDoc,
  SharedFolderDoc,
} from '../types';
import { logAuditEvent } from '../services/firestoreService';
import { randomId } from '../utils/crypto';

interface ShareFolderViewProps {
  me: DirectoryEntry;
  firebaseUid: string;
  isAdmin: boolean;
  directory: DirectoryEntry[];
  branches: string[];
  locations: string[];
  sharedFolders: SharedFolderDoc[];
  sharedFiles: SharedFileDoc[];
  onCreateFolderRecord: (params: {
    name: string;
    parentId: string;
    driveFolderId: string;
    driveUrl: string;
    branch: string;
    location: string;
    accessScope: ShareAccessScope;
    allowedEmpIds: string[];
    description: string;
  }) => Promise<string>;
  onUpdateFolderRecord: (params: {
    folder: SharedFolderDoc;
    name: string;
    parentId?: string;
    branch: string;
    location: string;
    accessScope: ShareAccessScope;
    allowedEmpIds: string[];
    description: string;
  }) => Promise<void>;
  onDeleteFolderRecord: (folder: SharedFolderDoc) => Promise<void>;
  onCreateFileRecord: (params: {
    fileId?: string;
    folderId: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    driveFileId: string;
    webViewLink: string;
    webContentLink: string;
    branch: string;
    location: string;
    category: string;
    description: string;
    accessScope: ShareAccessScope;
    allowedEmpIds: string[];
    allowDownload: boolean;
  }) => Promise<string>;
  onUpdateFileRecord: (params: {
    file: SharedFileDoc;
    name: string;
    folderId: string;
    branch: string;
    location: string;
    category: string;
    description: string;
    accessScope: ShareAccessScope;
    allowedEmpIds: string[];
    allowDownload: boolean;
    sizeBytes?: number;
    mimeType?: string;
    driveFileId?: string;
    webViewLink?: string;
    webContentLink?: string;
  }) => Promise<void>;
  onDeleteFileRecord: (file: SharedFileDoc, removedFromDrive: boolean) => Promise<void>;
  onToast: (msg: string) => void;
  onAskAgent?: (initialPrompt: string) => void;
}

interface ParsedSheetPreview {
  name: string;
  rows: string[][];
  totalRows: number;
}

type SortField = 'name' | 'date' | 'size';
type SortDir = 'asc' | 'desc';

interface QueuedUploadItem {
  file: File;
  relativePath: string;
}

interface ExtractedUploadPayload {
  files: QueuedUploadItem[];
  folders: string[];
}

function normalizeRelativePath(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .join('/');
}

async function traverseFileTree(
  item: FileSystemEntry,
  parentPath = ''
): Promise<ExtractedUploadPayload> {
  const files: QueuedUploadItem[] = [];
  const folders: string[] = [];

  if (item.isFile) {
    try {
      const file = await new Promise<File>((resolve, reject) => {
        (item as FileSystemFileEntry).file(resolve, reject);
      });
      const relativePath = normalizeRelativePath(parentPath ? `${parentPath}/${file.name}` : file.name);
      if (relativePath) {
        files.push({ file, relativePath });
      }
    } catch {
      // Ignore unreadable file entries
    }
  } else if (item.isDirectory) {
    const dirPath = normalizeRelativePath(parentPath ? `${parentPath}/${item.name}` : item.name);
    if (dirPath) {
      folders.push(dirPath);
    }
    const dirReader = (item as FileSystemDirectoryEntry).createReader();
    const readAllEntries = async (): Promise<FileSystemEntry[]> => {
      const entries: FileSystemEntry[] = [];
      try {
        let batch = await new Promise<FileSystemEntry[]>((res, rej) =>
          dirReader.readEntries(res, rej)
        );
        while (batch.length > 0) {
          entries.push(...batch);
          batch = await new Promise<FileSystemEntry[]>((res, rej) =>
            dirReader.readEntries(res, rej)
          );
        }
      } catch {
        // Ignore read errors
      }
      return entries;
    };
    const entries = await readAllEntries();
    for (const entry of entries) {
      const sub = await traverseFileTree(entry, dirPath);
      files.push(...sub.files);
      folders.push(...sub.folders);
    }
  }

  return { files, folders };
}

function extractFromFileList(fileList: FileList | File[]): ExtractedUploadPayload {
  const files: QueuedUploadItem[] = [];
  const folderSet = new Set<string>();

  Array.from(fileList).forEach((file) => {
    const rel = normalizeRelativePath(file.webkitRelativePath || file.name);
    if (!rel) return;
    files.push({ file, relativePath: rel });
    const parts = rel.split('/');
    let acc = '';
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      folderSet.add(acc);
    }
  });

  return { files, folders: Array.from(folderSet) };
}

async function extractFromDataTransfer(dt: DataTransfer): Promise<ExtractedUploadPayload> {
  const entries: FileSystemEntry[] = [];
  if (dt.items && dt.items.length > 0) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i];
      if (item.kind !== 'file') continue;
      const entry =
        item.webkitGetAsEntry?.() ||
        (item as DataTransferItem & { getAsEntry?: () => FileSystemEntry | null }).getAsEntry?.();
      if (entry) {
        entries.push(entry);
      }
    }
  }
  const fallbackFiles = dt.files ? Array.from(dt.files) : [];

  if (entries.length > 0) {
    const files: QueuedUploadItem[] = [];
    const folderSet = new Set<string>();
    for (const entry of entries) {
      const res = await traverseFileTree(entry);
      files.push(...res.files);
      res.folders.forEach((f) => folderSet.add(f));
    }
    if (files.length > 0 || folderSet.size > 0) {
      return { files, folders: Array.from(folderSet) };
    }
  }

  return extractFromFileList(fallbackFiles);
}

function fdate(ts?: { toDate: () => Date } | number): string {
  if (!ts) return 'Just now';
  try {
    const d = typeof ts === 'number' ? new Date(ts) : ts.toDate();
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return '5 Dec 2026';
  }
}

function ext(name: string): string {
  return (name.split('.').pop() || '').toLowerCase();
}

function getFileIconColorAndLabel(fileName: string): [string, string] {
  const e = ext(fileName);
  const m: Record<string, string> = {
    pdf: '#dc2626',
    doc: '#2563eb',
    docx: '#2563eb',
    xls: '#16a34a',
    xlsx: '#16a34a',
    xlsm: '#16a34a',
    csv: '#16a34a',
    png: '#9333ea',
    jpg: '#9333ea',
    jpeg: '#9333ea',
    gif: '#9333ea',
    webp: '#9333ea',
    zip: '#b45309',
    rar: '#b45309',
    '7z': '#b45309',
    txt: '#64748b',
    md: '#64748b',
    ppt: '#ea580c',
    pptx: '#ea580c',
    html: '#ea580c',
    json: '#ca8a04',
    js: '#ca8a04',
    ts: '#ca8a04',
    py: '#ca8a04',
    xml: '#ca8a04',
    mp4: '#0891b2',
    mov: '#0891b2',
    webm: '#0891b2',
    mp3: '#db2777',
    wav: '#db2777',
    ogg: '#db2777',
    svg: '#9333ea',
  };
  return [m[e] || '#475569', (e || 'FILE').slice(0, 4).toUpperCase()];
}

const FOLDER_SVG_TEMPLATE = (hasChildren: boolean) =>
  `<svg viewBox="0 0 64 52"><path d="M4 8a4 4 0 0 1 4-4h14l6 6h28a4 4 0 0 1 4 4v30a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" fill="#2a56c6"/>${
    hasChildren
      ? '<rect x="10" y="12" width="44" height="14" rx="2" fill="#fff" opacity=".92"/><rect x="14" y="16" width="22" height="2.5" rx="1" fill="#b9c8ee"/><rect x="14" y="21" width="30" height="2.5" rx="1" fill="#d5def5"/>'
      : ''
  }<path d="M4 22a4 4 0 0 1 4-4h48a4 4 0 0 1 4 4v22a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" fill="#4f86f2"/><path d="M4 22a4 4 0 0 1 4-4h48a4 4 0 0 1 4 4v3H4z" fill="#fff" opacity=".18"/></svg>`;

export const ShareFolderView: React.FC<ShareFolderViewProps> = ({
  me,
  firebaseUid,
  isAdmin,
  directory,
  branches,
  locations,
  sharedFolders,
  sharedFiles,
  onCreateFolderRecord,
  onUpdateFolderRecord,
  onDeleteFolderRecord,
  onCreateFileRecord,
  onUpdateFileRecord,
  onDeleteFileRecord,
  onToast,
  onAskAgent,
}) => {
  const isDeveloper = isDeveloperRole(me.role);
  const storageFolderUri = getConfiguredStorageFolderUri();

  const rootContainerRef = useRef<HTMLDivElement>(null);
  const directFileInputRef = useRef<HTMLInputElement>(null);
  const directFolderInputRef = useRef<HTMLInputElement>(null);

  const [currentFolderId, setCurrentFolderId] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortField, setSortField] = useState<SortField>('name');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');

  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [lastSelectedKey, setLastSelectedKey] = useState<string | null>(null);

  // AI Knowledge status
  const [processedFilesMap, setProcessedFilesMap] = useState<
    Map<string, { summary: string; fileType: string }>
  >(new Map());

  // Upload state
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    index: number;
    total: number;
    fileName: string;
    percent: number;
    bytesTransferred: number;
    totalBytes: number;
  } | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);

  // Modals
  const [folderModal, setFolderModal] = useState<{
    mode: 'create' | 'edit';
    folder?: SharedFolderDoc;
  } | null>(null);
  const [folderNameDraft, setFolderNameDraft] = useState('');
  const [folderAccessScope, setFolderAccessScope] = useState<ShareAccessScope>('all');
  const [folderBranch, setFolderBranch] = useState('All');
  const [folderLocation, setFolderLocation] = useState('All');
  const [folderAllowedEmpIds, setFolderAllowedEmpIds] = useState<string[]>([]);
  const [folderDesc, setFolderDesc] = useState('');
  const [folderErr, setFolderErr] = useState<string | null>(null);
  const [folderAdvOpen, setFolderAdvOpen] = useState(false);

  // Rename File / Folder modal
  const [renameModalItem, setRenameModalItem] = useState<
    | { kind: 'folder'; folder: SharedFolderDoc }
    | { kind: 'file'; file: SharedFileDoc }
    | null
  >(null);
  const [renameDraft, setRenameDraft] = useState('');

  // Delete Confirmation modal
  const [deleteTarget, setDeleteTarget] = useState<
    | { kind: 'single'; item: { kind: 'folder'; folder: SharedFolderDoc } | { kind: 'file'; file: SharedFileDoc } }
    | { kind: 'bulk'; files: SharedFileDoc[]; folders: SharedFolderDoc[]; skippedCount: number }
    | null
  >(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteProgress, setDeleteProgress] = useState<{ done: number; total: number; label: string } | null>(null);

  // File Preview Modal
  const [viewerFile, setViewerFile] = useState<SharedFileDoc | null>(null);
  const [viewerKind, setViewerKind] = useState<InAppPreviewKind>('binary');
  const [viewerLoading, setViewerLoading] = useState(false);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const [viewerPreviewUrl, setViewerPreviewUrl] = useState<string | null>(null);
  const [viewerText, setViewerText] = useState('');
  const [viewerDraftText, setViewerDraftText] = useState('');
  const [viewerEditingText, setViewerEditingText] = useState(false);
  const [viewerConfirmSaveText, setViewerConfirmSaveText] = useState(false);
  const [viewerSavingText, setViewerSavingText] = useState(false);
  const [viewerSheets, setViewerSheets] = useState<ParsedSheetPreview[]>([]);
  const [viewerSheetIdx, setViewerSheetIdx] = useState(0);
  const viewerObjectUrlRef = useRef<string | null>(null);
  const viewerReqIdRef = useRef(0);
  const viewerDirectFallbackTriedRef = useRef(false);

  // Drag over state for dropzone & folder cards
  const [dropzoneOver, setDropzoneOver] = useState(false);
  const [dragTargetFolderId, setDragTargetFolderId] = useState<string | null>(null);
  const dropDepthRef = useRef(0);

  useEffect(() => {
    return () => {
      if (viewerObjectUrlRef.current) {
        URL.revokeObjectURL(viewerObjectUrlRef.current);
        viewerObjectUrlRef.current = null;
      }
    };
  }, []);

  const canViewFolder = (f: SharedFolderDoc): boolean => {
    if (isAdmin) return true;
    if (f.createdByEmpId === me.empId || f.createdByUid === firebaseUid) return true;
    if (f.accessScope === 'all') return true;
    if (f.accessScope === 'branch') {
      return f.branch === 'All' || me.branch === 'All' || f.branch === me.branch;
    }
    if (f.accessScope === 'location') {
      return f.location === 'All' || me.location === 'All' || f.location === me.location;
    }
    if (f.accessScope === 'selected') {
      return (f.allowedEmpIds || []).includes(me.empId);
    }
    return false;
  };

  const canViewFile = (f: SharedFileDoc): boolean => {
    if (isAdmin) return true;
    if (f.uploadedByEmpId === me.empId || f.uploadedByUid === firebaseUid) return true;
    if (f.accessScope === 'all') return true;
    if (f.accessScope === 'branch') {
      return f.branch === 'All' || me.branch === 'All' || f.branch === me.branch;
    }
    if (f.accessScope === 'location') {
      return f.location === 'All' || me.location === 'All' || f.location === me.location;
    }
    if (f.accessScope === 'selected') {
      return (f.allowedEmpIds || []).includes(me.empId);
    }
    return false;
  };

  const canManageFolder = (f: SharedFolderDoc): boolean =>
    isAdmin || f.createdByUid === firebaseUid || f.createdByEmpId === me.empId;

  const canManageFile = (f: SharedFileDoc): boolean =>
    isAdmin || f.uploadedByUid === firebaseUid || f.uploadedByEmpId === me.empId;

  const visibleFolders = useMemo(() => sharedFolders.filter(canViewFolder), [sharedFolders, isAdmin, me.empId, me.branch, me.location, firebaseUid]);
  const visibleFiles = useMemo(() => sharedFiles.filter(canViewFile), [sharedFiles, isAdmin, me.empId, me.branch, me.location, firebaseUid]);

  const folderMap = useMemo(() => {
    const m = new Map<string, SharedFolderDoc>();
    visibleFolders.forEach((f) => m.set(f.folderId, f));
    return m;
  }, [visibleFolders]);

  const fileMap = useMemo(() => {
    const m = new Map<string, SharedFileDoc>();
    visibleFiles.forEach((f) => m.set(f.fileId, f));
    return m;
  }, [visibleFiles]);

  const syncAiKnowledge = useCallback(async () => {
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) return;

      const res = await fetch('/api/share/processed-files', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = (await res.json()) as {
          count: number;
          files: Array<{ fileId: string; summary: string; fileType: string }>;
        };
        const nextMap = new Map<string, { summary: string; fileType: string }>();
        for (const pf of data.files || []) {
          nextMap.set(pf.fileId, { summary: pf.summary, fileType: pf.fileType });
        }
        setProcessedFilesMap(nextMap);
      }

      if (visibleFiles.length > 0) {
        void fetch('/api/share/sync-all', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            files: visibleFiles.map((f) => ({
              fileId: f.fileId,
              fileName: f.name,
              folderId: f.folderId,
              folderName: folderMap.get(f.folderId)?.name || 'Share Folder',
              mimeType: f.mimeType,
              sizeBytes: f.sizeBytes,
              storagePath: f.driveFileId,
              downloadUrl: f.webViewLink || f.webContentLink,
            })),
          }),
        }).then(async (syncRes) => {
          if (syncRes.ok) {
            const syncData = (await syncRes.json()) as { totalReady: number };
            if (syncData.totalReady) {
              const refreshRes = await fetch('/api/share/processed-files', {
                headers: { Authorization: `Bearer ${token}` },
              });
              if (refreshRes.ok) {
                const refreshed = (await refreshRes.json()) as {
                  files: Array<{ fileId: string; summary: string; fileType: string }>;
                };
                const nextMap = new Map<string, { summary: string; fileType: string }>();
                for (const pf of refreshed.files || []) {
                  nextMap.set(pf.fileId, { summary: pf.summary, fileType: pf.fileType });
                }
                setProcessedFilesMap(nextMap);
              }
            }
          }
        });
      }
    } catch (err) {
      console.warn('[ShareFolder] AI Knowledge sync error:', err);
    }
  }, [visibleFiles, folderMap]);

  useEffect(() => {
    void syncAiKnowledge();
  }, [syncAiKnowledge]);

  const subFolders = useMemo(() => {
    return visibleFolders.filter((f) => f.parentId === currentFolderId);
  }, [visibleFolders, currentFolderId]);

  const folderFiles = useMemo(() => {
    if (!currentFolderId) return [];
    return visibleFiles.filter((f) => f.folderId === currentFolderId);
  }, [visibleFiles, currentFolderId]);

  // Total folder size in bytes (recursive)
  const getFolderSizeBytes = useCallback(
    (folderId: string): number => {
      const childrenFolders = visibleFolders.filter((f) => f.parentId === folderId);
      const directFiles = visibleFiles.filter((f) => f.folderId === folderId);
      const filesBytes = directFiles.reduce((sum, f) => sum + (f.sizeBytes || 0), 0);
      const subBytes = childrenFolders.reduce((sum, cf) => sum + getFolderSizeBytes(cf.folderId), 0);
      return filesBytes + subBytes;
    },
    [visibleFolders, visibleFiles]
  );

  const getFolderItemCount = useCallback(
    (folderId: string): number => {
      const childrenFolders = visibleFolders.filter((f) => f.parentId === folderId);
      const directFiles = visibleFiles.filter((f) => f.folderId === folderId);
      const subCount = childrenFolders.reduce((sum, cf) => sum + getFolderItemCount(cf.folderId), 0);
      return directFiles.length + childrenFolders.length + subCount;
    },
    [visibleFolders, visibleFiles]
  );

  // Breadcrumbs chain
  const breadcrumbChain = useMemo(() => {
    const chain: { id: string; name: string }[] = [];
    let cur = currentFolderId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const fld = folderMap.get(cur);
      if (!fld) break;
      chain.unshift({ id: fld.folderId, name: fld.name });
      cur = fld.parentId;
    }
    return chain;
  }, [currentFolderId, folderMap]);

  // Filtered & Sorted items in current folder
  const displayedItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filteredFolders = subFolders.filter((f) => !q || f.name.toLowerCase().includes(q));
    const filteredFiles = folderFiles.filter((fl) => !q || fl.name.toLowerCase().includes(q));

    const combined: Array<{ type: 'folder'; data: SharedFolderDoc } | { type: 'file'; data: SharedFileDoc }> = [
      ...filteredFolders.map((f) => ({ type: 'folder' as const, data: f })),
      ...filteredFiles.map((fl) => ({ type: 'file' as const, data: fl })),
    ];

    combined.sort((a, b) => {
      // Folders always before files
      if (a.type !== b.type) {
        return a.type === 'folder' ? -1 : 1;
      }
      const dir = sortDir === 'asc' ? 1 : -1;
      if (sortField === 'name') {
        return a.data.name.localeCompare(b.data.name, undefined, { numeric: true }) * dir;
      }
      if (sortField === 'date') {
        const tA = a.data.createdAt?.toMillis?.() || 0;
        const tB = b.data.createdAt?.toMillis?.() || 0;
        return (tA - tB) * dir;
      }
      if (sortField === 'size') {
        const sA = a.type === 'folder' ? getFolderSizeBytes(a.data.folderId) : a.data.sizeBytes || 0;
        const sB = b.type === 'folder' ? getFolderSizeBytes(b.data.folderId) : b.data.sizeBytes || 0;
        return (sA - sB) * dir;
      }
      return 0;
    });

    return combined;
  }, [subFolders, folderFiles, searchQuery, sortField, sortDir, getFolderSizeBytes]);

  // Selection keys helper
  const makeKey = (type: 'folder' | 'file', id: string) => `${type}:${id}`;

  const selectedCount = selectedKeys.size;

  const handleCheckboxToggle = (type: 'folder' | 'file', id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const key = makeKey(type, id);
    const newSet = new Set(selectedKeys);
    if (e.shiftKey && lastSelectedKey) {
      const allKeys = displayedItems.map((it) =>
        makeKey(it.type, it.type === 'folder' ? it.data.folderId : it.data.fileId)
      );
      const idx1 = allKeys.indexOf(lastSelectedKey);
      const idx2 = allKeys.indexOf(key);
      if (idx1 >= 0 && idx2 >= 0) {
        const start = Math.min(idx1, idx2);
        const end = Math.max(idx1, idx2);
        for (let i = start; i <= end; i++) {
          newSet.add(allKeys[i]);
        }
      } else if (newSet.has(key)) {
        newSet.delete(key);
      } else {
        newSet.add(key);
      }
    } else {
      if (newSet.has(key)) newSet.delete(key);
      else newSet.add(key);
    }
    setLastSelectedKey(key);
    setSelectedKeys(newSet);
  };

  const handleCardClick = (type: 'folder' | 'file', id: string, e: React.MouseEvent) => {
    const key = makeKey(type, id);
    const newSet = new Set(selectedKeys);

    if (e.shiftKey && lastSelectedKey) {
      const allKeys = displayedItems.map((it) =>
        makeKey(it.type, it.type === 'folder' ? it.data.folderId : it.data.fileId)
      );
      const idx1 = allKeys.indexOf(lastSelectedKey);
      const idx2 = allKeys.indexOf(key);
      if (idx1 >= 0 && idx2 >= 0) {
        const start = Math.min(idx1, idx2);
        const end = Math.max(idx1, idx2);
        for (let i = start; i <= end; i++) {
          newSet.add(allKeys[i]);
        }
      } else {
        newSet.add(key);
      }
      setLastSelectedKey(key);
      setSelectedKeys(newSet);
      return;
    }

    if (e.ctrlKey || e.metaKey || selectedKeys.size > 0) {
      if (newSet.has(key)) newSet.delete(key);
      else newSet.add(key);
      setLastSelectedKey(key);
      setSelectedKeys(newSet);
      return;
    }

    // Single click on folder when nothing is selected opens the folder immediately (matching HTML)
    if (type === 'folder') {
      setCurrentFolderId(id);
      setSelectedKeys(new Set());
      setSearchQuery('');
      return;
    }

    // Single click on file selects it
    newSet.clear();
    newSet.add(key);
    setLastSelectedKey(key);
    setSelectedKeys(newSet);
  };

  const handleSelectAll = () => {
    const all = new Set<string>();
    displayedItems.forEach((it) => {
      all.add(makeKey(it.type, it.type === 'folder' ? it.data.folderId : it.data.fileId));
    });
    setSelectedKeys(all);
  };

  const handleClearSelection = () => {
    setSelectedKeys(new Set());
    setLastSelectedKey(null);
  };

  // Keyboard navigation & shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!rootContainerRef.current?.offsetParent) return;
      if (document.querySelector('.sf-ov.show')) return; // Modal open
      if (/INPUT|TEXTAREA|SELECT/.test((e.target as HTMLElement)?.tagName)) return;

      if (e.key === 'Backspace') {
        if (currentFolderId) {
          e.preventDefault();
          const parentFolder = folderMap.get(currentFolderId);
          setCurrentFolderId(parentFolder ? parentFolder.parentId : '');
          setSelectedKeys(new Set());
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        handleSelectAll();
      } else if (e.key === 'Delete' && selectedKeys.size > 0) {
        e.preventDefault();
        openBulkDeleteModal();
      } else if (e.key === 'Escape') {
        setSelectedKeys(new Set());
      } else if (
        (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'ArrowDown' || e.key === 'ArrowUp') &&
        displayedItems.length > 0
      ) {
        e.preventDefault();
        const allKeys = displayedItems.map((it) =>
          makeKey(it.type, it.type === 'folder' ? it.data.folderId : it.data.fileId)
        );
        const curIdx = lastSelectedKey ? allKeys.indexOf(lastSelectedKey) : -1;
        const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
        const nextIdx = curIdx < 0 ? 0 : Math.max(0, Math.min(allKeys.length - 1, curIdx + step));
        const nextKey = allKeys[nextIdx];
        if (e.shiftKey) {
          const nextSet = new Set(selectedKeys);
          if (curIdx >= 0) nextSet.add(allKeys[curIdx]);
          nextSet.add(nextKey);
          setSelectedKeys(nextSet);
        } else {
          setSelectedKeys(new Set([nextKey]));
        }
        setLastSelectedKey(nextKey);
      } else if (e.key === 'Enter' && selectedKeys.size === 1) {
        const onlyKey = Array.from(selectedKeys)[0];
        const [type, id] = onlyKey.split(':');
        if (type === 'folder') {
          e.preventDefault();
          setCurrentFolderId(id);
          setSelectedKeys(new Set());
          setSearchQuery('');
        } else {
          const fl = fileMap.get(id);
          if (fl) {
            e.preventDefault();
            void loadFileIntoViewer(fl);
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentFolderId, selectedKeys, lastSelectedKey, displayedItems, folderMap, fileMap]);

  // Helper to format assigned team label for a folder
  const getFolderAssignmentLabel = (f: SharedFolderDoc): string => {
    if (f.accessScope === 'branch') return `Branch: ${f.branch || 'All'}`;
    if (f.accessScope === 'location') return `Location: ${f.location || 'All'}`;
    if (f.accessScope === 'selected') {
      const cnt = (f.allowedEmpIds || []).length;
      return `Assigned: ${cnt} team member${cnt === 1 ? '' : 's'}`;
    }
    return 'Assigned: All team';
  };

  // Direct Batch Upload handler (strictly inside an assigned folder section)
  const runDirectBatchUpload = async (payload: ExtractedUploadPayload, targetFolderId = currentFolderId) => {
    const filesToUpload = payload.files;
    const explicitFolders = payload.folders;

    if (!filesToUpload.length && !explicitFolders.length) return;

    // Strictly block direct uploads on the main root page (must be inside an assigned folder path)
    if (!targetFolderId) {
      onToast('Please open one of the assigned folder paths first (or drop onto an assigned folder card) to upload files or folders.');
      return;
    }

    const parentFolderMeta = folderMap.get(targetFolderId);
    const inheritedBranch = parentFolderMeta?.branch || (me.branch === 'All' ? 'All' : me.branch);
    const inheritedLocation = parentFolderMeta?.location || (me.location === 'All' ? 'All' : me.location);
    const inheritedScope: ShareAccessScope = parentFolderMeta?.accessScope || 'all';
    const inheritedAllowedEmpIds =
      inheritedScope === 'selected' ? parentFolderMeta?.allowedEmpIds || [] : [];

    setUploading(true);
    setStorageError(null);

    try {
      const allDirPathsSet = new Set<string>();
      const registerAncestors = (dirPath: string) => {
        const clean = normalizeRelativePath(dirPath);
        if (!clean) return;
        const parts = clean.split('/');
        let acc = '';
        for (const part of parts) {
          acc = acc ? `${acc}/${part}` : part;
          allDirPathsSet.add(acc);
        }
      };

      explicitFolders.forEach(registerAncestors);
      filesToUpload.forEach((item) => {
        const cleanRel = normalizeRelativePath(item.relativePath);
        const lastSlash = cleanRel.lastIndexOf('/');
        if (lastSlash > 0) {
          registerAncestors(cleanRel.slice(0, lastSlash));
        }
      });

      const sortedDirPaths = Array.from(allDirPathsSet).sort((a, b) => {
        const depthDiff = a.split('/').length - b.split('/').length;
        return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
      });

      const totalCount = filesToUpload.length;
      const totalBatchBytes = Math.max(1, filesToUpload.reduce((sum, item) => sum + (item.file.size || 0), 0));

      const folderPathToIdMap = new Map<string, string>();
      let createdFoldersCount = 0;

      for (let fIdx = 0; fIdx < sortedDirPaths.length; fIdx++) {
        const dirPath = sortedDirPaths[fIdx];
        const parts = dirPath.split('/');
        const folderName = parts[parts.length - 1];
        const parentPath = parts.slice(0, -1).join('/');
        const parentId = parentPath ? folderPathToIdMap.get(parentPath) ?? targetFolderId : targetFolderId;

        setUploadProgress({
          index: fIdx + 1,
          total: sortedDirPaths.length,
          fileName: `Creating folder: ${dirPath}`,
          percent: Math.max(2, Math.round(((fIdx + 1) / Math.max(1, sortedDirPaths.length)) * 15)),
          bytesTransferred: 0,
          totalBytes: totalBatchBytes,
        });

        const existing = visibleFolders.find(
          (f) => f.parentId === parentId && f.name.trim().toLowerCase() === folderName.toLowerCase()
        );

        if (existing) {
          folderPathToIdMap.set(dirPath, existing.folderId);
        } else {
          const createdFolderId = await onCreateFolderRecord({
            name: folderName,
            parentId,
            driveFolderId: storageFolderUri || 'firebase_storage',
            driveUrl: '',
            branch: inheritedBranch,
            location: inheritedLocation,
            accessScope: inheritedScope,
            allowedEmpIds: inheritedAllowedEmpIds,
            description: 'Uploaded folder',
          });
          folderPathToIdMap.set(dirPath, createdFolderId);
          createdFoldersCount++;
        }
      }

      let completedCount = 0;
      if (totalCount > 0) {
        const bytesPerFile = new Array<number>(totalCount).fill(0);
        let nextIdx = 0;

        const emitProgress = (activeName: string) => {
          const transferred = bytesPerFile.reduce((s, b) => s + b, 0);
          const pct = completedCount === totalCount ? 100 : Math.min(99, Math.max(5, Math.round((transferred / totalBatchBytes) * 100)));
          setUploadProgress({
            index: Math.min(totalCount, completedCount + 1),
            total: totalCount,
            fileName: totalCount > 1 ? `${activeName} (${completedCount}/${totalCount})` : activeName,
            percent: pct,
            bytesTransferred: transferred,
            totalBytes: totalBatchBytes,
          });
        };

        const worker = async () => {
          while (true) {
            const i = nextIdx++;
            if (i >= totalCount) return;

            const item = filesToUpload[i];
            const file = item.file;
            const fileId = randomId('shf');

            const cleanRel = normalizeRelativePath(item.relativePath);
            const lastSlash = cleanRel.lastIndexOf('/');
            const dirPath = lastSlash > 0 ? cleanRel.slice(0, lastSlash) : '';
            const destFolderId = dirPath ? folderPathToIdMap.get(dirPath) ?? targetFolderId : targetFolderId;

            const storageRes = await uploadFileToFirebaseStorage({
              file,
              fileId,
              fileName: file.name,
              mimeType: file.type,
              onProgress: (_p, transferred) => {
                bytesPerFile[i] = Math.min(file.size || transferred, transferred);
                emitProgress(item.relativePath);
              },
            });

            try {
              await onCreateFileRecord({
                fileId,
                folderId: destFolderId,
                name: storageRes.name,
                mimeType: storageRes.mimeType,
                sizeBytes: storageRes.sizeBytes,
                driveFileId: storageRes.storagePath,
                webViewLink: storageRes.downloadUrl,
                webContentLink: storageRes.downloadUrl,
                branch: inheritedBranch,
                location: inheritedLocation,
                category: 'General',
                description: '',
                accessScope: inheritedScope,
                allowedEmpIds: inheritedAllowedEmpIds,
                allowDownload: true,
              });

              // Send file to backend AI document processor to immediately extract and connect with AI
              void (async () => {
                try {
                  const token = await auth.currentUser?.getIdToken();
                  if (!token) return;

                  let base64Content: string | undefined = undefined;
                  if (file.size <= 25 * 1024 * 1024) {
                    const reader = new FileReader();
                    base64Content = await new Promise<string>((resolve) => {
                      reader.onload = () => resolve((reader.result as string) || '');
                      reader.onerror = () => resolve('');
                      reader.readAsDataURL(file);
                    });
                  }

                  const targetFolderMeta = folderMap.get(destFolderId);
                  const procRes = await fetch('/api/share/process-file', {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      Authorization: `Bearer ${token}`,
                    },
                    body: JSON.stringify({
                      fileId,
                      fileName: storageRes.name,
                      folderId: destFolderId,
                      folderName: targetFolderMeta?.name || 'Share Folder',
                      mimeType: storageRes.mimeType,
                      sizeBytes: storageRes.sizeBytes,
                      storagePath: storageRes.storagePath,
                      downloadUrl: storageRes.downloadUrl,
                      base64Content,
                    }),
                  });

                  if (procRes.ok) {
                    const pData = (await procRes.json()) as {
                      processed?: { summary?: string; fileType?: string };
                    };
                    if (pData.processed) {
                      setProcessedFilesMap((prev) => {
                        const updated = new Map(prev);
                        updated.set(fileId, {
                          summary: pData.processed?.summary || '',
                          fileType: pData.processed?.fileType || 'file',
                        });
                        return updated;
                      });
                    }
                  }
                } catch (pErr) {
                  console.warn('[ShareFolder] Background AI processing trigger failed:', pErr);
                }
              })();
            } catch (err) {
              await deleteFirebaseStorageFile(storageRes.storagePath).catch(() => {});
              throw err;
            }

            bytesPerFile[i] = file.size || 0;
            completedCount++;
            emitProgress(item.relativePath);
          }
        };

        const workers = Math.min(4, totalCount);
        await Promise.all(Array.from({ length: workers }, () => worker()));
      }

      onToast(`Uploaded ${createdFoldersCount ? `${createdFoldersCount} folder(s) & ` : ''}${completedCount} file(s) successfully!`);
    } catch (err: unknown) {
      if (err instanceof FirebaseStorageSetupError) {
        setStorageError(err.message);
      }
      onToast(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploading(false);
      setUploadProgress(null);
    }
  };

  const handleDropOnCanvas = async (e: React.DragEvent, targetFolderId = currentFolderId) => {
    e.preventDefault();
    e.stopPropagation();
    dropDepthRef.current = 0;
    setDropzoneOver(false);
    setDragTargetFolderId(null);

    if (!targetFolderId) {
      onToast('Open one of the assigned folders first (or drop directly onto an assigned folder card) to upload files or folders.');
      return;
    }

    const payload = await extractFromDataTransfer(e.dataTransfer);
    await runDirectBatchUpload(payload, targetFolderId);
  };

  // Folder & File CRUD modal actions
  const openCreateFolderModal = () => {
    const parentMeta = currentFolderId ? folderMap.get(currentFolderId) : undefined;
    setFolderModal({ mode: 'create' });
    setFolderNameDraft('Untitled folder');
    setFolderAccessScope(parentMeta?.accessScope || 'all');
    setFolderBranch(parentMeta?.branch || (me.branch === 'All' ? 'All' : me.branch));
    setFolderLocation(parentMeta?.location || (me.location === 'All' ? 'All' : me.location));
    setFolderAllowedEmpIds(parentMeta?.allowedEmpIds || []);
    setFolderDesc('');
    setFolderErr(null);
    // Open team assignment options automatically when creating a root assigned folder path
    setFolderAdvOpen(!currentFolderId);
  };

  const openEditFolderModal = (folder: SharedFolderDoc) => {
    setFolderModal({ mode: 'edit', folder });
    setFolderNameDraft(folder.name);
    setFolderAccessScope(folder.accessScope);
    setFolderBranch(folder.branch);
    setFolderLocation(folder.location);
    setFolderAllowedEmpIds(folder.allowedEmpIds || []);
    setFolderDesc(folder.description || '');
    setFolderErr(null);
    setFolderAdvOpen(true);
  };

  const handleSaveFolder = async () => {
    const name = folderNameDraft.trim();
    if (!name) {
      setFolderErr('Name cannot be empty.');
      return;
    }
    if (/[\\/:*?"<>|]/.test(name)) {
      setFolderErr('Name cannot contain \\ / : * ? " < > |');
      return;
    }
    if (folderModal?.mode === 'create') {
      try {
        await onCreateFolderRecord({
          name,
          parentId: currentFolderId,
          driveFolderId: storageFolderUri || 'firebase_storage',
          driveUrl: '',
          branch: folderBranch,
          location: folderLocation,
          accessScope: folderAccessScope,
          allowedEmpIds: folderAccessScope === 'selected' ? folderAllowedEmpIds : [],
          description: folderDesc,
        });
        onToast('Folder created');
        setFolderModal(null);
      } catch (err: unknown) {
        setFolderErr(err instanceof Error ? err.message : 'Could not create folder.');
      }
    } else if (folderModal?.mode === 'edit' && folderModal.folder) {
      try {
        await onUpdateFolderRecord({
          folder: folderModal.folder,
          name,
          branch: folderBranch,
          location: folderLocation,
          accessScope: folderAccessScope,
          allowedEmpIds: folderAccessScope === 'selected' ? folderAllowedEmpIds : [],
          description: folderDesc,
        });
        onToast(`Renamed to “${name}”`);
        setFolderModal(null);
      } catch (err: unknown) {
        setFolderErr(err instanceof Error ? err.message : 'Could not update folder.');
      }
    }
  };

  const openRenameModal = (item: { kind: 'folder'; folder: SharedFolderDoc } | { kind: 'file'; file: SharedFileDoc }) => {
    setRenameModalItem(item);
    setRenameDraft(item.kind === 'folder' ? item.folder.name : item.file.name);
  };

  const handleSaveRename = async () => {
    if (!renameModalItem) return;
    const name = renameDraft.trim();
    if (!name || /[\\/:*?"<>|]/.test(name)) return;

    try {
      if (renameModalItem.kind === 'folder') {
        const f = renameModalItem.folder;
        await onUpdateFolderRecord({
          folder: f,
          name,
          branch: f.branch,
          location: f.location,
          accessScope: f.accessScope,
          allowedEmpIds: f.allowedEmpIds || [],
          description: f.description || '',
        });
        onToast(`Renamed to “${name}”`);
      } else {
        const fl = renameModalItem.file;
        await onUpdateFileRecord({
          file: fl,
          name,
          folderId: fl.folderId,
          branch: fl.branch,
          location: fl.location,
          category: fl.category,
          description: fl.description || '',
          accessScope: fl.accessScope,
          allowedEmpIds: fl.allowedEmpIds || [],
          allowDownload: fl.allowDownload !== false,
        });
        onToast(`Renamed to “${name}”`);
      }
      setRenameModalItem(null);
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : 'Rename failed.');
    }
  };

  // Recursive deletion
  const collectRecursiveDeleteTargets = useCallback(
    (rootFiles: SharedFileDoc[], rootFolders: SharedFolderDoc[]) => {
      const folderIdsToDelete = new Set<string>();
      rootFolders.forEach((f) => folderIdsToDelete.add(f.folderId));

      let expanded = true;
      while (expanded) {
        expanded = false;
        visibleFolders.forEach((f) => {
          if (f.parentId && folderIdsToDelete.has(f.parentId) && !folderIdsToDelete.has(f.folderId)) {
            folderIdsToDelete.add(f.folderId);
            expanded = true;
          }
        });
      }

      const allFilesMap = new Map<string, SharedFileDoc>();
      rootFiles.forEach((fl) => allFilesMap.set(fl.fileId, fl));
      visibleFiles.forEach((fl) => {
        if (fl.folderId && folderIdsToDelete.has(fl.folderId)) {
          allFilesMap.set(fl.fileId, fl);
        }
      });

      const allFoldersMap = new Map<string, SharedFolderDoc>();
      visibleFolders.forEach((f) => {
        if (folderIdsToDelete.has(f.folderId)) allFoldersMap.set(f.folderId, f);
      });
      rootFolders.forEach((f) => allFoldersMap.set(f.folderId, f));

      const getDepth = (fld: SharedFolderDoc): number => {
        let d = 0;
        let cur: SharedFolderDoc | undefined = fld;
        const seen = new Set<string>();
        while (cur?.parentId && !seen.has(cur.parentId)) {
          seen.add(cur.parentId);
          d += 1;
          cur = allFoldersMap.get(cur.parentId) || folderMap.get(cur.parentId);
        }
        return d;
      };

      const sortedFoldersDeepestFirst = Array.from(allFoldersMap.values()).sort(
        (a, b) => getDepth(b) - getDepth(a)
      );

      return {
        allFiles: Array.from(allFilesMap.values()),
        allFolders: sortedFoldersDeepestFirst,
      };
    },
    [visibleFolders, visibleFiles, folderMap]
  );

  const openDeleteModalForSingle = (item: { kind: 'folder'; folder: SharedFolderDoc } | { kind: 'file'; file: SharedFileDoc }) => {
    setDeleteTarget({ kind: 'single', item });
  };

  const openBulkDeleteModal = () => {
    const files: SharedFileDoc[] = [];
    const folders: SharedFolderDoc[] = [];
    selectedKeys.forEach((key) => {
      const [type, id] = key.split(':');
      if (type === 'folder') {
        const f = folderMap.get(id);
        if (f && canManageFolder(f)) folders.push(f);
      } else {
        const fl = fileMap.get(id);
        if (fl && canManageFile(fl)) files.push(fl);
      }
    });
    if (!files.length && !folders.length) {
      onToast('Select items you have permission to delete.');
      return;
    }
    setDeleteTarget({ kind: 'bulk', files, folders, skippedCount: selectedKeys.size - (files.length + folders.length) });
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setDeleteProgress(null);

    try {
      let rootFiles: SharedFileDoc[] = [];
      let rootFolders: SharedFolderDoc[] = [];

      if (deleteTarget.kind === 'single') {
        if (deleteTarget.item.kind === 'file') {
          const fl = deleteTarget.item.file;
          const isStorage = isFirebaseStoragePath(fl.driveFileId);
          if (isStorage) {
            invalidateCachedFileBlob(fl.driveFileId);
            await Promise.all([deleteFirebaseStorageFile(fl.driveFileId), onDeleteFileRecord(fl, true)]);
          } else {
            await onDeleteFileRecord(fl, false);
          }
          if (viewerFile?.fileId === fl.fileId) setViewerFile(null);
          onToast(`Deleted file "${fl.name}"`);
          setSelectedKeys(new Set());
          setDeleteTarget(null);
          setDeleteBusy(false);
          return;
        } else {
          rootFolders = [deleteTarget.item.folder];
        }
      } else {
        rootFiles = deleteTarget.files;
        rootFolders = deleteTarget.folders;
      }

      const { allFiles, allFolders } = collectRecursiveDeleteTargets(rootFiles, rootFolders);
      const totalOps = allFiles.length + allFolders.length;
      let completed = 0;

      // Delete files concurrently (4 workers)
      let fileIdx = 0;
      const fileWorker = async () => {
        while (true) {
          const idx = fileIdx++;
          if (idx >= allFiles.length) break;
          const fl = allFiles[idx];
          setDeleteProgress({ done: completed, total: totalOps, label: fl.name });
          try {
            const isStorage = isFirebaseStoragePath(fl.driveFileId);
            if (isStorage) {
              invalidateCachedFileBlob(fl.driveFileId);
              await Promise.all([deleteFirebaseStorageFile(fl.driveFileId), onDeleteFileRecord(fl, true)]);
            } else {
              await onDeleteFileRecord(fl, false);
            }
            if (viewerFile?.fileId === fl.fileId) setViewerFile(null);
          } catch {
            // ignore partial failures
          } finally {
            completed++;
          }
        }
      };

      if (allFiles.length > 0) {
        await Promise.all(Array.from({ length: Math.min(4, allFiles.length) }, () => fileWorker()));
      }

      // Delete folders deepest first
      for (const f of allFolders) {
        setDeleteProgress({ done: completed, total: totalOps, label: f.name });
        try {
          await onDeleteFolderRecord(f);
        } catch {
          // ignore
        } finally {
          completed++;
        }
      }

      onToast('Deleted');
      setSelectedKeys(new Set());
      setDeleteTarget(null);
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : 'Deletion failed.');
    } finally {
      setDeleteBusy(false);
      setDeleteProgress(null);
    }
  };

  // In-app File Preview loader
  const revokeViewerObjectUrl = useCallback(() => {
    if (viewerObjectUrlRef.current) {
      URL.revokeObjectURL(viewerObjectUrlRef.current);
      viewerObjectUrlRef.current = null;
    }
  }, []);

  const renderBlobIntoViewer = async (file: SharedFileDoc, blob: Blob, contentType: string, reqId: number) => {
    const resolvedKind = getInAppPreviewKind(contentType || file.mimeType, file.name);
    setViewerKind(resolvedKind);

    if (resolvedKind === 'image' || resolvedKind === 'pdf' || resolvedKind === 'video' || resolvedKind === 'audio') {
      const typedBlob = new Blob([blob], { type: contentType || file.mimeType });
      const objUrl = URL.createObjectURL(typedBlob);
      viewerObjectUrlRef.current = objUrl;
      setViewerPreviewUrl(objUrl);
    } else if (resolvedKind === 'spreadsheet') {
      const [arrayBuf, XLSX] = await Promise.all([blob.arrayBuffer(), import('xlsx')]);
      if (viewerReqIdRef.current !== reqId) return;
      const wb = XLSX.read(arrayBuf, { type: 'array' });
      const parsedSheets: ParsedSheetPreview[] = wb.SheetNames.map((sn) => {
        const ws = wb.Sheets[sn];
        const rawRows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
        const rows = rawRows.slice(0, 400).map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')) : []));
        return { name: sn, rows, totalRows: rawRows.length };
      });
      setViewerSheets(parsedSheets);
      setViewerSheetIdx(0);
    } else if (resolvedKind === 'text') {
      const txt = await blob.text();
      if (viewerReqIdRef.current !== reqId) return;
      setViewerText(txt);
      setViewerDraftText(txt);
    }
  };

  const loadFileIntoViewer = async (file: SharedFileDoc, forceFetch = false) => {
    const reqId = ++viewerReqIdRef.current;
    viewerDirectFallbackTriedRef.current = forceFetch;
    revokeViewerObjectUrl();
    setViewerPreviewUrl(null);

    const kind = getInAppPreviewKind(file.mimeType, file.name);
    setViewerFile(file);
    setViewerKind(kind);
    setViewerError(null);
    setViewerText('');
    setViewerDraftText('');
    setViewerEditingText(false);
    setViewerConfirmSaveText(false);
    setViewerSheets([]);
    setViewerSheetIdx(0);

    if (kind === 'binary') {
      setViewerLoading(false);
      return;
    }

    const isFirebase = isFirebaseStoragePath(file.driveFileId);
    const directUrl = (file.webContentLink || file.webViewLink || '').trim();
    const cached = isFirebase ? getCachedFileBlob(file.driveFileId) : null;

    if (cached && !forceFetch) {
      setViewerLoading(false);
      try {
        await renderBlobIntoViewer(file, cached.blob, cached.contentType, reqId);
      } catch (err: unknown) {
        if (viewerReqIdRef.current === reqId) {
          setViewerError(err instanceof Error ? err.message : 'Could not render cached preview.');
        }
      }
      return;
    }

    if (!forceFetch && isFirebase && isSafeHttpUrl(directUrl) && (kind === 'image' || kind === 'video' || kind === 'audio')) {
      setViewerPreviewUrl(directUrl);
      setViewerLoading(false);
      return;
    }

    setViewerLoading(true);
    try {
      const { blob, contentType } = await fetchFirebaseStorageBlob({
        storagePath: file.driveFileId,
        downloadUrl: file.webContentLink || file.webViewLink,
        mimeType: file.mimeType,
      });
      await renderBlobIntoViewer(file, blob, contentType, reqId);
    } catch (err: unknown) {
      if (viewerReqIdRef.current !== reqId) return;
      if (err instanceof FirebaseStorageSetupError) setStorageError(err.message);
      setViewerError(err instanceof Error ? err.message : 'Could not load file preview.');
    } finally {
      if (viewerReqIdRef.current === reqId) setViewerLoading(false);
    }
  };

  const handleDownloadFile = async (file: SharedFileDoc) => {
    try {
      if (isFirebaseStoragePath(file.driveFileId)) {
        await downloadFirebaseStorageFile({
          storagePath: file.driveFileId,
          downloadUrl: file.webContentLink || file.webViewLink,
          fileName: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
        });
      } else {
        await downloadCompanyDriveFile({
          driveFileId: file.driveFileId,
          firestoreDocId: file.fileId,
          fileName: file.name,
        });
      }
      onToast(`Downloading ${file.name}`);
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : 'Download failed.');
    }
  };

  const handleSaveTextChanges = async () => {
    if (!viewerFile) return;
    setViewerSavingText(true);
    try {
      const mime = viewerFile.mimeType?.startsWith('text/') ? viewerFile.mimeType : 'text/plain';
      const updatedBlob = new Blob([viewerDraftText], { type: mime });
      const targetPath = isFirebaseStoragePath(viewerFile.driveFileId)
        ? viewerFile.driveFileId
        : buildShareStoragePath(viewerFile.fileId, viewerFile.name);

      const res = await replaceFirebaseStorageFile({
        storagePath: targetPath,
        content: updatedBlob,
        fileName: viewerFile.name,
        mimeType: mime,
      });

      await onUpdateFileRecord({
        file: viewerFile,
        name: viewerFile.name,
        folderId: viewerFile.folderId,
        branch: viewerFile.branch,
        location: viewerFile.location,
        category: viewerFile.category,
        description: viewerFile.description,
        accessScope: viewerFile.accessScope,
        allowedEmpIds: viewerFile.allowedEmpIds || [],
        allowDownload: viewerFile.allowDownload !== false,
        sizeBytes: res.sizeBytes,
        mimeType: res.mimeType || mime,
        webViewLink: res.downloadUrl,
        webContentLink: res.downloadUrl,
      });

      setViewerText(viewerDraftText);
      setViewerEditingText(false);
      setViewerConfirmSaveText(false);
      onToast(`Saved changes to "${viewerFile.name}"`);
    } catch (err: unknown) {
      setViewerError(err instanceof Error ? err.message : 'Could not save file.');
      setViewerConfirmSaveText(false);
    } finally {
      setViewerSavingText(false);
    }
  };

  // Stats summary calculations
  const totalFilesCount = visibleFiles.length;
  const totalFoldersCount = visibleFolders.length;
  const totalStorageBytes = visibleFiles.reduce((sum, f) => sum + (f.sizeBytes || 0), 0);
  const currentItemsCount = displayedItems.length;

  return (
    <div id="v-share" ref={rootContainerRef} className="view on">
      <div className="sf-root">
        {/* Hero Banner */}
        <section className="sf-hero">
          <div>
            <span className="sf-pill">
              <span className="sf-dot"></span>SHIFT ACTIVE · IN 09:22 · {(me.branch || 'ALL').toUpperCase()}
            </span>
            <h1>Share Folder</h1>
            <p>Upload, organise and share files &amp; folders with your departments.</p>
            <p className="sf-hero-date">Saturday, 5 December 2026 · IST</p>
          </div>
        </section>

        {/* KPI Stats Cards */}
        <section className="sf-stats">
          <div className="sf-card sf-stat">
            <span>Total files</span>
            <div className="sf-n">{totalFilesCount}</div>
            <small>● across all folders</small>
          </div>
          <div className="sf-card sf-stat">
            <span>Folders</span>
            <div className="sf-n">{totalFoldersCount}</div>
            <small>● departments &amp; sub-folders</small>
          </div>
          <div className="sf-card sf-stat">
            <span>Storage used</span>
            <div className="sf-n">{formatFileSize(totalStorageBytes)}</div>
            {(isDeveloperRole(me?.role) || auth.currentUser?.email === 'krushna.hka2@gmail.com') && (
              <div style={{ fontSize: '11px', color: '#5B6B73', marginTop: '4px', fontFamily: 'system-ui, -apple-system, sans-serif', fontWeight: 500 }}>
                1TB Real Cost: ₹2,150/mo ($26)
              </div>
            )}
          </div>
          <div className="sf-card sf-stat">
            <span>In this folder</span>
            <div className="sf-n">{currentItemsCount}</div>
            <small>● items visible</small>
          </div>
          <div
            className="sf-card sf-stat"
            style={{ cursor: onAskAgent ? 'pointer' : 'default' }}
            onClick={() => {
              if (onAskAgent) {
                onAskAgent(
                  'What files and documents are currently uploaded in the Share Folder? Provide a clear breakdown of each file, its purpose, and key figures.'
                );
              }
            }}
            title="Files processed and connected to Krishna 2.0 AI (Click to ask)"
          >
            <span>✨ AI Connected</span>
            <div className="sf-n" style={{ color: '#2E5A60' }}>
              {processedFilesMap.size}
            </div>
            <small>● ready for AI query in chat</small>
          </div>
        </section>

        {storageError && <div className="sf-alert">⚠️ {storageError}</div>}

        {/* Main File Manager Panel */}
        <section className="sf-card sf-panel">
          <h2>{currentFolderId ? 'File manager' : 'Assigned Team Folder Paths'}</h2>
          <div className="sf-sub">
            {currentFolderId
              ? 'Drag & drop files or folders here, or use the buttons to upload into this section. Double-click any file to preview it.'
              : 'Select one of your assigned folder sections below to upload or store files and folders.'}
          </div>

          {/* Toolbar */}
          <div className="sf-bar">
            <input
              type="text"
              className="sf-in"
              placeholder={currentFolderId ? 'Search in this folder…' : 'Search assigned folder paths…'}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <div className="sf-seg">
              <button
                type="button"
                className={sortField === 'name' ? 'on' : ''}
                onClick={() => {
                  if (sortField === 'name') setSortDir(sortDir === 'asc' ? 'desc' : 'asc');
                  else { setSortField('name'); setSortDir('asc'); }
                }}
              >
                Name
              </button>
              <button
                type="button"
                className={sortField === 'date' ? 'on' : ''}
                onClick={() => {
                  if (sortField === 'date') setSortDir(sortDir === 'asc' ? 'desc' : 'asc');
                  else { setSortField('date'); setSortDir('desc'); }
                }}
              >
                Date
              </button>
              <button
                type="button"
                className={sortField === 'size' ? 'on' : ''}
                onClick={() => {
                  if (sortField === 'size') setSortDir(sortDir === 'asc' ? 'desc' : 'asc');
                  else { setSortField('size'); setSortDir('desc'); }
                }}
              >
                Size
              </button>
            </div>
            <div className="sf-sp"></div>
            <div className="sf-seg">
              <button type="button" className={viewMode === 'grid' ? 'on' : ''} onClick={() => setViewMode('grid')}>Grid</button>
              <button type="button" className={viewMode === 'list' ? 'on' : ''} onClick={() => setViewMode('list')}>List</button>
            </div>
            <button
              type="button"
              className={`sf-btn ${!currentFolderId ? 'pri' : ''}`}
              onClick={openCreateFolderModal}
            >
              {currentFolderId ? '＋ New folder' : '＋ Assign folder path'}
            </button>
            {Boolean(currentFolderId) && (
              <>
                <button
                  type="button"
                  className="sf-btn"
                  onClick={() => directFolderInputRef.current?.click()}
                >
                  📁 Upload folder
                </button>
                <button
                  type="button"
                  className="sf-btn pri"
                  onClick={() => directFileInputRef.current?.click()}
                >
                  ⬆ Upload files
                </button>
              </>
            )}
          </div>

          {/* Navigation & Breadcrumbs */}
          <div className="sf-nav2">
            <button
              type="button"
              className="sf-btn sm"
              disabled={!currentFolderId}
              onClick={() => {
                const p = folderMap.get(currentFolderId);
                setCurrentFolderId(p ? p.parentId : '');
                setSelectedKeys(new Set());
              }}
              title="Go to parent folder (Backspace)"
            >
              ← Back
            </button>
            <div className="sf-crumbs">
              <button type="button" onClick={() => { setCurrentFolderId(''); setSelectedKeys(new Set()); }}>Share Folder</button>
              {breadcrumbChain.map((bc) => (
                <React.Fragment key={bc.id}>
                  <span className="sf-sep">/</span>
                  <button type="button" onClick={() => { setCurrentFolderId(bc.id); setSelectedKeys(new Set()); }}>{bc.name}</button>
                </React.Fragment>
              ))}
            </div>
          </div>

          {/* Selection Action Bar */}
          {selectedCount > 0 && (
            <div className="sf-sel">
              <span>{selectedCount} selected</span>
              <div className="sf-sp"></div>
              <button type="button" className="sf-btn sm" onClick={handleSelectAll}>Select all</button>
              <button type="button" className="sf-btn sm dng" onClick={openBulkDeleteModal}>Delete selected</button>
              <button type="button" className="sf-btn sm" onClick={handleClearSelection}>Clear</button>
            </div>
          )}

          {/* Drag & Drop Canvas Dropzone */}
          <div
            className={`sf-drop ${dropzoneOver && Boolean(currentFolderId) ? 'over' : ''}`}
            onDragEnter={(e) => {
              e.preventDefault();
              dropDepthRef.current++;
              if (e.dataTransfer && currentFolderId) setDropzoneOver(true);
            }}
            onDragOver={(e) => {
              e.preventDefault();
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              dropDepthRef.current--;
              if (dropDepthRef.current <= 0) {
                dropDepthRef.current = 0;
                setDropzoneOver(false);
              }
            }}
            onDrop={(e) => void handleDropOnCanvas(e)}
          >
            {displayedItems.length === 0 ? (
              <div className="sf-empty">
                <div style={{ fontSize: '38px' }}>📂</div>
                <b>{searchQuery ? 'No matches found' : currentFolderId ? 'This folder is empty' : 'No assigned folder paths yet'}</b>
                {searchQuery
                  ? 'Try a different search.'
                  : currentFolderId
                  ? 'Drop files or folders here, or use “Upload folder” / “Upload files”.'
                  : 'Click “＋ Assign folder path” to create and assign a folder section to your team.'}
              </div>
            ) : viewMode === 'grid' ? (
              <div className="sf-grid">
                {displayedItems.map((item) => {
                  if (item.type === 'folder') {
                    const f = item.data;
                    const key = makeKey('folder', f.folderId);
                    const isSel = selectedKeys.has(key);
                    const kidsCount = getFolderItemCount(f.folderId);
                    const subFoldersCount = visibleFolders.filter((sf) => sf.parentId === f.folderId).length;
                    const sizeB = getFolderSizeBytes(f.folderId);
                    const isDropOver = dragTargetFolderId === f.folderId;

                    return (
                      <div
                        key={key}
                        className={`sf-it sf-fc ${kidsCount === 0 ? 'emp' : ''} ${isSel ? 's' : ''} ${isDropOver ? 'drop-over' : ''}`}
                        onClick={(e) => handleCardClick('folder', f.folderId, e)}
                        onDoubleClick={() => {
                          setCurrentFolderId(f.folderId);
                          setSelectedKeys(new Set());
                          setSearchQuery('');
                        }}
                        onDragEnter={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setDragTargetFolderId(f.folderId);
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                        }}
                        onDragLeave={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (dragTargetFolderId === f.folderId) setDragTargetFolderId(null);
                        }}
                        onDrop={(e) => void handleDropOnCanvas(e, f.folderId)}
                      >
                        <input
                          type="checkbox"
                          className="sf-ck"
                          checked={isSel}
                          onClick={(e) => handleCheckboxToggle('folder', f.folderId, e)}
                          onChange={() => {}}
                        />
                        <div className="sf-fart" dangerouslySetInnerHTML={{ __html: FOLDER_SVG_TEMPLATE(kidsCount > 0) }} />
                        <div className="sf-nm" title={f.name}>{f.name}</div>
                        <div className="sf-meta">
                          {kidsCount > 0
                            ? `${formatFileSize(sizeB)}${subFoldersCount ? ` · ${subFoldersCount} sub-folder${subFoldersCount > 1 ? 's' : ''}` : ''}`
                            : 'Empty folder'}{' '}
                          · {getFolderAssignmentLabel(f)}
                        </div>
                        <div className="sf-fbar">
                          <span>{fdate(f.createdAt)}</span>
                          <span className="sf-cnt">{kidsCount} item{kidsCount === 1 ? '' : 's'}</span>
                        </div>
                        <div className="sf-acts">
                          {canManageFolder(f) && (
                            <button
                              type="button"
                              className="sf-ib"
                              title="Edit folder name & team assignment"
                              onClick={(e) => {
                                e.stopPropagation();
                                openEditFolderModal(f);
                              }}
                            >
                              ✎
                            </button>
                          )}
                          {canManageFolder(f) && (
                            <button
                              type="button"
                              className="sf-ib r"
                              title="Delete"
                              onClick={(e) => {
                                e.stopPropagation();
                                openDeleteModalForSingle({ kind: 'folder', folder: f });
                              }}
                            >
                              🗑
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  } else {
                    const fl = item.data;
                    const key = makeKey('file', fl.fileId);
                    const isSel = selectedKeys.has(key);
                    const [color, badgeLabel] = getFileIconColorAndLabel(fl.name);

                    return (
                      <div
                        key={key}
                        className={`sf-it ${isSel ? 's' : ''}`}
                        onClick={(e) => handleCardClick('file', fl.fileId, e)}
                        onDoubleClick={() => void loadFileIntoViewer(fl)}
                      >
                        <input
                          type="checkbox"
                          className="sf-ck"
                          checked={isSel}
                          onClick={(e) => handleCheckboxToggle('file', fl.fileId, e)}
                          onChange={() => {}}
                        />
                        <div className="sf-ic" style={{ backgroundColor: color }}>{badgeLabel}</div>
                        <div className="sf-nm" title={fl.name}>{fl.name}</div>
                        <div className="sf-meta">{formatFileSize(fl.sizeBytes)} · {fdate(fl.createdAt)}</div>
                        <div className="sf-acts">
                          <button
                            type="button"
                            className="sf-ib"
                            title="Preview"
                            onClick={(e) => {
                              e.stopPropagation();
                              void loadFileIntoViewer(fl);
                            }}
                          >
                            👁
                          </button>
                          <button
                            type="button"
                            className="sf-ib"
                            title="Download"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDownloadFile(fl);
                            }}
                          >
                            ⬇
                          </button>
                          {onAskAgent && (
                            <button
                              type="button"
                              className="sf-ib"
                              style={{ color: '#2E5A60', fontWeight: 'bold' }}
                              title={`Ask Krishna 2.0 about ${fl.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onAskAgent(
                                  `Tell me about the uploaded file "${fl.name}" from Share Folder. Summarize its contents and key figures.`
                                );
                              }}
                            >
                              ✨
                            </button>
                          )}
                          {canManageFile(fl) && (
                            <button
                              type="button"
                              className="sf-ib"
                              title="Rename"
                              onClick={(e) => {
                                e.stopPropagation();
                                openRenameModal({ kind: 'file', file: fl });
                              }}
                            >
                              ✎
                            </button>
                          )}
                          {canManageFile(fl) && (
                            <button
                              type="button"
                              className="sf-ib r"
                              title="Delete"
                              onClick={(e) => {
                                e.stopPropagation();
                                openDeleteModalForSingle({ kind: 'file', file: fl });
                              }}
                            >
                              🗑
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  }
                })}
              </div>
            ) : (
              <div className="sf-list">
                {displayedItems.map((item) => {
                  if (item.type === 'folder') {
                    const f = item.data;
                    const key = makeKey('folder', f.folderId);
                    const isSel = selectedKeys.has(key);
                    const kidsCount = getFolderItemCount(f.folderId);

                    return (
                      <div
                        key={key}
                        className={`sf-it ${isSel ? 's' : ''}`}
                        onClick={(e) => handleCardClick('folder', f.folderId, e)}
                        onDoubleClick={() => {
                          setCurrentFolderId(f.folderId);
                          setSelectedKeys(new Set());
                          setSearchQuery('');
                        }}
                      >
                        <input
                          type="checkbox"
                          className="sf-ck"
                          checked={isSel}
                          onClick={(e) => handleCheckboxToggle('folder', f.folderId, e)}
                          onChange={() => {}}
                        />
                        <div className="sf-fi" dangerouslySetInnerHTML={{ __html: FOLDER_SVG_TEMPLATE(kidsCount > 0) }} />
                        <div className="sf-main">
                          <div className="sf-nm">
                            {f.name}
                            <span className="sf-tag">FOLDER</span>
                            <span className="sf-tag">{getFolderAssignmentLabel(f)}</span>
                          </div>
                        </div>
                        <div className="sf-col">{kidsCount} items</div>
                        <div className="sf-col d">{fdate(f.createdAt)}</div>
                        <div className="sf-acts">
                          {canManageFolder(f) && (
                            <button
                              type="button"
                              className="sf-ib"
                              title="Edit folder name & team assignment"
                              onClick={(e) => {
                                e.stopPropagation();
                                openEditFolderModal(f);
                              }}
                            >
                              ✎
                            </button>
                          )}
                          {canManageFolder(f) && (
                            <button
                              type="button"
                              className="sf-ib r"
                              title="Delete"
                              onClick={(e) => {
                                e.stopPropagation();
                                openDeleteModalForSingle({ kind: 'folder', folder: f });
                              }}
                            >
                              🗑
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  } else {
                    const fl = item.data;
                    const key = makeKey('file', fl.fileId);
                    const isSel = selectedKeys.has(key);
                    const [color, badgeLabel] = getFileIconColorAndLabel(fl.name);

                    return (
                      <div
                        key={key}
                        className={`sf-it ${isSel ? 's' : ''}`}
                        onClick={(e) => handleCardClick('file', fl.fileId, e)}
                        onDoubleClick={() => void loadFileIntoViewer(fl)}
                      >
                        <input
                          type="checkbox"
                          className="sf-ck"
                          checked={isSel}
                          onClick={(e) => handleCheckboxToggle('file', fl.fileId, e)}
                          onChange={() => {}}
                        />
                        <div className="sf-ic" style={{ backgroundColor: color }}>{badgeLabel}</div>
                        <div className="sf-main">
                          <div className="sf-nm">{fl.name}</div>
                        </div>
                        <div className="sf-col">{formatFileSize(fl.sizeBytes)}</div>
                        <div className="sf-col d">{fdate(fl.createdAt)}</div>
                        <div className="sf-acts">
                          <button type="button" className="sf-ib" title="Preview" onClick={(e) => { e.stopPropagation(); void loadFileIntoViewer(fl); }}>👁</button>
                          <button type="button" className="sf-ib" title="Download" onClick={(e) => { e.stopPropagation(); void handleDownloadFile(fl); }}>⬇</button>
                          {onAskAgent && (
                            <button
                              type="button"
                              className="sf-ib"
                              style={{ color: '#2E5A60', fontWeight: 'bold' }}
                              title={`Ask Krishna 2.0 about ${fl.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onAskAgent(
                                  `Tell me about the uploaded file "${fl.name}" from Share Folder. Summarize its contents and key figures.`
                                );
                              }}
                            >
                              ✨
                            </button>
                          )}
                          {canManageFile(fl) && (
                            <button type="button" className="sf-ib" title="Rename" onClick={(e) => { e.stopPropagation(); openRenameModal({ kind: 'file', file: fl }); }}>✎</button>
                          )}
                          {canManageFile(fl) && (
                            <button type="button" className="sf-ib r" title="Delete" onClick={(e) => { e.stopPropagation(); openDeleteModalForSingle({ kind: 'file', file: fl }); }}>🗑</button>
                          )}
                        </div>
                      </div>
                    );
                  }
                })}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="sf-foot">
            <span>{totalFoldersCount} folders · {totalFilesCount} files</span>
            <span>Synced · {new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}</span>
          </div>
        </section>
      </div>

      {/* Hidden File & Folder Inputs */}
      <input
        type="file"
        ref={directFileInputRef}
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files) {
            void runDirectBatchUpload(extractFromFileList(e.target.files));
            e.target.value = '';
          }
        }}
      />
      <input
        type="file"
        ref={directFolderInputRef}
        multiple
        style={{ display: 'none' }}
        {...({ webkitdirectory: '', directory: '' } as any)}
        onChange={(e) => {
          if (e.target.files) {
            void runDirectBatchUpload(extractFromFileList(e.target.files));
            e.target.value = '';
          }
        }}
      />

      {/* Floating Upload Progress Dock */}
      {uploading && uploadProgress && (
        <div className="sf-upload-dock">
          <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600, fontSize: '13px' }}>
            <span>Uploading... ({uploadProgress.percent}%)</span>
            <span style={{ color: 'var(--sf-mut)', fontSize: '11.5px' }}>{formatFileSize(uploadProgress.bytesTransferred)} / {formatFileSize(uploadProgress.totalBytes)}</span>
          </div>
          <div style={{ fontSize: '12px', color: 'var(--sf-mut)', marginTop: '4px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {uploadProgress.fileName}
          </div>
          <div className="sf-prog-track">
            <div className="sf-prog-bar" style={{ width: `${uploadProgress.percent}%` }}></div>
          </div>
        </div>
      )}

      {/* Portaled Modals */}
      {/* 1. Folder Create / Edit Modal */}
      {folderModal &&
        createPortal(
          <div className="sf-ov show" onClick={() => setFolderModal(null)}>
            <div className="sf-md" onClick={(e) => e.stopPropagation()}>
              <h3>{folderModal.mode === 'create' ? 'Create new folder' : 'Edit folder settings'}</h3>
              <p>Organise departments and files securely in KEJMIN OPS.</p>

              <div className="sf-field">
                <label className="sf-label">Folder Name</label>
                <input
                  type="text"
                  className="sf-in sf-w"
                  autoFocus
                  value={folderNameDraft}
                  onChange={(e) => setFolderNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleSaveFolder();
                  }}
                />
              </div>

              <button className="sf-adv-toggle" onClick={() => setFolderAdvOpen(!folderAdvOpen)}>
                {folderAdvOpen ? '▾ Hide access & department scope' : '▸ Advanced access & department scope'}
              </button>

              {folderAdvOpen && (
                <div className="sf-adv-box">
                  <div className="sf-two">
                    <div>
                      <label className="sf-label">Branch</label>
                      <select className="sf-in sf-w" value={folderBranch} onChange={(e) => setFolderBranch(e.target.value)}>
                        <option value="All">All Branches</option>
                        {branches.map((b) => (
                          <option key={b} value={b}>{b}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="sf-label">Location</label>
                      <select className="sf-in sf-w" value={folderLocation} onChange={(e) => setFolderLocation(e.target.value)}>
                        <option value="All">All Locations</option>
                        {locations.map((l) => (
                          <option key={l} value={l}>{l}</option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="sf-field">
                    <label className="sf-label">Access Permission Scope</label>
                    <select className="sf-in sf-w" value={folderAccessScope} onChange={(e) => setFolderAccessScope(e.target.value as ShareAccessScope)}>
                      <option value="all">Everyone in organisation</option>
                      <option value="branch">Branch personnel only</option>
                      <option value="location">Location personnel only</option>
                      <option value="selected">Selected specific staff</option>
                    </select>
                  </div>

                  {folderAccessScope === 'selected' && (
                    <div className="sf-field">
                      <label className="sf-label">Allowed Personnel</label>
                      <div className="sf-staff-list">
                        {directory.map((emp) => (
                          <label key={emp.empId} className="sf-staff-row">
                            <input
                              type="checkbox"
                              checked={folderAllowedEmpIds.includes(emp.empId)}
                              onChange={(e) => {
                                if (e.target.checked) setFolderAllowedEmpIds([...folderAllowedEmpIds, emp.empId]);
                                else setFolderAllowedEmpIds(folderAllowedEmpIds.filter((id) => id !== emp.empId));
                              }}
                            />
                            <span>{emp.name} ({emp.role} · {emp.branch})</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {folderErr && <div className="sf-err">{folderErr}</div>}

              <div className="sf-mf">
                <button className="sf-btn" onClick={() => setFolderModal(null)}>Cancel</button>
                <button className="sf-btn pri" onClick={() => void handleSaveFolder()}>
                  {folderModal.mode === 'create' ? 'Create Folder' : 'Save Changes'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 2. Rename File / Folder Modal */}
      {renameModalItem &&
        createPortal(
          <div className="sf-ov show" onClick={() => setRenameModalItem(null)}>
            <div className="sf-md" onClick={(e) => e.stopPropagation()}>
              <h3>Rename {renameModalItem.kind === 'folder' ? 'Folder' : 'File'}</h3>
              <p>Enter a new name for this item.</p>
              <div className="sf-field">
                <input
                  type="text"
                  className="sf-in sf-w"
                  autoFocus
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleSaveRename();
                  }}
                />
              </div>
              <div className="sf-mf">
                <button className="sf-btn" onClick={() => setRenameModalItem(null)}>Cancel</button>
                <button className="sf-btn pri" onClick={() => void handleSaveRename()}>Rename</button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 3. Delete Confirmation Modal */}
      {deleteTarget &&
        createPortal(
          <div className="sf-ov show" onClick={() => !deleteBusy && setDeleteTarget(null)}>
            <div className="sf-md" onClick={(e) => e.stopPropagation()}>
              <h3 style={{ color: 'var(--sf-red)' }}>
                {deleteTarget.kind === 'single'
                  ? `Delete ${deleteTarget.item.kind === 'folder' ? 'folder' : 'file'}?`
                  : `Delete ${deleteTarget.kind === 'bulk' && deleteTarget.folders.length + deleteTarget.files.length} items?`}
              </h3>
              <p>
                {deleteTarget.kind === 'single'
                  ? `Are you sure you want to permanently delete "${deleteTarget.item.kind === 'folder' ? deleteTarget.item.folder.name : deleteTarget.item.file.name}"? All nested files and subfolders will be permanently removed.`
                  : `Are you sure you want to delete all selected items and any nested sub-contents? This cannot be undone.`}
              </p>

              {deleteBusy && deleteProgress && (
                <div style={{ margin: '12px 0' }}>
                  <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--sf-mut)' }}>
                    Deleting: {deleteProgress.label} ({deleteProgress.done}/{deleteProgress.total})
                  </div>
                  <div className="sf-prog-track">
                    <div className="sf-prog-bar dng" style={{ width: `${Math.round((deleteProgress.done / Math.max(1, deleteProgress.total)) * 100)}%` }}></div>
                  </div>
                </div>
              )}

              <div className="sf-mf">
                <button className="sf-btn" disabled={deleteBusy} onClick={() => setDeleteTarget(null)}>Cancel</button>
                <button className="sf-btn dng" disabled={deleteBusy} onClick={() => void handleConfirmDelete()}>
                  {deleteBusy ? 'Deleting...' : 'Confirm Delete'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* 4. In-App File Preview Modal */}
      {viewerFile &&
        createPortal(
          <div className="sf-ov show" onClick={() => setViewerFile(null)}>
            <div className="sf-md w" onClick={(e) => e.stopPropagation()}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '8px' }}>
                <div>
                  <h3>{viewerFile.name}</h3>
                  <p>{formatFileSize(viewerFile.sizeBytes)} · {fdate(viewerFile.createdAt)}</p>
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button className="sf-btn sm" onClick={() => void handleDownloadFile(viewerFile)}>Download</button>
                  <button className="sf-btn sm" onClick={() => setViewerFile(null)}>Close</button>
                </div>
              </div>

              {viewerError && <div className="sf-alert" style={{ marginBottom: '12px' }}>⚠️ {viewerError}</div>}

              <div className="sf-pv">
                {viewerLoading ? (
                  <div style={{ textAlign: 'center', padding: '50px 0', color: 'var(--sf-mut)' }}>Loading file preview...</div>
                ) : viewerKind === 'image' && viewerPreviewUrl ? (
                  <img alt={viewerFile.name} src={viewerPreviewUrl} />
                ) : viewerKind === 'pdf' && viewerPreviewUrl ? (
                  <iframe title={viewerFile.name} src={viewerPreviewUrl} />
                ) : viewerKind === 'video' && viewerPreviewUrl ? (
                  <video controls src={viewerPreviewUrl} />
                ) : viewerKind === 'audio' && viewerPreviewUrl ? (
                  <div style={{ padding: '30px 10px' }}><audio controls src={viewerPreviewUrl} /></div>
                ) : viewerKind === 'spreadsheet' && viewerSheets.length > 0 ? (
                  <div>
                    <div className="sf-tabs">
                      {viewerSheets.map((sh, idx) => (
                        <button key={sh.name} className={`sf-btn sm ${viewerSheetIdx === idx ? 'pri' : ''}`} onClick={() => setViewerSheetIdx(idx)}>
                          {sh.name}
                        </button>
                      ))}
                    </div>
                    <div style={{ overflowX: 'auto' }}>
                      <table>
                        <tbody>
                          {viewerSheets[viewerSheetIdx]?.rows.map((row, rIdx) => (
                            <tr key={rIdx}>
                              {row.map((cell, cIdx) => (
                                rIdx === 0 ? <th key={cIdx}>{cell}</th> : <td key={cIdx}>{cell}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : viewerKind === 'text' ? (
                  <div>
                    {canManageFile(viewerFile) && (
                      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '8px' }}>
                        {!viewerEditingText ? (
                          <button className="sf-btn sm" onClick={() => setViewerEditingText(true)}>Edit &amp; Save</button>
                        ) : (
                          <div style={{ display: 'flex', gap: '6px' }}>
                            <button className="sf-btn sm" onClick={() => { setViewerDraftText(viewerText); setViewerEditingText(false); }}>Cancel</button>
                            <button className="sf-btn sm pri" onClick={() => setViewerConfirmSaveText(true)}>Save to Storage</button>
                          </div>
                        )}
                      </div>
                    )}
                    {viewerEditingText ? (
                      <textarea
                        className="sf-in sf-w"
                        style={{ width: '100%', minHeight: '360px', fontFamily: 'monospace', fontSize: '12.5px' }}
                        value={viewerDraftText}
                        onChange={(e) => setViewerDraftText(e.target.value)}
                      />
                    ) : (
                      <pre>{viewerText}</pre>
                    )}
                  </div>
                ) : (
                  <div className="sf-bin">
                    <div className="sf-big" style={{ backgroundColor: getFileIconColorAndLabel(viewerFile.name)[0] }}>
                      {getFileIconColorAndLabel(viewerFile.name)[1]}
                    </div>
                    <b>No visual preview available for this file type</b>
                    <p style={{ marginTop: '4px' }}>{viewerFile.mimeType || 'Binary file'} · {formatFileSize(viewerFile.sizeBytes)}</p>
                  </div>
                )}
              </div>

              {viewerConfirmSaveText && (
                <div style={{ marginTop: '12px', padding: '12px', background: 'var(--sf-pri-s)', borderRadius: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span>Save modifications to Firebase Storage?</span>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button className="sf-btn sm" onClick={() => setViewerConfirmSaveText(false)}>Cancel</button>
                    <button className="sf-btn sm pri" disabled={viewerSavingText} onClick={() => void handleSaveTextChanges()}>
                      {viewerSavingText ? 'Saving...' : 'Confirm Save'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
