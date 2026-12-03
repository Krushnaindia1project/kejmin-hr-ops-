import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  downloadCompanyDriveFile,
  fetchCompanyDriveFileBlob,
} from '../services/driveService';
import {
  buildShareStoragePath,
  deleteFirebaseStorageFile,
  downloadFirebaseStorageFile,
  fetchFirebaseStorageBlob,
  FIREBASE_STORAGE_RULES_TEXT,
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
  prefetchFirebaseStorageFile,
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
import { describeFileType, DriveSvg, FileTypeSvg, FolderSvg } from './ShareExplorerIcons';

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
}

const ACCESS_LABELS: Record<ShareAccessScope, string> = {
  all: 'All team',
  branch: 'Branch only',
  location: 'Location only',
  selected: 'Selected staff',
};

const STORAGE_VAULT_SELECT_ID = '__firebase_vault_root__';

interface ParsedSheetPreview {
  name: string;
  rows: string[][];
  totalRows: number;
}

type SortColumn = 'name' | 'modified' | 'type' | 'sizeBytes';
type SortDirection = 'asc' | 'desc';

type SelectedEntity =
  | { kind: 'vault' }
  | { kind: 'folder'; id: string }
  | { kind: 'file'; id: string };

type ExplorerFlyout =
  | { kind: 'sort'; x: number; y: number }
  | { kind: 'view'; x: number; y: number }
  | { kind: 'item'; x: number; y: number; entity: SelectedEntity }
  | { kind: 'blank'; x: number; y: number };

function formatDateFromTs(ts?: { toDate: () => Date }): string {
  if (!ts) return 'Just now';
  try {
    const d = ts.toDate();
    return `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(
      2,
      '0'
    )}-${d.getFullYear()}`;
  } catch {
    return '-';
  }
}

function formatDateTimeExplorer(ts?: { toDate: () => Date }): string {
  if (!ts) return 'Just now';
  try {
    const d = ts.toDate();
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    const hh = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${dd}-${mm}-${yyyy} ${hh}:${min}`;
  } catch {
    return '-';
  }
}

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
}) => {
  const isDeveloper = isDeveloperRole(me.role);
  const storageFolderUri = getConfiguredStorageFolderUri();

  const [storageError, setStorageError] = useState<string | null>(null);
  const [downloadingFileId, setDownloadingFileId] = useState<string | null>(null);

  // Explorer navigation history & selection state
  const [currentFolderId, setCurrentFolderId] = useState<string>('');
  const [navHistory, setNavHistory] = useState<string[]>(['']);
  const [navHistoryIdx, setNavHistoryIdx] = useState<number>(0);
  const [selectedEntity, setSelectedEntity] = useState<SelectedEntity | null>(null);
  const [drivesSectionCollapsed, setDrivesSectionCollapsed] = useState(false);

  // Address bar editing state
  const [editingAddress, setEditingAddress] = useState(false);
  const [addressDraft, setAddressDraft] = useState('');
  const addressInputRef = useRef<HTMLInputElement>(null);

  // Inline rename state (F2 or Context menu -> Rename)
  const [renamingEntity, setRenamingEntity] = useState<
    | { kind: 'folder'; id: string }
    | { kind: 'file'; id: string }
    | null
  >(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const inlineRenameInputRef = useRef<HTMLInputElement>(null);

  // Cut clipboard for moving files & folders across directories
  const [clipboardCut, setClipboardCut] = useState<
    | { kind: 'folder'; id: string }
    | { kind: 'file'; id: string }
    | null
  >(null);

  // Filters, sorting, view mode & inspector panel
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [branchFilter, setBranchFilter] = useState('All');
  const [locationFilter, setLocationFilter] = useState('All');
  const [accessFilter, setAccessFilter] = useState<'all' | 'mine' | 'public' | 'restricted'>('all');
  const [showFilterBar, setShowFilterBar] = useState(false);
  const [sortCol, setSortCol] = useState<SortColumn>('modified');
  const [sortDir, setSortDir] = useState<SortDirection>('desc');
  const [viewMode, setViewMode] = useState<'details' | 'tiles'>('details');
  const [detailsOpen, setDetailsOpen] = useState(false);

  // Flyouts (Sort, View, Context Menus)
  const [flyout, setFlyout] = useState<ExplorerFlyout | null>(null);

  // In-app File Viewer & Text Editor modal state
  const [viewerFile, setViewerFile] = useState<SharedFileDoc | null>(null);
  const [viewerKind, setViewerKind] = useState<InAppPreviewKind>('binary');
  const [viewerLoading, setViewerLoading] = useState(false);
  const [viewerError, setViewerError] = useState<string | null>(null);
  const [viewerPreviewUrl, setViewerPreviewUrl] = useState<string | null>(null);
  const [viewerText, setViewerText] = useState<string>('');
  const [viewerEditingText, setViewerEditingText] = useState(false);
  const [viewerDraftText, setViewerDraftText] = useState<string>('');
  const [viewerConfirmSaveText, setViewerConfirmSaveText] = useState(false);
  const [viewerSavingText, setViewerSavingText] = useState(false);
  const [viewerSheets, setViewerSheets] = useState<ParsedSheetPreview[]>([]);
  const [viewerSheetIdx, setViewerSheetIdx] = useState(0);
  const viewerObjectUrlRef = useRef<string | null>(null);
  const viewerReqIdRef = useRef<number>(0);
  const viewerDirectFallbackTriedRef = useRef<boolean>(false);

  // Upload modal state (NO limit on file size or count)
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [queuedFiles, setQueuedFiles] = useState<File[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [upFolderId, setUpFolderId] = useState('');
  const [upCategory, setUpCategory] = useState<string>('General');
  const [upBranch, setUpBranch] = useState<string>(me.branch === 'All' ? 'All' : me.branch);
  const [upLocation, setUpLocation] = useState<string>(me.location === 'All' ? 'All' : me.location);
  const [upScope, setUpScope] = useState<ShareAccessScope>('all');
  const [upAllowedEmpIds, setUpAllowedEmpIds] = useState<string[]>([]);
  const [upAllowDownload, setUpAllowDownload] = useState(true);
  const [upDescription, setUpDescription] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    index: number;
    total: number;
    fileName: string;
    percent: number;
    bytesTransferred: number;
    totalBytes: number;
  } | null>(null);
  const [uploadErr, setUploadErr] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Create / Edit folder modal state
  const [folderModalMode, setFolderModalMode] = useState<'create' | 'edit' | null>(null);
  const [editingFolder, setEditingFolder] = useState<SharedFolderDoc | null>(null);
  const [fldName, setFldName] = useState('');
  const [fldParentId, setFldParentId] = useState('');
  const [fldBranch, setFldBranch] = useState('All');
  const [fldLocation, setFldLocation] = useState('All');
  const [fldScope, setFldScope] = useState<ShareAccessScope>('all');
  const [fldAllowedEmpIds, setFldAllowedEmpIds] = useState<string[]>([]);
  const [fldDescription, setFldDescription] = useState('');
  const [fldBusy, setFldBusy] = useState(false);
  const [fldErr, setFldErr] = useState<string | null>(null);

  // Edit / Modify file modal state
  const [editingFile, setEditingFile] = useState<SharedFileDoc | null>(null);
  const [efName, setEfName] = useState('');
  const [efFolderId, setEfFolderId] = useState('');
  const [efCategory, setEfCategory] = useState('General');
  const [efBranch, setEfBranch] = useState('All');
  const [efLocation, setEfLocation] = useState('All');
  const [efScope, setEfScope] = useState<ShareAccessScope>('all');
  const [efAllowedEmpIds, setEfAllowedEmpIds] = useState<string[]>([]);
  const [efAllowDownload, setEfAllowDownload] = useState(true);
  const [efDescription, setEfDescription] = useState('');
  const [efReplaceFile, setEfReplaceFile] = useState<File | null>(null);
  const [efReplacePct, setEfReplacePct] = useState<number | null>(null);
  const [efBusy, setEfBusy] = useState(false);
  const [efErr, setEfErr] = useState<string | null>(null);
  const replaceFileInputRef = useRef<HTMLInputElement>(null);

  // Explicit delete confirmation modal state
  const [deleteTarget, setDeleteTarget] = useState<
    | { kind: 'file'; file: SharedFileDoc }
    | { kind: 'folder'; folder: SharedFolderDoc }
    | null
  >(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteErr, setDeleteErr] = useState<string | null>(null);

  const canUploadHere = true;

  useEffect(() => {
    return () => {
      if (viewerObjectUrlRef.current) {
        URL.revokeObjectURL(viewerObjectUrlRef.current);
        viewerObjectUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const handleGlobalClick = () => setFlyout(null);
    window.addEventListener('click', handleGlobalClick);
    return () => window.removeEventListener('click', handleGlobalClick);
  }, []);

  useEffect(() => {
    if (editingAddress && addressInputRef.current) {
      addressInputRef.current.focus();
      addressInputRef.current.select();
    }
  }, [editingAddress]);

  useEffect(() => {
    if (renamingEntity && inlineRenameInputRef.current) {
      const inp = inlineRenameInputRef.current;
      inp.focus();
      if (renamingEntity.kind === 'file') {
        const dotIdx = renameDraft.lastIndexOf('.');
        if (dotIdx > 0) {
          inp.setSelectionRange(0, dotIdx);
        } else {
          inp.select();
        }
      } else {
        inp.select();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renamingEntity]);

  const activeEmployees = useMemo(
    () =>
      directory
        .filter((d) => d.active)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [directory]
  );

  // Visibility & management permission helpers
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

  const canDeleteFolder = (f?: SharedFolderDoc): boolean => {
    void f;
    return isDeveloper || me.role === 'Company Owner' || me.role === 'Finalizer';
  };

  const canManageFile = (f: SharedFileDoc): boolean =>
    isAdmin || f.uploadedByUid === firebaseUid || f.uploadedByEmpId === me.empId;

  const visibleFolders = useMemo(
    () => sharedFolders.filter(canViewFolder),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sharedFolders, isAdmin, me.empId, me.branch, me.location, firebaseUid]
  );

  const visibleFiles = useMemo(
    () => sharedFiles.filter(canViewFile),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sharedFiles, isAdmin, me.empId, me.branch, me.location, firebaseUid]
  );

  const folderMap = useMemo(() => {
    const map = new Map<string, SharedFolderDoc>();
    visibleFolders.forEach((f) => map.set(f.folderId, f));
    return map;
  }, [visibleFolders]);

  const fileMap = useMemo(() => {
    const map = new Map<string, SharedFileDoc>();
    visibleFiles.forEach((f) => map.set(f.fileId, f));
    return map;
  }, [visibleFiles]);

  const getFolderPathLabel = useCallback(
    (folderId: string): string => {
      if (!folderId) return 'Shared Drives';
      const names: string[] = [];
      let cursor = folderId;
      const seen = new Set<string>();
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const fld = folderMap.get(cursor);
        if (!fld) break;
        names.unshift(fld.name);
        cursor = fld.parentId;
      }
      return names.length ? `Shared Drives > ${names.join(' > ')}` : 'Shared Drives';
    },
    [folderMap]
  );

  const getDescendantFolderIds = useCallback(
    (rootId: string): Set<string> => {
      const blocked = new Set<string>([rootId]);
      let changed = true;
      while (changed) {
        changed = false;
        visibleFolders.forEach((f) => {
          if (f.parentId && blocked.has(f.parentId) && !blocked.has(f.folderId)) {
            blocked.add(f.folderId);
            changed = true;
          }
        });
      }
      return blocked;
    },
    [visibleFolders]
  );

  const breadcrumbs = useMemo(() => {
    const chain: SharedFolderDoc[] = [];
    let cursor = currentFolderId;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const fld = folderMap.get(cursor);
      if (!fld) break;
      chain.unshift(fld);
      cursor = fld.parentId;
    }
    return chain;
  }, [currentFolderId, folderMap]);

  const currentFolder = currentFolderId ? folderMap.get(currentFolderId) || null : null;

  const hasGlobalFilter = Boolean(
    searchQuery.trim() ||
      categoryFilter !== 'All' ||
      branchFilter !== 'All' ||
      locationFilter !== 'All' ||
      accessFilter !== 'all'
  );

  const isRootOverview = !currentFolderId && !hasGlobalFilter;

  const navigateToFolder = useCallback(
    (folderId: string, pushHistory = true) => {
      if (folderId && !folderMap.has(folderId)) return;
      setCurrentFolderId(folderId);
      setSelectedEntity(null);
      setRenamingEntity(null);
      setFlyout(null);
      if (pushHistory) {
        setNavHistory((prev) => [...prev.slice(0, navHistoryIdx + 1), folderId]);
        setNavHistoryIdx((prev) => prev + 1);
      }
    },
    [folderMap, navHistoryIdx]
  );

  const goBack = useCallback(() => {
    if (navHistoryIdx > 0) {
      const nextIdx = navHistoryIdx - 1;
      setNavHistoryIdx(nextIdx);
      navigateToFolder(navHistory[nextIdx] || '', false);
    }
  }, [navHistory, navHistoryIdx, navigateToFolder]);

  const goForward = useCallback(() => {
    if (navHistoryIdx < navHistory.length - 1) {
      const nextIdx = navHistoryIdx + 1;
      setNavHistoryIdx(nextIdx);
      navigateToFolder(navHistory[nextIdx] || '', false);
    }
  }, [navHistory, navHistoryIdx, navigateToFolder]);

  const goUp = useCallback(() => {
    if (!currentFolderId) return;
    const curr = folderMap.get(currentFolderId);
    navigateToFolder(curr?.parentId || '');
  }, [currentFolderId, folderMap, navigateToFolder]);

  const displayedFolders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = visibleFolders.filter((f) => {
      if (!q && f.parentId !== currentFolderId) return false;
      if (
        q &&
        !f.name.toLowerCase().includes(q) &&
        !f.description.toLowerCase().includes(q)
      ) {
        return false;
      }
      if (q && currentFolderId) {
        const descendants = getDescendantFolderIds(currentFolderId);
        if (!descendants.has(f.folderId) || f.folderId === currentFolderId) return false;
      }
      if (branchFilter !== 'All' && f.branch !== 'All' && f.branch !== branchFilter) return false;
      if (locationFilter !== 'All' && f.location !== 'All' && f.location !== locationFilter) {
        return false;
      }
      if (accessFilter === 'mine' && f.createdByEmpId !== me.empId) return false;
      if (accessFilter === 'public' && f.accessScope !== 'all') return false;
      if (accessFilter === 'restricted' && f.accessScope === 'all') return false;
      return true;
    });

    const mult = sortDir === 'asc' ? 1 : -1;
    return list.slice().sort((a, b) => {
      if (sortCol === 'modified') {
        const at = a.updatedAt?.toMillis() || a.createdAt?.toMillis() || 0;
        const bt = b.updatedAt?.toMillis() || b.createdAt?.toMillis() || 0;
        return (at - bt) * mult;
      }
      if (sortCol === 'type') {
        return 'File folder'.localeCompare('File folder') * mult;
      }
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) * mult;
    });
  }, [
    visibleFolders,
    currentFolderId,
    searchQuery,
    branchFilter,
    locationFilter,
    accessFilter,
    me.empId,
    sortCol,
    sortDir,
    getDescendantFolderIds,
  ]);

  const displayedFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const currentScopeFolders = currentFolderId ? getDescendantFolderIds(currentFolderId) : null;

    const list = visibleFiles.filter((f) => {
      if (!hasGlobalFilter && currentFolderId && f.folderId !== currentFolderId) return false;
      if (hasGlobalFilter && currentFolderId && currentScopeFolders && !currentScopeFolders.has(f.folderId)) {
        return false;
      }
      if (
        q &&
        !f.name.toLowerCase().includes(q) &&
        !f.uploadedBy.toLowerCase().includes(q) &&
        !f.category.toLowerCase().includes(q) &&
        !f.description.toLowerCase().includes(q)
      ) {
        return false;
      }
      if (categoryFilter !== 'All' && f.category !== categoryFilter) return false;
      if (branchFilter !== 'All' && f.branch !== 'All' && f.branch !== branchFilter) return false;
      if (locationFilter !== 'All' && f.location !== 'All' && f.location !== locationFilter) {
        return false;
      }
      if (accessFilter === 'mine' && f.uploadedByEmpId !== me.empId) return false;
      if (accessFilter === 'public' && f.accessScope !== 'all') return false;
      if (accessFilter === 'restricted' && f.accessScope === 'all') return false;
      return true;
    });

    const mult = sortDir === 'asc' ? 1 : -1;
    return list.slice().sort((a, b) => {
      if (sortCol === 'name') {
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) * mult;
      }
      if (sortCol === 'sizeBytes') {
        return ((a.sizeBytes || 0) - (b.sizeBytes || 0)) * mult;
      }
      if (sortCol === 'type') {
        return (
          describeFileType(a.mimeType, a.name).localeCompare(
            describeFileType(b.mimeType, b.name)
          ) * mult
        );
      }
      const at = a.updatedAt?.toMillis() || a.createdAt?.toMillis() || 0;
      const bt = b.updatedAt?.toMillis() || b.createdAt?.toMillis() || 0;
      return (at - bt) * mult;
    });
  }, [
    visibleFiles,
    hasGlobalFilter,
    currentFolderId,
    searchQuery,
    categoryFilter,
    branchFilter,
    locationFilter,
    accessFilter,
    sortCol,
    sortDir,
    me.empId,
    getDescendantFolderIds,
  ]);

  const allStorageBytes = useMemo(
    () => sharedFiles.reduce((sum, f) => sum + (f.sizeBytes || 0), 0),
    [sharedFiles]
  );

  const formattedStorageCostInr = useMemo(() => {
    if (allStorageBytes <= 0) return '₹0.00';
    // Firebase Cloud Storage standard rate: $0.026/GB/month (~₹2.21/GB at ₹85/USD)
    const inr = (allStorageBytes / (1024 * 1024 * 1024)) * 0.026 * 85;
    if (inr < 0.01) return `₹${inr.toFixed(4)}`;
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(inr);
  }, [allStorageBytes]);

  const getFolderStats = useCallback(
    (folderId: string) => {
      const descendants = getDescendantFolderIds(folderId);
      const directSubs = visibleFolders.filter((f) => f.parentId === folderId).length;
      const directFiles = visibleFiles.filter((f) => f.folderId === folderId).length;
      const recursiveBytes = visibleFiles
        .filter((f) => descendants.has(f.folderId))
        .reduce((sum, f) => sum + (f.sizeBytes || 0), 0);
      return { directSubs, directFiles, recursiveBytes };
    },
    [getDescendantFolderIds, visibleFolders, visibleFiles]
  );

  const clearFilters = () => {
    setSearchQuery('');
    setCategoryFilter('All');
    setBranchFilter('All');
    setLocationFilter('All');
    setAccessFilter('all');
  };

  const toggleSortColumn = (col: SortColumn) => {
    if (sortCol === col) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortCol(col);
      setSortDir(col === 'modified' || col === 'sizeBytes' ? 'desc' : 'asc');
    }
  };

  // ===== IN-APP FILE VIEWER & INLINE EDITOR =====
  const revokeViewerObjectUrl = useCallback(() => {
    if (viewerObjectUrlRef.current) {
      URL.revokeObjectURL(viewerObjectUrlRef.current);
      viewerObjectUrlRef.current = null;
    }
  }, []);

  const prefetchFileOnHover = useCallback((file: SharedFileDoc) => {
    if (!isFirebaseStoragePath(file.driveFileId)) return;
    if (file.sizeBytes > 15 * 1024 * 1024) return;
    const kind = getInAppPreviewKind(file.mimeType, file.name);
    if (kind === 'video' || kind === 'audio') return;
    void prefetchFirebaseStorageFile({
      storagePath: file.driveFileId,
      downloadUrl: file.webContentLink || file.webViewLink,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
    });
  }, []);

  const closeFileViewer = () => {
    viewerReqIdRef.current += 1;
    viewerDirectFallbackTriedRef.current = false;
    revokeViewerObjectUrl();
    setViewerFile(null);
    setViewerPreviewUrl(null);
    setViewerText('');
    setViewerDraftText('');
    setViewerEditingText(false);
    setViewerConfirmSaveText(false);
    setViewerSheets([]);
    setViewerSheetIdx(0);
    setViewerError(null);
    setViewerLoading(false);
  };

  const fetchStoredFileBlob = async (file: SharedFileDoc): Promise<{ blob: Blob; contentType: string }> => {
    if (isFirebaseStoragePath(file.driveFileId)) {
      return fetchFirebaseStorageBlob({
        storagePath: file.driveFileId,
        downloadUrl: file.webContentLink || file.webViewLink,
        mimeType: file.mimeType,
      });
    }
    try {
      return await fetchCompanyDriveFileBlob({
        driveFileId: file.driveFileId,
        firestoreDocId: file.fileId,
        download: false,
      });
    } catch {
      throw new Error(
        'This older file was stored in Google Drive. Use "Modify / Replace" to upload a copy into Firebase Storage.'
      );
    }
  };

  const renderBlobIntoViewer = async (
    file: SharedFileDoc,
    blob: Blob,
    contentType: string,
    reqId: number
  ) => {
    if (viewerReqIdRef.current !== reqId) return;

    if (!blob || blob.size === 0) {
      setViewerError('This file is empty (0 bytes) in Firebase Storage.');
      return;
    }

    const resolvedMime = inferMimeTypeFromFileName(file.name, contentType || file.mimeType);
    const resolvedKind = getInAppPreviewKind(resolvedMime, file.name);
    setViewerKind(resolvedKind);

    if (resolvedKind !== 'text') {
      const headText = (await blob.slice(0, 64).text()).trim().toLowerCase();
      if (headText.startsWith('<!doctype html') || headText.startsWith('<html')) {
        setViewerError('Could not load file bytes from Firebase Storage.');
        return;
      }
      if (headText.startsWith('{"error"')) {
        try {
          const parsedErr = JSON.parse(await blob.text()) as { error?: string };
          setViewerError(parsedErr.error || 'Could not load file preview from Firebase Storage.');
        } catch {
          setViewerError('Could not load file preview from Firebase Storage.');
        }
        return;
      }
    }

    if (resolvedKind === 'image') {
      const imgMime = resolvedMime.startsWith('image/')
        ? resolvedMime
        : inferMimeTypeFromFileName(file.name, 'image/jpeg');
      const typedBlob = new Blob([blob], { type: imgMime });
      const objUrl = URL.createObjectURL(typedBlob);
      viewerObjectUrlRef.current = objUrl;
      setViewerPreviewUrl(objUrl);
    } else if (resolvedKind === 'pdf') {
      const typedBlob = new Blob([blob], { type: 'application/pdf' });
      const objUrl = URL.createObjectURL(typedBlob);
      viewerObjectUrlRef.current = objUrl;
      setViewerPreviewUrl(objUrl);
    } else if (resolvedKind === 'video' || resolvedKind === 'audio') {
      const typedBlob = new Blob([blob], { type: resolvedMime });
      const objUrl = URL.createObjectURL(typedBlob);
      viewerObjectUrlRef.current = objUrl;
      setViewerPreviewUrl(objUrl);
    } else if (resolvedKind === 'spreadsheet') {
      const [arrayBuf, XLSX] = await Promise.all([blob.arrayBuffer(), import('xlsx')]);
      if (viewerReqIdRef.current !== reqId) return;
      const wb = XLSX.read(arrayBuf, { type: 'array' });
      const sheets: ParsedSheetPreview[] = wb.SheetNames.map((sheetName) => {
        const ws = wb.Sheets[sheetName];
        const rawRows = XLSX.utils.sheet_to_json<unknown[]>(ws, {
          header: 1,
          defval: '',
        });
        const totalRows = rawRows.length;
        const rows = rawRows
          .slice(0, 500)
          .map((r) => (Array.isArray(r) ? r.map((cell) => String(cell ?? '')) : []));
        return { name: sheetName, rows, totalRows };
      });
      setViewerSheets(sheets);
      setViewerSheetIdx(0);
    } else if (resolvedKind === 'text') {
      const txt = await blob.text();
      if (viewerReqIdRef.current !== reqId) return;
      setViewerText(txt);
      setViewerDraftText(txt);
    }
  };

  const loadFileIntoViewer = useCallback(async (file: SharedFileDoc, forceBlobFetch = false) => {
    const reqId = ++viewerReqIdRef.current;
    viewerDirectFallbackTriedRef.current = forceBlobFetch;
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

    if (cached && !forceBlobFetch) {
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

    if (
      !forceBlobFetch &&
      isFirebase &&
      isSafeHttpUrl(directUrl) &&
      (kind === 'image' || kind === 'video' || kind === 'audio')
    ) {
      setViewerPreviewUrl(directUrl);
      setViewerLoading(false);
      return;
    }

    if (kind === 'spreadsheet' && file.sizeBytes > 40 * 1024 * 1024) {
      setViewerKind('binary');
      setViewerLoading(false);
      return;
    }
    if (kind === 'text' && file.sizeBytes > 15 * 1024 * 1024) {
      setViewerKind('binary');
      setViewerLoading(false);
      return;
    }
    if ((kind === 'video' || kind === 'audio') && file.sizeBytes > 150 * 1024 * 1024) {
      setViewerKind('binary');
      setViewerLoading(false);
      return;
    }

    setViewerLoading(true);
    try {
      const { blob, contentType } = await fetchStoredFileBlob(file);
      await renderBlobIntoViewer(file, blob, contentType, reqId);
    } catch (err: unknown) {
      if (viewerReqIdRef.current !== reqId) return;
      if (err instanceof FirebaseStorageSetupError) {
        setStorageError(err.message);
      }
      setViewerError(
        err instanceof Error ? err.message : 'Could not load file preview from Firebase Storage.'
      );
    } finally {
      if (viewerReqIdRef.current === reqId) {
        setViewerLoading(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revokeViewerObjectUrl]);

  const handleDirectMediaError = (fallbackMessage: string) => {
    if (
      viewerFile &&
      !viewerDirectFallbackTriedRef.current &&
      isFirebaseStoragePath(viewerFile.driveFileId) &&
      viewerPreviewUrl &&
      !viewerPreviewUrl.startsWith('blob:')
    ) {
      void loadFileIntoViewer(viewerFile, true);
      return;
    }
    setViewerError(fallbackMessage);
  };

  // In-app fast download directly from Firebase Storage
  const handleInAppDownload = async (file: SharedFileDoc) => {
    setDownloadingFileId(file.fileId);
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
        try {
          await downloadCompanyDriveFile({
            driveFileId: file.driveFileId,
            firestoreDocId: file.fileId,
            fileName: file.name,
          });
        } catch {
          throw new Error(
            'This older file is no longer in Google Drive. Use "Modify / Replace" to migrate it to Firebase Storage.'
          );
        }
      }
      onToast(`Downloading "${file.name}"`);
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'Share',
        action: `downloaded shared file "${file.name}"`,
        target: file.fileId,
      });
    } catch (err: unknown) {
      if (err instanceof FirebaseStorageSetupError) {
        setStorageError(err.message);
      }
      onToast(err instanceof Error ? err.message : 'Could not download file.');
    } finally {
      setDownloadingFileId(null);
    }
  };

  // Inline rename handlers (F2 / Context Menu -> Rename)
  const startInlineRename = (entity: SelectedEntity | null) => {
    if (!entity || entity.kind === 'vault') return;
    if (entity.kind === 'folder') {
      const folder = folderMap.get(entity.id);
      if (!folder || !canManageFolder(folder)) {
        onToast('You do not have permission to rename this folder.');
        return;
      }
      setRenamingEntity({ kind: 'folder', id: folder.folderId });
      setRenameDraft(folder.name);
    } else {
      const file = fileMap.get(entity.id);
      if (!file || !canManageFile(file)) {
        onToast('You do not have permission to rename this file.');
        return;
      }
      setRenamingEntity({ kind: 'file', id: file.fileId });
      setRenameDraft(file.name);
    }
  };

  const commitInlineRename = async () => {
    if (!renamingEntity || renameBusy) return;
    const target = renamingEntity;
    const trimmed = renameDraft.trim();
    setRenamingEntity(null);

    if (!trimmed) return;

    setRenameBusy(true);
    try {
      if (target.kind === 'folder') {
        const folder = folderMap.get(target.id);
        if (!folder || trimmed === folder.name) return;
        await onUpdateFolderRecord({
          folder,
          name: trimmed,
          parentId: folder.parentId,
          branch: folder.branch,
          location: folder.location,
          accessScope: folder.accessScope,
          allowedEmpIds: folder.allowedEmpIds || [],
          description: folder.description || '',
        });
        onToast(`Renamed folder to "${trimmed}"`);
      } else {
        const file = fileMap.get(target.id);
        if (!file || trimmed === file.name) return;
        await onUpdateFileRecord({
          file,
          name: trimmed,
          folderId: file.folderId,
          branch: file.branch,
          location: file.location,
          category: file.category,
          description: file.description || '',
          accessScope: file.accessScope,
          allowedEmpIds: file.allowedEmpIds || [],
          allowDownload: file.allowDownload !== false,
        });
        onToast(`Renamed file to "${trimmed}"`);
      }
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : 'Rename failed.');
    } finally {
      setRenameBusy(false);
    }
  };

  // Cut & Paste (Move file/folder in Firestore)
  const handleCutSelected = (entity: SelectedEntity | null) => {
    if (!entity || entity.kind === 'vault') return;
    if (entity.kind === 'folder') {
      const folder = folderMap.get(entity.id);
      if (!folder || !canManageFolder(folder)) {
        onToast('You do not have permission to move this folder.');
        return;
      }
      setClipboardCut({ kind: 'folder', id: folder.folderId });
      onToast(`Cut "${folder.name}" — open destination folder and click Paste`);
    } else {
      const file = fileMap.get(entity.id);
      if (!file || !canManageFile(file)) {
        onToast('You do not have permission to move this file.');
        return;
      }
      setClipboardCut({ kind: 'file', id: file.fileId });
      onToast(`Cut "${file.name}" — open destination folder and click Paste`);
    }
  };

  const handlePasteMove = async () => {
    if (!clipboardCut) return;
    const cut = clipboardCut;
    setClipboardCut(null);

    try {
      if (cut.kind === 'file') {
        const file = fileMap.get(cut.id);
        if (!file) return;
        if (file.folderId === currentFolderId) {
          onToast(`"${file.name}" is already in this folder.`);
          return;
        }
        await onUpdateFileRecord({
          file,
          name: file.name,
          folderId: currentFolderId,
          branch: file.branch,
          location: file.location,
          category: file.category,
          description: file.description || '',
          accessScope: file.accessScope,
          allowedEmpIds: file.allowedEmpIds || [],
          allowDownload: file.allowDownload !== false,
        });
        setSelectedEntity({ kind: 'file', id: file.fileId });
        onToast(`Moved "${file.name}" to ${getFolderPathLabel(currentFolderId)}`);
      } else {
        const folder = folderMap.get(cut.id);
        if (!folder) return;
        if (folder.parentId === currentFolderId) {
          onToast(`"${folder.name}" is already in this folder.`);
          return;
        }
        if (currentFolderId && getDescendantFolderIds(folder.folderId).has(currentFolderId)) {
          onToast('Cannot move a folder inside itself or its subfolder.');
          return;
        }
        await onUpdateFolderRecord({
          folder,
          name: folder.name,
          parentId: currentFolderId,
          branch: folder.branch,
          location: folder.location,
          accessScope: folder.accessScope,
          allowedEmpIds: folder.allowedEmpIds || [],
          description: folder.description || '',
        });
        setSelectedEntity({ kind: 'folder', id: folder.folderId });
        onToast(`Moved "${folder.name}" to ${getFolderPathLabel(currentFolderId)}`);
      }
    } catch (err: unknown) {
      onToast(err instanceof Error ? err.message : 'Move failed.');
    }
  };

  const handleOpenEntity = useCallback(
    (entity: SelectedEntity | null) => {
      if (!entity) return;
      if (entity.kind === 'vault') {
        clearFilters();
        navigateToFolder('');
      } else if (entity.kind === 'folder') {
        navigateToFolder(entity.id);
      } else {
        const file = fileMap.get(entity.id);
        if (file) {
          void logAuditEvent({
            actor: me.name,
            actorUserId: me.empId,
            category: 'Share',
            action: `opened shared file "${file.name}"`,
            target: file.fileId,
          });
          void loadFileIntoViewer(file);
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fileMap, loadFileIntoViewer, navigateToFolder, me.name, me.empId]
  );

  // Save edited text directly to Firebase Storage
  const handleConfirmSaveInlineText = async () => {
    if (!viewerFile) return;
    setViewerSavingText(true);
    setViewerError(null);
    try {
      const mime = viewerFile.mimeType?.startsWith('text/')
        ? viewerFile.mimeType
        : 'text/plain';
      const updatedBlob = new Blob([viewerDraftText], { type: mime });
      const targetStoragePath = isFirebaseStoragePath(viewerFile.driveFileId)
        ? viewerFile.driveFileId
        : buildShareStoragePath(viewerFile.fileId, viewerFile.name);

      const res = await replaceFirebaseStorageFile({
        storagePath: targetStoragePath,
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
        ...(!isFirebaseStoragePath(viewerFile.driveFileId)
          ? { driveFileId: res.storagePath }
          : {}),
        webViewLink: res.downloadUrl,
        webContentLink: res.downloadUrl,
      });

      setViewerText(viewerDraftText);
      setViewerEditingText(false);
      setViewerConfirmSaveText(false);
      setViewerFile({
        ...viewerFile,
        driveFileId: res.storagePath,
        webViewLink: res.downloadUrl,
        webContentLink: res.downloadUrl,
        sizeBytes: res.sizeBytes,
        mimeType: res.mimeType || mime,
      });
      onToast(`Saved changes to "${viewerFile.name}" in Firebase Storage`);
      void logAuditEvent({
        actor: me.name,
        actorUserId: me.empId,
        category: 'Share',
        action: `edited and saved text file "${viewerFile.name}" inline`,
        target: viewerFile.fileId,
      });
    } catch (err: unknown) {
      if (err instanceof FirebaseStorageSetupError) {
        setStorageError(err.message);
      }
      setViewerError(err instanceof Error ? err.message : 'Could not save modified file.');
      setViewerConfirmSaveText(false);
    } finally {
      setViewerSavingText(false);
    }
  };

  // ===== UPLOAD MODAL HANDLERS =====
  const openUploadModal = (prefillFiles?: File[]) => {
    setQueuedFiles(prefillFiles || []);
    setUpFolderId(currentFolderId);
    setUpCategory('General');
    setUpBranch(me.branch === 'All' ? 'All' : me.branch);
    setUpLocation(me.location === 'All' ? 'All' : me.location);
    setUpScope('all');
    setUpAllowedEmpIds([]);
    setUpAllowDownload(true);
    setUpDescription('');
    setUploadErr(null);
    setUploadProgress(null);
    setShowUploadModal(true);
  };

  const handleAddFiles = (files: FileList | File[]) => {
    const incoming = Array.from(files).filter((f) => f.size >= 0);
    if (!incoming.length) return;
    setQueuedFiles((prev) => {
      const existingKeys = new Set(prev.map((p) => `${p.name}_${p.size}_${p.lastModified}`));
      const next = [...prev];
      incoming.forEach((f) => {
        const k = `${f.name}_${f.size}_${f.lastModified}`;
        if (!existingKeys.has(k)) next.push(f);
      });
      return next;
    });
    setUploadErr(null);
  };

  const handleStartUpload = async () => {
    if (!queuedFiles.length) {
      setUploadErr('Please select at least one file to upload.');
      return;
    }
    if (upScope === 'selected' && upAllowedEmpIds.length === 0) {
      setUploadErr('Select at least one employee who should have access.');
      return;
    }

    setUploading(true);
    setUploadErr(null);
    setStorageError(null);

    try {
      const totalCount = queuedFiles.length;
      const totalBatchBytes = Math.max(
        1,
        queuedFiles.reduce((sum, f) => sum + (f.size || 0), 0)
      );
      const bytesPerFile = new Array<number>(totalCount).fill(0);
      let completedCount = 0;
      let nextIdx = 0;

      const emitAggregateProgress = (activeFileName: string) => {
        const transferred = bytesPerFile.reduce((sum, b) => sum + b, 0);
        const pct = Math.min(
          99,
          Math.max(1, Math.round((transferred / totalBatchBytes) * 100))
        );
        setUploadProgress({
          index: Math.min(totalCount, completedCount + 1),
          total: totalCount,
          fileName:
            totalCount > 1
              ? `${activeFileName} (${completedCount}/${totalCount} done)`
              : activeFileName,
          percent: completedCount === totalCount ? 100 : pct,
          bytesTransferred: transferred,
          totalBytes: totalBatchBytes,
        });
      };

      setUploadProgress({
        index: 1,
        total: totalCount,
        fileName: queuedFiles[0].name,
        percent: 5,
        bytesTransferred: 0,
        totalBytes: totalBatchBytes,
      });

      const worker = async () => {
        while (true) {
          const i = nextIdx++;
          if (i >= totalCount) return;

          const file = queuedFiles[i];
          const fileId = randomId('shf');

          const storageRes = await uploadFileToFirebaseStorage({
            file,
            fileId,
            fileName: file.name,
            mimeType: file.type,
            onProgress: (_percent, bytesTransferred) => {
              bytesPerFile[i] = Math.min(file.size || bytesTransferred, bytesTransferred);
              emitAggregateProgress(file.name);
            },
          });

          try {
            await onCreateFileRecord({
              fileId,
              folderId: upFolderId,
              name: storageRes.name,
              mimeType: storageRes.mimeType,
              sizeBytes: storageRes.sizeBytes,
              driveFileId: storageRes.storagePath,
              webViewLink: storageRes.downloadUrl,
              webContentLink: storageRes.downloadUrl,
              branch: upScope === 'branch' ? upBranch : upBranch || 'All',
              location: upScope === 'location' ? upLocation : upLocation || 'All',
              category: upCategory,
              description: upDescription,
              accessScope: upScope,
              allowedEmpIds: upScope === 'selected' ? upAllowedEmpIds : [],
              allowDownload: upAllowDownload,
            });
          } catch (metaErr) {
            await deleteFirebaseStorageFile(storageRes.storagePath).catch(() => {});
            throw metaErr;
          }

          bytesPerFile[i] = file.size || 0;
          completedCount++;
          emitAggregateProgress(file.name);
        }
      };

      const concurrency = Math.min(4, totalCount);
      await Promise.all(Array.from({ length: concurrency }, () => worker()));

      setShowUploadModal(false);
      setQueuedFiles([]);
      setUploadProgress(null);
      onToast(
        `Uploaded ${completedCount} file${completedCount > 1 ? 's' : ''} to Firebase Storage`
      );
    } catch (err: unknown) {
      if (err instanceof FirebaseStorageSetupError) {
        setStorageError(err.message);
      }
      setUploadErr(err instanceof Error ? err.message : 'Upload failed. Please try again.');
    } finally {
      setUploading(false);
    }
  };

  // ===== FOLDER CREATE / EDIT / MOVE MODAL HANDLERS =====
  const openCreateFolderModal = () => {
    setEditingFolder(null);
    setFldName('');
    setFldParentId(currentFolderId);
    setFldBranch('All');
    setFldLocation('All');
    setFldScope('all');
    setFldAllowedEmpIds([]);
    setFldDescription('');
    setFldErr(null);
    setFolderModalMode('create');
  };

  const openEditFolderModal = (folder: SharedFolderDoc) => {
    setEditingFolder(folder);
    setFldName(folder.name);
    setFldParentId(folder.parentId || '');
    setFldBranch(folder.branch);
    setFldLocation(folder.location);
    setFldScope(folder.accessScope);
    setFldAllowedEmpIds(folder.allowedEmpIds || []);
    setFldDescription(folder.description || '');
    setFldErr(null);
    setFolderModalMode('edit');
  };

  const handleSaveFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = fldName.trim();
    if (!cleanName) {
      setFldErr('Folder name is required.');
      return;
    }
    if (fldScope === 'selected' && fldAllowedEmpIds.length === 0) {
      setFldErr('Select at least one employee for folder access.');
      return;
    }

    setFldBusy(true);
    setFldErr(null);
    try {
      if (folderModalMode === 'create') {
        await onCreateFolderRecord({
          name: cleanName,
          parentId: fldParentId,
          driveFolderId: '',
          driveUrl: '',
          branch: fldBranch,
          location: fldLocation,
          accessScope: fldScope,
          allowedEmpIds: fldScope === 'selected' ? fldAllowedEmpIds : [],
          description: fldDescription,
        });
        onToast(`Folder "${cleanName}" created`);
      } else if (folderModalMode === 'edit' && editingFolder) {
        await onUpdateFolderRecord({
          folder: editingFolder,
          name: cleanName,
          parentId: fldParentId,
          branch: fldBranch,
          location: fldLocation,
          accessScope: fldScope,
          allowedEmpIds: fldScope === 'selected' ? fldAllowedEmpIds : [],
          description: fldDescription,
        });
        onToast(`Folder "${cleanName}" updated`);
      }
      setFolderModalMode(null);
      setEditingFolder(null);
    } catch (err: unknown) {
      setFldErr(err instanceof Error ? err.message : 'Could not save folder.');
    } finally {
      setFldBusy(false);
    }
  };

  // ===== EDIT / MODIFY / REPLACE FILE MODAL HANDLERS =====
  const openEditFileModal = (file: SharedFileDoc) => {
    setEditingFile(file);
    setEfName(file.name);
    setEfFolderId(file.folderId || '');
    setEfCategory(file.category || 'General');
    setEfBranch(file.branch || 'All');
    setEfLocation(file.location || 'All');
    setEfScope(file.accessScope);
    setEfAllowedEmpIds(file.allowedEmpIds || []);
    setEfAllowDownload(file.allowDownload !== false);
    setEfDescription(file.description || '');
    setEfReplaceFile(null);
    setEfReplacePct(null);
    setEfErr(null);
  };

  const handleSaveEditFile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingFile) return;
    const cleanName = efName.trim();
    if (!cleanName) {
      setEfErr('File name is required.');
      return;
    }
    if (efScope === 'selected' && efAllowedEmpIds.length === 0) {
      setEfErr('Select at least one employee for file access.');
      return;
    }

    setEfBusy(true);
    setEfErr(null);
    try {
      let nextSizeBytes: number | undefined;
      let nextMimeType: string | undefined;
      let nextDriveFileId: string | undefined;
      let nextDownloadUrl: string | undefined;

      if (efReplaceFile) {
        const targetPath = isFirebaseStoragePath(editingFile.driveFileId)
          ? editingFile.driveFileId
          : buildShareStoragePath(editingFile.fileId, cleanName);
        const replaced = await replaceFirebaseStorageFile({
          storagePath: targetPath,
          content: efReplaceFile,
          fileName: cleanName,
          mimeType: efReplaceFile.type || editingFile.mimeType || 'application/octet-stream',
          onProgress: (pct) => setEfReplacePct(pct),
        });
        nextSizeBytes = replaced.sizeBytes;
        nextMimeType = replaced.mimeType || efReplaceFile.type || editingFile.mimeType;
        nextDownloadUrl = replaced.downloadUrl;
        if (!isFirebaseStoragePath(editingFile.driveFileId)) {
          nextDriveFileId = replaced.storagePath;
        }
      }

      await onUpdateFileRecord({
        file: editingFile,
        name: cleanName,
        folderId: efFolderId,
        branch: efBranch,
        location: efLocation,
        category: efCategory,
        description: efDescription,
        accessScope: efScope,
        allowedEmpIds: efScope === 'selected' ? efAllowedEmpIds : [],
        allowDownload: efAllowDownload,
        sizeBytes: nextSizeBytes,
        mimeType: nextMimeType,
        ...(nextDriveFileId ? { driveFileId: nextDriveFileId } : {}),
        ...(nextDownloadUrl
          ? { webViewLink: nextDownloadUrl, webContentLink: nextDownloadUrl }
          : {}),
      });

      const updatedDoc: SharedFileDoc = {
        ...editingFile,
        name: cleanName,
        folderId: efFolderId,
        branch: efBranch,
        location: efLocation,
        category: efCategory,
        description: efDescription,
        accessScope: efScope,
        allowedEmpIds: efScope === 'selected' ? efAllowedEmpIds : [],
        allowDownload: efAllowDownload,
        sizeBytes: nextSizeBytes ?? editingFile.sizeBytes,
        mimeType: nextMimeType ?? editingFile.mimeType,
        driveFileId: nextDriveFileId ?? editingFile.driveFileId,
        webViewLink: nextDownloadUrl ?? editingFile.webViewLink,
        webContentLink: nextDownloadUrl ?? editingFile.webContentLink,
      };

      const wasViewing = viewerFile?.fileId === editingFile.fileId;
      setEditingFile(null);
      setEfReplaceFile(null);
      setEfReplacePct(null);
      onToast(
        efReplaceFile
          ? `Modified & replaced "${cleanName}" in Firebase Storage`
          : `Updated "${cleanName}"`
      );
      if (wasViewing) {
        void loadFileIntoViewer(updatedDoc);
      }
    } catch (err: unknown) {
      if (err instanceof FirebaseStorageSetupError) {
        setStorageError(err.message);
      }
      setEfErr(err instanceof Error ? err.message : 'Could not update file.');
    } finally {
      setEfBusy(false);
    }
  };

  // ===== EXPLICIT DELETE CONFIRMATION HANDLERS =====
  const requestDeleteFile = (file: SharedFileDoc) => {
    setDeleteTarget({ kind: 'file', file });
    setDeleteErr(null);
  };

  const requestDeleteFolder = (folder: SharedFolderDoc) => {
    if (!canDeleteFolder(folder)) {
      onToast('Only Developer, Company Owner, and Finalizer can delete folders.');
      return;
    }
    setDeleteTarget({ kind: 'folder', folder });
    setDeleteErr(null);
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setDeleteErr(null);
    try {
      if (deleteTarget.kind === 'file') {
        const target = deleteTarget.file;
        const isStorageFile = isFirebaseStoragePath(target.driveFileId);
        if (isStorageFile) {
          invalidateCachedFileBlob(target.driveFileId);
          await Promise.all([
            deleteFirebaseStorageFile(target.driveFileId),
            onDeleteFileRecord(target, true),
          ]);
        } else {
          await onDeleteFileRecord(target, false);
        }
        if (viewerFile?.fileId === target.fileId) {
          closeFileViewer();
        }
        if (selectedEntity?.kind === 'file' && selectedEntity.id === target.fileId) {
          setSelectedEntity(null);
        }
        onToast(
          isStorageFile
            ? `Deleted "${target.name}" from Firebase Storage`
            : `Removed "${target.name}" from Share Folder`
        );
      } else {
        const folder = deleteTarget.folder;
        const childFiles = sharedFiles.filter((f) => f.folderId === folder.folderId);
        const childFolders = sharedFolders.filter((f) => f.parentId === folder.folderId);
        if (childFiles.length > 0 || childFolders.length > 0) {
          setDeleteErr(
            `This folder still contains ${childFolders.length} subfolder(s) and ${childFiles.length} file(s). Move or delete them first.`
          );
          setDeleteBusy(false);
          return;
        }
        await onDeleteFolderRecord(folder);
        if (currentFolderId === folder.folderId) {
          navigateToFolder(folder.parentId || '');
        }
        if (selectedEntity?.kind === 'folder' && selectedEntity.id === folder.folderId) {
          setSelectedEntity(null);
        }
        onToast(`Deleted folder "${folder.name}"`);
      }
      setDeleteTarget(null);
    } catch (err: unknown) {
      if (err instanceof FirebaseStorageSetupError) {
        setStorageError(err.message);
      }
      setDeleteErr(err instanceof Error ? err.message : 'Delete failed.');
    } finally {
      setDeleteBusy(false);
    }
  };

  const toggleEmpSelection = (
    empId: string,
    list: string[],
    setter: React.Dispatch<React.SetStateAction<string[]>>
  ) => {
    setter(list.includes(empId) ? list.filter((id) => id !== empId) : [...list, empId]);
  };

  const blockedParentIds = useMemo(() => {
    if (folderModalMode === 'edit' && editingFolder) {
      return getDescendantFolderIds(editingFolder.folderId);
    }
    return new Set<string>();
  }, [folderModalMode, editingFolder, getDescendantFolderIds]);

  // Windows Explorer keyboard shortcuts (only when no modal/input is focused)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        viewerFile ||
        showUploadModal ||
        folderModalMode ||
        editingFile ||
        deleteTarget ||
        renamingEntity ||
        editingAddress
      ) {
        if (e.key === 'Escape') {
          setFlyout(null);
        }
        return;
      }

      const tag = (document.activeElement?.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        goBack();
      } else if (e.altKey && e.key === 'ArrowRight') {
        e.preventDefault();
        goForward();
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        goUp();
      } else if (e.key === 'Enter' && selectedEntity) {
        e.preventDefault();
        handleOpenEntity(selectedEntity);
      } else if (e.key === 'F2' && selectedEntity && selectedEntity.kind !== 'vault') {
        e.preventDefault();
        startInlineRename(selectedEntity);
      } else if (e.key === 'Delete' && selectedEntity && selectedEntity.kind !== 'vault') {
        e.preventDefault();
        if (selectedEntity.kind === 'folder') {
          const fld = folderMap.get(selectedEntity.id);
          if (fld && canDeleteFolder(fld)) requestDeleteFolder(fld);
        } else {
          const fl = fileMap.get(selectedEntity.id);
          if (fl && canManageFile(fl)) requestDeleteFile(fl);
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'x' && selectedEntity) {
        e.preventDefault();
        handleCutSelected(selectedEntity);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v' && clipboardCut) {
        e.preventDefault();
        void handlePasteMove();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        openCreateFolderModal();
      } else if (e.key === 'Escape') {
        setFlyout(null);
        setSelectedEntity(null);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    viewerFile,
    showUploadModal,
    folderModalMode,
    editingFile,
    deleteTarget,
    renamingEntity,
    editingAddress,
    selectedEntity,
    clipboardCut,
    goBack,
    goForward,
    goUp,
    handleOpenEntity,
  ]);

  // Selected objects for Toolbar, Details Inspector & Status Bar
  const selectedFolder =
    selectedEntity?.kind === 'folder' ? folderMap.get(selectedEntity.id) || null : null;
  const selectedFile =
    selectedEntity?.kind === 'file' ? fileMap.get(selectedEntity.id) || null : null;
  const isVaultSelected = selectedEntity?.kind === 'vault';

  const inspectorSubject = selectedFile
    ? { kind: 'file' as const, file: selectedFile }
    : selectedFolder
    ? { kind: 'folder' as const, folder: selectedFolder }
    : isVaultSelected
    ? { kind: 'vault' as const }
    : currentFolder
    ? { kind: 'folder' as const, folder: currentFolder }
    : { kind: 'vault' as const };

  const visibleItemsCount =
    (isRootOverview ? displayedFolders.length + 1 : displayedFolders.length) +
    displayedFiles.length;

  const commitAddressNavigation = () => {
    setEditingAddress(false);
    const segments = addressDraft
      .split(/[>\\/]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const lastSeg = segments[segments.length - 1]?.toLowerCase() || '';
    if (
      !lastSeg ||
      lastSeg === 'shared drives' ||
      lastSeg === 'share folder' ||
      lastSeg === 'root' ||
      lastSeg.includes('krushna kejmin project')
    ) {
      clearFilters();
      navigateToFolder('');
      return;
    }
    const matched = visibleFolders.find((f) => f.name.toLowerCase() === lastSeg);
    if (matched) {
      navigateToFolder(matched.folderId);
    } else {
      onToast(`Could not find folder "${addressDraft}".`);
    }
  };

  const openContextMenuAt = (
    e: React.MouseEvent,
    entity: SelectedEntity
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setSelectedEntity(entity);
    setFlyout({ kind: 'item', x: e.clientX, y: e.clientY, entity });
  };

  const openBlankContextMenuAt = (e: React.MouseEvent) => {
    e.preventDefault();
    setSelectedEntity(null);
    setFlyout({ kind: 'blank', x: e.clientX, y: e.clientY });
  };

  const renderSortIndicator = (col: SortColumn) => {
    if (sortCol !== col) return null;
    return sortDir === 'asc' ? (
      <svg width="10" height="6" viewBox="0 0 10 6" fill="none" className="text-blue-600 dark:text-blue-400">
        <path d="M1 5L5 1L9 5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    ) : (
      <svg width="10" height="6" viewBox="0 0 10 6" fill="none" className="text-blue-600 dark:text-blue-400">
        <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  };

  // Render the Files & Subfolders Explorer View (Details Table or Tiles Grid)
  const renderItemsExplorer = (includeSubfoldersInList: boolean) => {
    const foldersInList = includeSubfoldersInList ? displayedFolders : [];
    const totalCount = foldersInList.length + displayedFiles.length;

    if (totalCount === 0) {
      return (
        <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 bg-white/80 dark:bg-slate-900/50 py-12 px-4 text-center">
          <div className="text-[14.5px] font-semibold text-slate-800 dark:text-slate-100">
            {hasGlobalFilter
              ? 'No items match your search or filters.'
              : currentFolder
              ? `No files or subfolders in "${currentFolder.name}" yet.`
              : 'No files uploaded yet.'}
          </div>
          <div className="mt-1 text-[12.5px] text-slate-700 dark:text-slate-300">
            {hasGlobalFilter
              ? 'Clear search or filters to browse all folders and files.'
              : 'Drag and drop files here, or upload unlimited documents directly to Firebase Storage.'}
          </div>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {hasGlobalFilter ? (
              <button
                type="button"
                onClick={clearFilters}
                className="h-8 px-4 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
              >
                Clear filters
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => openUploadModal()}
                  className="h-8 px-4 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors cursor-pointer"
                >
                  Upload Files
                </button>
                <button
                  type="button"
                  onClick={openCreateFolderModal}
                  className="h-8 px-4 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
                >
                  + New Folder
                </button>
              </>
            )}
          </div>
        </div>
      );
    }

    if (viewMode === 'tiles') {
      return (
        <div className="sh-tiles-grid pt-1">
          {foldersInList.map((folder) => {
            const isSelected =
              selectedEntity?.kind === 'folder' && selectedEntity.id === folder.folderId;
            const isRenaming =
              renamingEntity?.kind === 'folder' && renamingEntity.id === folder.folderId;
            const isCut =
              clipboardCut?.kind === 'folder' && clipboardCut.id === folder.folderId;
            const stats = getFolderStats(folder.folderId);
            const deletable = canDeleteFolder(folder);

            return (
              <div
                key={folder.folderId}
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedEntity({ kind: 'folder', id: folder.folderId });
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  if (!isRenaming) navigateToFolder(folder.folderId);
                }}
                onContextMenu={(e) =>
                  openContextMenuAt(e, { kind: 'folder', id: folder.folderId })
                }
                className={`group flex items-center gap-3 p-3 rounded-xl border transition-all duration-150 cursor-pointer ${
                  isSelected
                    ? 'bg-blue-50/90 dark:bg-blue-950/50 border-blue-500 shadow-xs'
                    : 'bg-white dark:bg-slate-800/80 border-slate-200 dark:border-slate-700/80 hover:border-slate-300 dark:hover:border-slate-600 hover:shadow-md hover:-translate-y-0.5'
                } ${isCut ? 'opacity-50' : ''}`}
              >
                <div className="w-9 h-9 flex items-center justify-center shrink-0">
                  <FolderSvg size={32} />
                </div>
                <div className="min-w-0 flex-1">
                  {isRenaming ? (
                    <input
                      ref={inlineRenameInputRef}
                      type="text"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void commitInlineRename();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setRenamingEntity(null);
                        }
                      }}
                      onBlur={() => void commitInlineRename()}
                      className="w-full h-6 px-1.5 rounded border border-blue-500 bg-white dark:bg-slate-900 text-[13px] text-slate-900 dark:text-slate-100 outline-none select-text"
                    />
                  ) : (
                    <div
                      className="text-[13px] font-semibold text-slate-900 dark:text-slate-100 truncate"
                      title={folder.name}
                    >
                      {folder.name}
                    </div>
                  )}
                  <div className="text-[11.5px] text-slate-700 dark:text-slate-300 truncate mt-0.5">
                    File folder · {stats.directFiles} files
                  </div>
                </div>
                {deletable && !isRenaming && (
                  <button
                    type="button"
                    title="Delete folder"
                    onClick={(e) => {
                      e.stopPropagation();
                      requestDeleteFolder(folder);
                    }}
                    className={`${
                      isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                    } w-7 h-7 rounded-md border border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-700 text-slate-500 hover:text-red-600 hover:border-red-400 dark:text-slate-300 dark:hover:text-red-400 flex items-center justify-center shrink-0 transition-opacity cursor-pointer`}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                      <path
                        d="M3 4.5H13M6 4.5V3H10V4.5M5 4.5V13H11V4.5"
                        stroke="currentColor"
                        strokeWidth="1.3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
              </div>
            );
          })}

          {displayedFiles.map((file) => {
            const isSelected =
              selectedEntity?.kind === 'file' && selectedEntity.id === file.fileId;
            const isRenaming =
              renamingEntity?.kind === 'file' && renamingEntity.id === file.fileId;
            const isCut = clipboardCut?.kind === 'file' && clipboardCut.id === file.fileId;
            const canDownload = file.allowDownload !== false || canManageFile(file);

            return (
              <div
                key={file.fileId}
                onMouseEnter={() => prefetchFileOnHover(file)}
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedEntity({ kind: 'file', id: file.fileId });
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  if (!isRenaming) void loadFileIntoViewer(file);
                }}
                onContextMenu={(e) => openContextMenuAt(e, { kind: 'file', id: file.fileId })}
                className={`group flex items-center gap-3 p-3 rounded-xl border transition-all duration-150 cursor-pointer ${
                  isSelected
                    ? 'bg-blue-50/90 dark:bg-blue-950/50 border-blue-500 shadow-xs'
                    : 'bg-white dark:bg-slate-800/80 border-slate-200 dark:border-slate-700/80 hover:border-slate-300 dark:hover:border-slate-600 hover:shadow-md hover:-translate-y-0.5'
                } ${isCut ? 'opacity-50' : ''}`}
              >
                <div className="w-9 h-9 flex items-center justify-center shrink-0">
                  <FileTypeSvg mimeType={file.mimeType} fileName={file.name} size={32} />
                </div>
                <div className="min-w-0 flex-1">
                  {isRenaming ? (
                    <input
                      ref={inlineRenameInputRef}
                      type="text"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void commitInlineRename();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setRenamingEntity(null);
                        }
                      }}
                      onBlur={() => void commitInlineRename()}
                      className="w-full h-6 px-1.5 rounded border border-blue-500 bg-white dark:bg-slate-900 text-[13px] text-slate-900 dark:text-slate-100 outline-none select-text"
                    />
                  ) : (
                    <div
                      className="text-[13px] font-semibold text-slate-900 dark:text-slate-100 truncate"
                      title={file.name}
                    >
                      {file.name}
                    </div>
                  )}
                  <div className="text-[11.5px] text-slate-700 dark:text-slate-300 truncate mt-0.5 tabular-nums">
                    {describeFileType(file.mimeType, file.name)} · {formatFileSize(file.sizeBytes)}
                  </div>
                </div>
                {canDownload && (
                  <button
                    type="button"
                    title="Download file"
                    disabled={downloadingFileId === file.fileId}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleInAppDownload(file);
                    }}
                    className="opacity-0 group-hover:opacity-100 focus:opacity-100 w-7 h-7 rounded-md border border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-700 text-slate-600 dark:text-slate-200 hover:text-blue-600 hover:border-blue-400 flex items-center justify-center shrink-0 transition-opacity cursor-pointer"
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                      <path
                        d="M8 2.5V10.5M8 10.5L5 7.5M8 10.5L11 7.5M3 13H13"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      );
    }

    // Authentic Windows 11 Details List Table
    return (
      <div className="w-full min-w-[812px] bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-slate-700/80 rounded-xl shadow-xs px-2 pt-1.5 pb-2.5">
        <div className="sh-details-row h-9 border-b border-slate-200 dark:border-slate-700/80 text-[12px] font-semibold text-slate-700 dark:text-slate-300 sticky top-0 bg-white dark:bg-slate-900 z-5">
          <button
            type="button"
            onClick={() => toggleSortColumn('name')}
            className="flex items-center justify-between h-6 px-3 border-r border-slate-200/80 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 transition-colors cursor-pointer text-left"
          >
            <span>Name</span>
            {renderSortIndicator('name')}
          </button>
          <button
            type="button"
            onClick={() => toggleSortColumn('modified')}
            className="flex items-center justify-between h-6 px-3 border-r border-slate-200/80 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 transition-colors cursor-pointer text-left"
          >
            <span>Date modified</span>
            {renderSortIndicator('modified')}
          </button>
          <button
            type="button"
            onClick={() => toggleSortColumn('type')}
            className="flex items-center justify-between h-6 px-3 border-r border-slate-200/80 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 transition-colors cursor-pointer text-left"
          >
            <span>Type</span>
            {renderSortIndicator('type')}
          </button>
          <button
            type="button"
            onClick={() => toggleSortColumn('sizeBytes')}
            className="flex items-center justify-end gap-1.5 h-6 px-3 border-r border-slate-200/80 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 transition-colors cursor-pointer text-right"
          >
            {renderSortIndicator('sizeBytes')}
            <span>Size</span>
          </button>
          <div className="h-6 px-3 flex items-center justify-end text-right">Actions</div>
        </div>

        <div className="flex flex-col gap-0.5 mt-1.5">
          {foldersInList.map((folder) => {
            const isSelected =
              selectedEntity?.kind === 'folder' && selectedEntity.id === folder.folderId;
            const isRenaming =
              renamingEntity?.kind === 'folder' && renamingEntity.id === folder.folderId;
            const isCut =
              clipboardCut?.kind === 'folder' && clipboardCut.id === folder.folderId;
            const manageable = canManageFolder(folder);
            const deletable = canDeleteFolder(folder);
            const stats = getFolderStats(folder.folderId);

            return (
              <div
                key={folder.folderId}
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedEntity({ kind: 'folder', id: folder.folderId });
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  if (!isRenaming) navigateToFolder(folder.folderId);
                }}
                onContextMenu={(e) =>
                  openContextMenuAt(e, { kind: 'folder', id: folder.folderId })
                }
                className={`group sh-details-row h-[40px] rounded-lg border text-[13px] transition-colors cursor-default ${
                  isSelected
                    ? 'bg-blue-50/90 dark:bg-blue-950/55 border-blue-300 dark:border-blue-700'
                    : 'border-transparent hover:bg-slate-100/80 dark:hover:bg-slate-800/70'
                } ${isCut ? 'opacity-50' : ''}`}
              >
                <div className="flex items-center gap-2.5 px-3 min-w-0">
                  <span className="shrink-0 flex items-center">
                    <FolderSvg size={19} />
                  </span>
                  {isRenaming ? (
                    <input
                      ref={inlineRenameInputRef}
                      type="text"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void commitInlineRename();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setRenamingEntity(null);
                        }
                      }}
                      onBlur={() => void commitInlineRename()}
                      className="flex-1 min-w-[100px] h-6 px-2 rounded border border-blue-500 bg-white dark:bg-slate-900 text-[13px] text-slate-900 dark:text-slate-100 outline-none select-text"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigateToFolder(folder.folderId);
                      }}
                      className="text-left font-medium text-slate-900 dark:text-slate-100 hover:text-blue-600 dark:hover:text-blue-400 truncate cursor-pointer"
                      title={folder.name}
                    >
                      {folder.name}
                    </button>
                  )}
                </div>
                <div className="px-3 text-[12.5px] text-slate-700 dark:text-slate-300 truncate tabular-nums">
                  {formatDateTimeExplorer(folder.updatedAt || folder.createdAt)}
                </div>
                <div className="px-3 text-[12.5px] text-slate-700 dark:text-slate-300 truncate">
                  File folder · {stats.directFiles} items
                </div>
                <div className="px-3 text-[12.5px] text-slate-700 dark:text-slate-300 text-right tabular-nums">
                  {stats.recursiveBytes > 0 ? formatFileSize(stats.recursiveBytes) : '—'}
                </div>
                <div className="px-2.5 flex items-center justify-end gap-1.5 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      navigateToFolder(folder.folderId);
                    }}
                    className="h-6 px-2.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-[11.5px] font-medium text-slate-700 dark:text-slate-200 hover:border-blue-500 hover:text-blue-600 transition-colors cursor-pointer"
                  >
                    Open
                  </button>
                  {manageable && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openEditFolderModal(folder);
                      }}
                      className="h-6 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-[11.5px] font-medium text-slate-600 dark:text-slate-300 hover:border-slate-400 transition-colors cursor-pointer"
                    >
                      Edit
                    </button>
                  )}
                  {deletable && (
                    <button
                      type="button"
                      title="Delete folder"
                      onClick={(e) => {
                        e.stopPropagation();
                        requestDeleteFolder(folder);
                      }}
                      className="h-6 px-2 rounded border border-red-200 dark:border-red-900/70 bg-white dark:bg-slate-800 text-[11.5px] font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 hover:border-red-400 transition-colors cursor-pointer"
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>
            );
          })}

          {displayedFiles.map((file) => {
            const isSelected =
              selectedEntity?.kind === 'file' && selectedEntity.id === file.fileId;
            const isRenaming =
              renamingEntity?.kind === 'file' && renamingEntity.id === file.fileId;
            const isCut = clipboardCut?.kind === 'file' && clipboardCut.id === file.fileId;
            const manageable = canManageFile(file);
            const canDownload = file.allowDownload !== false || manageable;
            const parentFld = file.folderId ? folderMap.get(file.folderId) : null;

            return (
              <div
                key={file.fileId}
                onMouseEnter={() => prefetchFileOnHover(file)}
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedEntity({ kind: 'file', id: file.fileId });
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  if (!isRenaming) void loadFileIntoViewer(file);
                }}
                onContextMenu={(e) => openContextMenuAt(e, { kind: 'file', id: file.fileId })}
                className={`group sh-details-row h-[40px] rounded-lg border text-[13px] transition-colors cursor-default ${
                  isSelected
                    ? 'bg-blue-50/90 dark:bg-blue-950/55 border-blue-300 dark:border-blue-700'
                    : 'border-transparent hover:bg-slate-100/80 dark:hover:bg-slate-800/70'
                } ${isCut ? 'opacity-50' : ''}`}
              >
                <div className="flex items-center gap-2.5 px-3 min-w-0">
                  <span className="shrink-0 flex items-center">
                    <FileTypeSvg mimeType={file.mimeType} fileName={file.name} size={19} />
                  </span>
                  {isRenaming ? (
                    <input
                      ref={inlineRenameInputRef}
                      type="text"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void commitInlineRename();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setRenamingEntity(null);
                        }
                      }}
                      onBlur={() => void commitInlineRename()}
                      className="flex-1 min-w-[100px] h-6 px-2 rounded border border-blue-500 bg-white dark:bg-slate-900 text-[13px] text-slate-900 dark:text-slate-100 outline-none select-text"
                    />
                  ) : (
                    <div className="min-w-0 flex-1 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void loadFileIntoViewer(file);
                        }}
                        className="text-left font-medium text-slate-900 dark:text-slate-100 hover:text-blue-600 dark:hover:text-blue-400 truncate cursor-pointer"
                        title={`View "${file.name}"`}
                      >
                        {file.name}
                      </button>
                      {parentFld && (hasGlobalFilter || !currentFolderId) && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            clearFilters();
                            navigateToFolder(parentFld.folderId);
                          }}
                          className="hidden sm:inline-block shrink-0 text-[11px] text-blue-600 dark:text-blue-400 hover:underline truncate max-w-[120px] cursor-pointer"
                          title={`Open ${parentFld.name}`}
                        >
                          / {parentFld.name}
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <div className="px-3 text-[12.5px] text-slate-700 dark:text-slate-300 truncate tabular-nums">
                  {formatDateTimeExplorer(file.updatedAt || file.createdAt)}
                </div>

                <div
                  className="px-3 text-[12.5px] text-slate-700 dark:text-slate-300 truncate"
                  title={`${describeFileType(file.mimeType, file.name)} · ${file.uploadedBy}`}
                >
                  {describeFileType(file.mimeType, file.name)}
                </div>

                <div className="px-3 text-[12.5px] text-slate-600 dark:text-slate-300 text-right tabular-nums whitespace-nowrap">
                  {formatFileSize(file.sizeBytes)}
                </div>

                <div className="px-2.5 flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void loadFileIntoViewer(file);
                    }}
                    className="h-6 px-2.5 rounded bg-blue-600 hover:bg-blue-700 text-white text-[11.5px] font-medium transition-colors cursor-pointer"
                  >
                    View
                  </button>
                  {canDownload && (
                    <button
                      type="button"
                      disabled={downloadingFileId === file.fileId}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleInAppDownload(file);
                      }}
                      className="h-6 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-[11.5px] font-medium text-slate-700 dark:text-slate-200 hover:border-blue-500 hover:text-blue-600 disabled:opacity-50 transition-colors cursor-pointer"
                    >
                      {downloadingFileId === file.fileId ? '...' : 'Save'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div
      id="v-share"
      className="view on"
      style={{
        fontFamily:
          '"Plus Jakarta Sans", "Segoe UI Variable", "Segoe UI", system-ui, -apple-system, sans-serif',
      }}
    >
      <div
        className={`sh-win11 flex flex-col rounded-xl border border-slate-200 dark:border-slate-700/80 bg-[#f8fafc] dark:bg-slate-900 shadow-sm overflow-hidden h-[calc(100vh-110px)] min-h-[540px] select-none ${
          dragActive ? 'ring-2 ring-blue-500 ring-offset-2 dark:ring-offset-slate-900' : ''
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          if (canUploadHere) setDragActive(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDragActive(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragActive(false);
          if (e.dataTransfer.files?.length) {
            openUploadModal(Array.from(e.dataTransfer.files));
          }
        }}
      >
        {/* =================================================================
            1. TOP NAVIGATION & BREADCRUMB ADDRESS BAR (WINDOWS 11 FLUENT)
           ================================================================= */}
        <header className="flex items-center gap-2.5 px-4 py-2.5 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex-wrap z-10">
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              disabled={navHistoryIdx <= 0}
              onClick={goBack}
              title="Back (Alt + Left Arrow)"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:text-slate-300 dark:disabled:text-slate-600 disabled:hover:bg-transparent transition-colors cursor-pointer disabled:cursor-default"
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                <path
                  d="M14 8H2.5M2.5 8L7.5 3M2.5 8L7.5 13"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <button
              type="button"
              disabled={navHistoryIdx >= navHistory.length - 1}
              onClick={goForward}
              title="Forward (Alt + Right Arrow)"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:text-slate-300 dark:disabled:text-slate-600 disabled:hover:bg-transparent transition-colors cursor-pointer disabled:cursor-default"
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                <path
                  d="M2 8H13.5M13.5 8L8.5 3M13.5 8L8.5 13"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <button
              type="button"
              disabled={!currentFolderId}
              onClick={goUp}
              title="Up to parent folder (Backspace)"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:text-slate-300 dark:disabled:text-slate-600 disabled:hover:bg-transparent transition-colors cursor-pointer disabled:cursor-default"
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                <path
                  d="M8 14V2.5M8 2.5L3 7.5M8 2.5L13 7.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedEntity(null);
                onToast('Synced with Firebase Storage');
              }}
              title="Refresh"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
                <path
                  d="M13.5 8A5.5 5.5 0 1 1 11.8 4.05M13.5 2.5V5.5H10.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>

          {/* Breadcrumb Address Bar */}
          <div
            onClick={() => {
              if (!editingAddress) {
                setAddressDraft(getFolderPathLabel(currentFolderId));
                setEditingAddress(true);
              }
            }}
            title="Click empty space to type folder path"
            className={`flex-1 min-w-[220px] h-9 rounded-lg border px-2.5 flex items-center transition-all ${
              editingAddress
                ? 'bg-white dark:bg-slate-950 border-blue-600 ring-3 ring-blue-500/15'
                : 'bg-slate-100 dark:bg-slate-800/90 border-slate-200 dark:border-slate-700 hover:bg-slate-200/60 dark:hover:bg-slate-800'
            }`}
          >
            {editingAddress ? (
              <input
                ref={addressInputRef}
                type="text"
                value={addressDraft}
                onChange={(e) => setAddressDraft(e.target.value)}
                onBlur={commitAddressNavigation}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitAddressNavigation();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setEditingAddress(false);
                  }
                }}
                spellCheck={false}
                className="w-full h-full text-[13px] text-slate-900 dark:text-slate-100 select-text"
              />
            ) : (
              <div className="flex items-center gap-0.5 flex-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    clearFilters();
                    navigateToFolder('');
                  }}
                  title="Shared Drives Root"
                  className="w-6 h-6 rounded flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700 shrink-0 cursor-pointer"
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                    <rect
                      x="2"
                      y="2.5"
                      width="12"
                      height="8.5"
                      rx="1"
                      stroke="currentColor"
                      strokeWidth="1.25"
                    />
                    <path
                      d="M5.5 13.5H10.5M8 11V13.5"
                      stroke="currentColor"
                      strokeWidth="1.25"
                      strokeLinecap="round"
                    />
                  </svg>
                </button>
                <span className="text-slate-600 dark:text-slate-400 px-0.5 shrink-0">
                  <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                    <path
                      d="M4.5 2.5L8 6L4.5 9.5"
                      stroke="currentColor"
                      strokeWidth="1.3"
                      strokeLinecap="round"
                    />
                  </svg>
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    clearFilters();
                    navigateToFolder('');
                  }}
                  className={`px-2 py-1 rounded text-[12.5px] whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    !currentFolderId
                      ? 'font-semibold text-slate-900 dark:text-white bg-white/80 dark:bg-slate-700 shadow-2xs'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
                  }`}
                >
                  Shared Drives
                </button>

                {breadcrumbs.map((crumb, idx) => (
                  <React.Fragment key={crumb.folderId}>
                    <span className="text-slate-600 dark:text-slate-400 px-0.5 shrink-0">
                      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                        <path
                          d="M4.5 2.5L8 6L4.5 9.5"
                          stroke="currentColor"
                          strokeWidth="1.3"
                          strokeLinecap="round"
                        />
                      </svg>
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigateToFolder(crumb.folderId);
                      }}
                      className={`px-2 py-1 rounded text-[12.5px] whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                        idx === breadcrumbs.length - 1
                          ? 'font-semibold text-slate-900 dark:text-white bg-white/80 dark:bg-slate-700 shadow-2xs'
                          : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
                      }`}
                    >
                      {crumb.name}
                    </button>
                  </React.Fragment>
                ))}
              </div>
            )}
          </div>

          {/* Search Input Pill */}
          <div className="w-full sm:w-64 h-9 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/90 hover:border-slate-300 dark:hover:border-slate-600 focus-within:bg-white dark:focus-within:bg-slate-950 focus-within:border-blue-600 focus-within:ring-3 focus-within:ring-blue-500/15 px-3 flex items-center gap-2 transition-all">
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              className="text-slate-500 shrink-0"
            >
              <circle cx="7" cy="7" r="5" stroke="currentColor" strokeWidth="1.4" />
              <path
                d="M11 11L14.5 14.5"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={currentFolder ? `Search ${currentFolder.name}` : 'Search Shared Drives'}
              className="flex-1 min-w-0 text-[12.5px] text-slate-950 dark:text-slate-100 placeholder:text-slate-600 dark:placeholder:text-slate-400 select-text"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                title="Clear search"
                className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 p-0.5 rounded cursor-pointer"
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M4 4L12 12M12 4L4 12"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            )}
          </div>
        </header>

        {/* =================================================================
            2. FLUENT COMMAND & FILTER BAR
           ================================================================= */}
        <div className="flex items-center justify-between gap-2 px-4 py-2 bg-white/85 dark:bg-slate-900/90 border-b border-slate-200 dark:border-slate-800 flex-wrap">
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              onClick={() => openUploadModal()}
              className="h-8 px-3 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[12.5px] font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <path
                  d="M8 10.5V2.5M8 2.5L5 5.5M8 2.5L11 5.5M3 13H13"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              Upload Files
            </button>

            <button
              type="button"
              onClick={openCreateFolderModal}
              className="h-8 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-[12.5px] font-medium text-slate-700 dark:text-slate-200 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FolderSvg size={15} />
              New Folder
            </button>

            {(selectedFile || selectedFolder) && (
              <>
                <span className="w-px h-5 bg-slate-200 dark:bg-slate-700 mx-1" />

                <button
                  type="button"
                  onClick={() => handleOpenEntity(selectedEntity)}
                  className="h-8 px-2.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-[12.5px] font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap cursor-pointer"
                >
                  {selectedFile ? 'View' : 'Open'}
                </button>

                {selectedFile &&
                  (selectedFile.allowDownload !== false || canManageFile(selectedFile)) && (
                    <button
                      type="button"
                      disabled={downloadingFileId === selectedFile.fileId}
                      onClick={() => void handleInAppDownload(selectedFile)}
                      className="h-8 px-2.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-[12.5px] font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap cursor-pointer disabled:opacity-50"
                    >
                      {downloadingFileId === selectedFile.fileId ? 'Saving...' : 'Download'}
                    </button>
                  )}

                {((selectedFile && canManageFile(selectedFile)) ||
                  (selectedFolder && canManageFolder(selectedFolder))) && (
                  <>
                    <button
                      type="button"
                      onClick={() => startInlineRename(selectedEntity)}
                      title="Rename (F2)"
                      className="h-8 px-2.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-[12.5px] font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap cursor-pointer"
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCutSelected(selectedEntity)}
                      title="Cut / Move (Ctrl+X)"
                      className="h-8 px-2.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-[12.5px] font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap cursor-pointer"
                    >
                      Move
                    </button>
                  </>
                )}

                {((selectedFile && canManageFile(selectedFile)) ||
                  (selectedFolder && canDeleteFolder(selectedFolder))) && (
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedFile) requestDeleteFile(selectedFile);
                      else if (selectedFolder) requestDeleteFolder(selectedFolder);
                    }}
                    title="Delete (Del)"
                    className="h-8 px-2.5 rounded-lg hover:bg-red-50 dark:hover:bg-red-950/50 text-[12.5px] font-medium text-red-600 dark:text-red-400 whitespace-nowrap cursor-pointer"
                  >
                    {selectedFolder ? 'Delete Folder' : 'Delete'}
                  </button>
                )}
              </>
            )}

            {clipboardCut && (
              <>
                <span className="w-px h-5 bg-slate-200 dark:bg-slate-700 mx-1" />
                <button
                  type="button"
                  onClick={() => void handlePasteMove()}
                  className="h-8 px-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700 text-[12px] font-semibold text-amber-800 dark:text-amber-300 whitespace-nowrap cursor-pointer"
                >
                  Paste here (Ctrl+V)
                </button>
                <button
                  type="button"
                  onClick={() => setClipboardCut(null)}
                  className="h-8 px-2 rounded-lg text-[12px] text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
                >
                  Cancel move
                </button>
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShowFilterBar((prev) => !prev)}
              className={`h-8 px-2.5 rounded-lg border text-[12.5px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                showFilterBar || hasGlobalFilter
                  ? 'bg-blue-50 dark:bg-blue-950/60 border-blue-300 dark:border-blue-700 text-blue-700 dark:text-blue-300'
                  : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700'
              }`}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path
                  d="M2 3.5H14L9.5 8.8V12.5L6.5 14V8.8L2 3.5Z"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinejoin="round"
                />
              </svg>
              Filters{hasGlobalFilter ? ' · Active' : ''}
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                setFlyout((prev) =>
                  prev?.kind === 'sort' ? null : { kind: 'sort', x: rect.left, y: rect.bottom + 6 }
                );
              }}
              className="h-8 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-[12.5px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <span>Sort</span>
              <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                <path
                  d="M2.5 4.5L6 8L9.5 4.5"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
              </svg>
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                setFlyout((prev) =>
                  prev?.kind === 'view' ? null : { kind: 'view', x: rect.left, y: rect.bottom + 6 }
                );
              }}
              className="h-8 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-[12.5px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <span>View</span>
              <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                <path
                  d="M2.5 4.5L6 8L9.5 4.5"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                />
              </svg>
            </button>

            <button
              type="button"
              onClick={() => setDetailsOpen((prev) => !prev)}
              className={`h-8 px-2.5 rounded-lg border text-[12.5px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                detailsOpen
                  ? 'bg-blue-50 dark:bg-blue-950/60 border-blue-400 dark:border-blue-600 text-blue-700 dark:text-blue-300'
                  : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700'
              }`}
              title="Toggle Details Inspector"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <rect
                  x="2"
                  y="2.5"
                  width="12"
                  height="11"
                  rx="1.5"
                  stroke="currentColor"
                  strokeWidth="1.3"
                />
                <path d="M10.5 2.5V13.5" stroke="currentColor" strokeWidth="1.3" />
              </svg>
              Details
            </button>
          </div>
        </div>

        {/* Collapsible Filter Ribbon */}
        {(showFilterBar || hasGlobalFilter) && (
          <div className="px-4 py-2 bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2.5 flex-wrap">
            <div className="flex items-center gap-1.5 px-2.5 h-7 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
              <span className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Category:</span>
              <select
                aria-label="Category"
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="text-[12px] font-medium text-slate-800 dark:text-slate-200 cursor-pointer"
              >
                <option value="All">All</option>
                {SHARED_FILE_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-1.5 px-2.5 h-7 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
              <span className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Branch:</span>
              <select
                aria-label="Branch"
                value={branchFilter}
                onChange={(e) => setBranchFilter(e.target.value)}
                className="text-[12px] font-medium text-slate-800 dark:text-slate-200 cursor-pointer"
              >
                <option value="All">All</option>
                {branches.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-1.5 px-2.5 h-7 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
              <span className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Location:</span>
              <select
                aria-label="Location"
                value={locationFilter}
                onChange={(e) => setLocationFilter(e.target.value)}
                className="text-[12px] font-medium text-slate-800 dark:text-slate-200 cursor-pointer"
              >
                <option value="All">All</option>
                {locations.map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-1.5 px-2.5 h-7 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900">
              <span className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Access:</span>
              <select
                aria-label="Access"
                value={accessFilter}
                onChange={(e) =>
                  setAccessFilter(e.target.value as 'all' | 'mine' | 'public' | 'restricted')
                }
                className="text-[12px] font-medium text-slate-800 dark:text-slate-200 cursor-pointer"
              >
                <option value="all">All accessible</option>
                <option value="mine">Uploaded by me</option>
                <option value="public">All team</option>
                <option value="restricted">Restricted</option>
              </select>
            </div>

            {hasGlobalFilter && (
              <button
                type="button"
                onClick={clearFilters}
                className="h-7 px-2.5 rounded-md text-[12px] font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/60 cursor-pointer"
              >
                Reset filters
              </button>
            )}
          </div>
        )}

        {/* Storage Permissions Alert Banner (only shown if rules fail) */}
        {storageError && (
          <div className="mx-4 mt-3 p-3 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-200 text-xs flex items-start justify-between gap-3">
            <div className="flex-1">
              <div className="font-semibold">{storageError}</div>
              <div className="mt-1 opacity-90">
                Folder path: <code>{storageFolderUri}</code>
              </div>
              <div className="mt-2 flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(FIREBASE_STORAGE_RULES_TEXT).then(
                      () => onToast('Copied Firebase Storage rules to clipboard'),
                      () => onToast('Copy rules from storage.rules')
                    );
                  }}
                  className="h-7 px-2.5 rounded border border-red-400 bg-white dark:bg-slate-900 text-red-700 dark:text-red-300 font-semibold cursor-pointer"
                >
                  Copy Storage Rules
                </button>
                <span className="opacity-85">
                  Paste in Firebase Console → Storage → Rules → Publish
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setStorageError(null)}
              aria-label="Dismiss error"
              className="font-bold text-sm px-1 cursor-pointer"
            >
              ×
            </button>
          </div>
        )}

        {/* =================================================================
            3. MAIN WORKSPACE: CONTENT PANE + RIGHT DETAILS INSPECTOR
           ================================================================= */}
        <div className="flex flex-1 min-h-0 relative bg-[#f8fafc] dark:bg-slate-900">
          <div
            className="flex-1 overflow-y-auto overflow-x-auto p-5 sm:p-6"
            onClick={() => setSelectedEntity(null)}
            onContextMenu={openBlankContextMenuAt}
          >
            {isRootOverview ? (
              <>
                {/* Windows 11 "Shared drives & workgroups" Grid */}
                <section className="mb-7">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDrivesSectionCollapsed((prev) => !prev);
                    }}
                    className="inline-flex items-center gap-2 text-[14px] font-semibold text-slate-800 dark:text-slate-100 px-2.5 py-1.5 rounded-lg hover:bg-slate-200/70 dark:hover:bg-slate-800 mb-3.5 transition-colors cursor-pointer"
                  >
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 12 12"
                      fill="none"
                      className={`text-slate-500 transition-transform duration-150 ${
                        drivesSectionCollapsed ? '-rotate-90' : ''
                      }`}
                    >
                      <path
                        d="M2.5 4.5L6 8L9.5 4.5"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                      />
                    </svg>
                    <span>
                      Shared drives &amp; workgroups ({displayedFolders.length + 1})
                    </span>
                  </button>

                  {!drivesSectionCollapsed && (
                    <div className="sh-drives-grid pl-0.5">
                      {/* Primary Firebase Storage Vault Drive Card */}
                      <div
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedEntity({ kind: 'vault' });
                        }}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          setDetailsOpen(true);
                          setSelectedEntity({ kind: 'vault' });
                        }}
                        onContextMenu={(e) => openContextMenuAt(e, { kind: 'vault' })}
                        className={`flex items-center gap-3.5 px-4 py-3.5 rounded-xl border transition-all duration-150 cursor-pointer min-h-[80px] ${
                          isVaultSelected
                            ? 'bg-blue-50/90 dark:bg-blue-950/55 border-blue-600 ring-1 ring-blue-600 shadow-xs'
                            : 'bg-white dark:bg-slate-800/90 border-slate-200 dark:border-slate-700/80 shadow-xs hover:border-slate-300 dark:hover:border-slate-600 hover:shadow-md hover:-translate-y-0.5'
                        }`}
                      >
                        <div
                          className={`w-[50px] h-[46px] rounded-[10px] border flex items-center justify-center shrink-0 ${
                            isVaultSelected
                              ? 'bg-white dark:bg-slate-900 border-blue-200 dark:border-blue-800'
                              : 'bg-slate-50 dark:bg-slate-900/70 border-slate-100 dark:border-slate-700'
                          }`}
                        >
                          <DriveSvg badge="windows" />
                        </div>
                        <div className="flex-1 min-w-0 flex flex-col gap-1.5">
                          <div className="text-[13.5px] font-semibold text-slate-900 dark:text-slate-100 truncate">
                            krushna kejmin project (F:)
                          </div>
                          <div className="w-full h-[7px] rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-linear-to-r from-blue-600 to-blue-500 transition-all duration-300"
                              style={{
                                width: `${Math.min(
                                  100,
                                  Math.max(
                                    allStorageBytes > 0 ? 8 : 2,
                                    Math.round((allStorageBytes / (5 * 1024 * 1024 * 1024)) * 100)
                                  )
                                )}%`,
                              }}
                            />
                          </div>
                          <div className="text-[12px] text-slate-700 dark:text-slate-300 truncate tabular-nums">
                            {formatFileSize(allStorageBytes)} used · {sharedFiles.length} files
                            {isDeveloper
                              ? ` · Cost: ${formattedStorageCostInr}/mo`
                              : ' · Unlimited'}
                          </div>
                        </div>
                      </div>

                      {/* Workgroup Root Folder Drive Cards */}
                      {displayedFolders.map((folder) => {
                        const stats = getFolderStats(folder.folderId);
                        const isSelected =
                          selectedEntity?.kind === 'folder' &&
                          selectedEntity.id === folder.folderId;
                        const isRenaming =
                          renamingEntity?.kind === 'folder' &&
                          renamingEntity.id === folder.folderId;
                        const isCut =
                          clipboardCut?.kind === 'folder' && clipboardCut.id === folder.folderId;
                        const sharePct =
                          allStorageBytes > 0
                            ? Math.min(
                                100,
                                Math.max(
                                  stats.recursiveBytes > 0 ? 6 : 2,
                                  Math.round((stats.recursiveBytes / allStorageBytes) * 100)
                                )
                              )
                            : 3;

                        return (
                          <div
                            key={folder.folderId}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedEntity({ kind: 'folder', id: folder.folderId });
                            }}
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              if (!isRenaming) navigateToFolder(folder.folderId);
                            }}
                            onContextMenu={(e) =>
                              openContextMenuAt(e, { kind: 'folder', id: folder.folderId })
                            }
                            className={`group flex items-center gap-3.5 px-4 py-3.5 rounded-xl border transition-all duration-150 cursor-pointer min-h-[80px] ${
                              isSelected
                                ? 'bg-blue-50/90 dark:bg-blue-950/55 border-blue-600 ring-1 ring-blue-600 shadow-xs'
                                : 'bg-white dark:bg-slate-800/90 border-slate-200 dark:border-slate-700/80 shadow-xs hover:border-slate-300 dark:hover:border-slate-600 hover:shadow-md hover:-translate-y-0.5'
                            } ${isCut ? 'opacity-50' : ''}`}
                          >
                            <div
                              className={`w-[50px] h-[46px] rounded-[10px] border flex items-center justify-center shrink-0 ${
                                isSelected
                                  ? 'bg-white dark:bg-slate-900 border-blue-200 dark:border-blue-800'
                                  : 'bg-slate-50 dark:bg-slate-900/70 border-slate-100 dark:border-slate-700'
                              }`}
                            >
                              <DriveSvg badge="shortcut" />
                            </div>
                            <div className="flex-1 min-w-0 flex flex-col gap-1.5">
                              {isRenaming ? (
                                <input
                                  ref={inlineRenameInputRef}
                                  type="text"
                                  value={renameDraft}
                                  onChange={(e) => setRenameDraft(e.target.value)}
                                  onClick={(e) => e.stopPropagation()}
                                  onDoubleClick={(e) => e.stopPropagation()}
                                  onKeyDown={(e) => {
                                    e.stopPropagation();
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void commitInlineRename();
                                    } else if (e.key === 'Escape') {
                                      e.preventDefault();
                                      setRenamingEntity(null);
                                    }
                                  }}
                                  onBlur={() => void commitInlineRename()}
                                  className="w-full h-6 px-1.5 rounded border border-blue-500 bg-white dark:bg-slate-900 text-[13px] text-slate-900 dark:text-slate-100 outline-none select-text"
                                />
                              ) : (
                                <div className="flex items-center justify-between gap-2">
                                  <div
                                    className="text-[13.5px] font-semibold text-slate-900 dark:text-slate-100 truncate"
                                    title={folder.name}
                                  >
                                    {folder.name}
                                  </div>
                                  <div className="flex items-center gap-1 shrink-0">
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        navigateToFolder(folder.folderId);
                                      }}
                                      className={`${
                                        isSelected
                                          ? 'opacity-100'
                                          : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                                      } px-2 py-0.5 rounded bg-blue-600 text-white text-[11px] font-semibold transition-opacity shrink-0 cursor-pointer`}
                                    >
                                      Open
                                    </button>
                                    {canDeleteFolder(folder) && (
                                      <button
                                        type="button"
                                        title="Delete folder"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          requestDeleteFolder(folder);
                                        }}
                                        className={`${
                                          isSelected
                                            ? 'opacity-100'
                                            : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                                        } w-5.5 h-5.5 rounded border border-red-200 dark:border-red-800 bg-white dark:bg-slate-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/60 flex items-center justify-center transition-opacity shrink-0 cursor-pointer`}
                                      >
                                        <svg width="11" height="11" viewBox="0 0 16 16" fill="none">
                                          <path
                                            d="M3 4.5H13M6 4.5V3H10V4.5M5 4.5V13H11V4.5"
                                            stroke="currentColor"
                                            strokeWidth="1.4"
                                            strokeLinecap="round"
                                            strokeLinejoin="round"
                                          />
                                        </svg>
                                      </button>
                                    )}
                                  </div>
                                </div>
                              )}
                              <div className="w-full h-[7px] rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-linear-to-r from-blue-600 to-blue-500 transition-all duration-300"
                                  style={{ width: `${sharePct}%` }}
                                />
                              </div>
                              <div className="text-[12px] text-slate-700 dark:text-slate-300 truncate tabular-nums">
                                {stats.directFiles} file{stats.directFiles === 1 ? '' : 's'}
                                {stats.directSubs > 0 ? ` · ${stats.directSubs} subfolders` : ''} ·{' '}
                                {formatFileSize(stats.recursiveBytes)} ·{' '}
                                {ACCESS_LABELS[folder.accessScope]}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Root Files & Recent Uploads Table / Tiles */}
                <section>
                  <div className="flex items-center justify-between gap-2 mb-3 px-1">
                    <h3 className="m-0 text-[13.5px] font-semibold text-slate-800 dark:text-slate-100">
                      Recent &amp; shared files ({displayedFiles.length})
                    </h3>
                    <span className="text-[12px] text-slate-700 dark:text-slate-300">
                      Double-click to view · Right-click for options
                    </span>
                  </div>
                  {renderItemsExplorer(false)}
                </section>
              </>
            ) : (
              renderItemsExplorer(true)
            )}
          </div>

          {/* Right-Hand Windows 11 Details / Preview Inspector */}
          {detailsOpen && (
            <aside
              onClick={(e) => e.stopPropagation()}
              className="w-[300px] border-l border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 overflow-y-auto flex flex-col gap-4 shrink-0"
            >
              {inspectorSubject.kind === 'vault' && (
                <>
                  <div className="flex flex-col items-center text-center p-4 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700/80 rounded-xl gap-2.5">
                    <DriveSvg badge="windows" width={54} height={48} />
                    <div className="text-[14px] font-semibold text-slate-900 dark:text-slate-100 break-words">
                      krushna kejmin project
                    </div>
                    <div className="text-[12px] text-slate-700 dark:text-slate-300">
                      Firebase Cloud Storage Vault
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => openUploadModal()}
                      className="flex-1 h-8.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[12.5px] font-medium cursor-pointer"
                    >
                      Upload Files
                    </button>
                    {isDeveloper && (
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(FIREBASE_STORAGE_RULES_TEXT).then(
                            () => onToast('Copied Storage rules to clipboard'),
                            () => onToast('Could not copy rules')
                          );
                        }}
                        className="flex-1 h-8.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-[12.5px] font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                      >
                        Copy Rules
                      </button>
                    )}
                  </div>
                  <div className="flex flex-col gap-2.5 border-t border-slate-200 dark:border-slate-800 pt-3.5 text-[12.5px]">
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Storage Used</div>
                      <div className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                        {formatFileSize(allStorageBytes)} ({sharedFiles.length} files)
                      </div>
                    </div>
                    {isDeveloper && (
                      <div>
                        <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Estimated Monthly Cost</div>
                        <div className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                          {formattedStorageCostInr}/mo
                        </div>
                      </div>
                    )}
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Upload Quota</div>
                      <div className="text-slate-800 dark:text-slate-200">
                        Unlimited file size · Resumable
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Bucket URI</div>
                      <div className="text-[11.5px] font-mono text-slate-600 dark:text-slate-300 break-all">
                        {storageFolderUri}
                      </div>
                    </div>
                  </div>
                </>
              )}

              {inspectorSubject.kind === 'folder' && (
                <>
                  <div className="flex flex-col items-center text-center p-4 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700/80 rounded-xl gap-2.5">
                    <FolderSvg size={48} />
                    <div className="text-[14px] font-semibold text-slate-900 dark:text-slate-100 break-words">
                      {inspectorSubject.folder.name}
                    </div>
                    <div className="text-[12px] text-slate-700 dark:text-slate-300">
                      Shared Workgroup Folder
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => navigateToFolder(inspectorSubject.folder.folderId)}
                      className="flex-1 h-8.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[12.5px] font-medium cursor-pointer"
                    >
                      Open
                    </button>
                    {canManageFolder(inspectorSubject.folder) && (
                      <button
                        type="button"
                        onClick={() => openEditFolderModal(inspectorSubject.folder)}
                        className="flex-1 h-8.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-[12.5px] font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                      >
                        Edit
                      </button>
                    )}
                    {canDeleteFolder(inspectorSubject.folder) && (
                      <button
                        type="button"
                        onClick={() => requestDeleteFolder(inspectorSubject.folder)}
                        className="h-8.5 px-3 rounded-lg border border-red-300 dark:border-red-800 bg-white dark:bg-slate-800 text-[12.5px] font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
                      >
                        Delete
                      </button>
                    )}
                  </div>
                  <div className="flex flex-col gap-2.5 border-t border-slate-200 dark:border-slate-800 pt-3.5 text-[12.5px]">
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Contents</div>
                      <div className="text-slate-900 dark:text-slate-100 tabular-nums">
                        {getFolderStats(inspectorSubject.folder.folderId).directFiles} files ·{' '}
                        {getFolderStats(inspectorSubject.folder.folderId).directSubs} subfolders
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Total Size</div>
                      <div className="text-slate-900 dark:text-slate-100 tabular-nums">
                        {formatFileSize(
                          getFolderStats(inspectorSubject.folder.folderId).recursiveBytes
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Created by</div>
                      <div className="text-slate-900 dark:text-slate-100">
                        {inspectorSubject.folder.createdBy}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Date modified</div>
                      <div className="text-slate-900 dark:text-slate-100 tabular-nums">
                        {formatDateTimeExplorer(
                          inspectorSubject.folder.updatedAt || inspectorSubject.folder.createdAt
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Access Scope</div>
                      <div className="text-slate-900 dark:text-slate-100">
                        {ACCESS_LABELS[inspectorSubject.folder.accessScope]} ·{' '}
                        {inspectorSubject.folder.branch} · {inspectorSubject.folder.location}
                      </div>
                    </div>
                    {inspectorSubject.folder.description && (
                      <div>
                        <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Description</div>
                        <div className="text-slate-800 dark:text-slate-200">
                          {inspectorSubject.folder.description}
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}

              {inspectorSubject.kind === 'file' && (
                <>
                  <div className="flex flex-col items-center text-center p-4 bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700/80 rounded-xl gap-2.5">
                    <FileTypeSvg
                      mimeType={inspectorSubject.file.mimeType}
                      fileName={inspectorSubject.file.name}
                      size={48}
                    />
                    <div className="text-[14px] font-semibold text-slate-900 dark:text-slate-100 break-words">
                      {inspectorSubject.file.name}
                    </div>
                    <div className="text-[12px] text-slate-700 dark:text-slate-300">
                      {describeFileType(
                        inspectorSubject.file.mimeType,
                        inspectorSubject.file.name
                      )}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => void loadFileIntoViewer(inspectorSubject.file)}
                      className="flex-1 h-8.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[12.5px] font-medium cursor-pointer"
                    >
                      View
                    </button>
                    {(inspectorSubject.file.allowDownload !== false ||
                      canManageFile(inspectorSubject.file)) && (
                      <button
                        type="button"
                        disabled={downloadingFileId === inspectorSubject.file.fileId}
                        onClick={() => void handleInAppDownload(inspectorSubject.file)}
                        className="flex-1 h-8.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-[12.5px] font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer disabled:opacity-50"
                      >
                        {downloadingFileId === inspectorSubject.file.fileId
                          ? 'Saving...'
                          : 'Download'}
                      </button>
                    )}
                  </div>
                  <div className="flex flex-col gap-2.5 border-t border-slate-200 dark:border-slate-800 pt-3.5 text-[12.5px]">
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Size</div>
                      <div className="text-slate-900 dark:text-slate-100 tabular-nums">
                        {formatFileSize(inspectorSubject.file.sizeBytes)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Category</div>
                      <div className="text-slate-900 dark:text-slate-100">
                        {inspectorSubject.file.category}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Uploaded by</div>
                      <div className="text-slate-900 dark:text-slate-100">
                        {inspectorSubject.file.uploadedBy}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Date modified</div>
                      <div className="text-slate-900 dark:text-slate-100 tabular-nums">
                        {formatDateTimeExplorer(
                          inspectorSubject.file.updatedAt || inspectorSubject.file.createdAt
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Access Scope</div>
                      <div className="text-slate-900 dark:text-slate-100">
                        {ACCESS_LABELS[inspectorSubject.file.accessScope]} ·{' '}
                        {inspectorSubject.file.branch} · {inspectorSubject.file.location}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Folder Path</div>
                      <div className="text-slate-800 dark:text-slate-200 break-words">
                        {getFolderPathLabel(inspectorSubject.file.folderId)}
                      </div>
                    </div>
                    {inspectorSubject.file.description && (
                      <div>
                        <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300">Notes</div>
                        <div className="text-slate-800 dark:text-slate-200">
                          {inspectorSubject.file.description}
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}
            </aside>
          )}
        </div>

        {/* =================================================================
            4. BOTTOM WINDOWS 11 STATUS BAR
           ================================================================= */}
        <footer className="h-8 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 px-4 flex items-center justify-between text-[12px] text-slate-700 dark:text-slate-300 shrink-0 tabular-nums">
          <div className="flex items-center gap-3 overflow-hidden">
            <span className="whitespace-nowrap">
              {visibleItemsCount} {visibleItemsCount === 1 ? 'item' : 'items'}
            </span>
            {selectedEntity && (
              <>
                <span className="w-px h-3 bg-slate-300 dark:bg-slate-700 shrink-0" />
                <span className="truncate text-slate-700 dark:text-slate-200 font-medium">
                  {selectedFile
                    ? `1 item selected · ${formatFileSize(selectedFile.sizeBytes)}`
                    : selectedFolder
                    ? `1 folder selected`
                    : `Firebase Storage · ${formatFileSize(allStorageBytes)} used`}
                </span>
              </>
            )}
            <span className="hidden md:inline-block w-px h-3 bg-slate-300 dark:bg-slate-700 shrink-0" />
            <span className="hidden md:inline whitespace-nowrap">
              Storage Used: {formatFileSize(allStorageBytes)}
              {isDeveloper ? ` · Cost: ${formattedStorageCostInr}/mo` : ''}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              title="Details view"
              onClick={() => setViewMode('details')}
              className={`w-6 h-5.5 rounded flex items-center justify-center border transition-colors cursor-pointer ${
                viewMode === 'details'
                  ? 'bg-blue-50 dark:bg-blue-950/60 border-blue-300 dark:border-blue-700 text-blue-600 dark:text-blue-400'
                  : 'border-transparent text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <path
                  d="M2 4H14M2 8H14M2 12H14"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
              </svg>
            </button>
            <button
              type="button"
              title="Tiles / Grid view"
              onClick={() => setViewMode('tiles')}
              className={`w-6 h-5.5 rounded flex items-center justify-center border transition-colors cursor-pointer ${
                viewMode === 'tiles'
                  ? 'bg-blue-50 dark:bg-blue-950/60 border-blue-300 dark:border-blue-700 text-blue-600 dark:text-blue-400'
                  : 'border-transparent text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
                <rect x="2.5" y="2.5" width="4.5" height="4.5" stroke="currentColor" strokeWidth="1.3" />
                <rect x="9" y="2.5" width="4.5" height="4.5" stroke="currentColor" strokeWidth="1.3" />
                <rect x="2.5" y="9" width="4.5" height="4.5" stroke="currentColor" strokeWidth="1.3" />
                <rect x="9" y="9" width="4.5" height="4.5" stroke="currentColor" strokeWidth="1.3" />
              </svg>
            </button>
          </div>
        </footer>
      </div>

      {/* ===================================================================
          FLYOUT MENUS (SORT, VIEW, ITEM CONTEXT MENU, BLANK CONTEXT MENU)
         =================================================================== */}
      {flyout &&
        createPortal(
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              left: Math.min(flyout.x, window.innerWidth - 220),
              top: Math.min(flyout.y, window.innerHeight - 280),
            }}
            className="fixed z-1000 min-w-[205px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-xl p-1.5 flex flex-col gap-0.5 text-[13px]"
          >
            {flyout.kind === 'sort' && (
              <>
                {(
                  [
                    ['name', 'Name'],
                    ['modified', 'Date modified'],
                    ['type', 'Type'],
                    ['sizeBytes', 'Size'],
                  ] as const
                ).map(([colKey, label]) => (
                  <button
                    key={colKey}
                    type="button"
                    onClick={() => {
                      setSortCol(colKey);
                      setFlyout(null);
                    }}
                    className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <span>{label}</span>
                    <span className="text-blue-600 dark:text-blue-400 font-bold">
                      {sortCol === colKey ? '✓' : ''}
                    </span>
                  </button>
                ))}
                <div className="h-px bg-slate-200 dark:bg-slate-700 my-1" />
                {(
                  [
                    ['asc', 'Ascending'],
                    ['desc', 'Descending'],
                  ] as const
                ).map(([dirKey, label]) => (
                  <button
                    key={dirKey}
                    type="button"
                    onClick={() => {
                      setSortDir(dirKey);
                      setFlyout(null);
                    }}
                    className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <span>{label}</span>
                    <span className="text-blue-600 dark:text-blue-400 font-bold">
                      {sortDir === dirKey ? '✓' : ''}
                    </span>
                  </button>
                ))}
              </>
            )}

            {flyout.kind === 'view' && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('details');
                    setFlyout(null);
                  }}
                  className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <span>Details</span>
                  <span className="text-blue-600 dark:text-blue-400 font-bold">
                    {viewMode === 'details' ? '✓' : ''}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('tiles');
                    setFlyout(null);
                  }}
                  className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <span>Tiles / Grid</span>
                  <span className="text-blue-600 dark:text-blue-400 font-bold">
                    {viewMode === 'tiles' ? '✓' : ''}
                  </span>
                </button>
              </>
            )}

            {flyout.kind === 'item' && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    handleOpenEntity(flyout.entity);
                    setFlyout(null);
                  }}
                  className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left font-semibold text-slate-900 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <span>{flyout.entity.kind === 'file' ? 'View' : 'Open'}</span>
                  <span className="text-[11px] text-slate-600 dark:text-slate-300">Enter</span>
                </button>

                {flyout.entity.kind === 'file' &&
                  (() => {
                    const target = fileMap.get(flyout.entity.id);
                    if (!target) return null;
                    const canDl = target.allowDownload !== false || canManageFile(target);
                    const manageable = canManageFile(target);
                    return (
                      <>
                        {canDl && (
                          <button
                            type="button"
                            onClick={() => {
                              setFlyout(null);
                              void handleInAppDownload(target);
                            }}
                            className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            <span>Download</span>
                          </button>
                        )}
                        {manageable && (
                          <>
                            <div className="h-px bg-slate-200 dark:bg-slate-700 my-1" />
                            <button
                              type="button"
                              onClick={() => {
                                setFlyout(null);
                                startInlineRename(flyout.entity);
                              }}
                              className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <span>Rename</span>
                              <span className="text-[11px] text-slate-600 dark:text-slate-300">F2</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setFlyout(null);
                                openEditFileModal(target);
                              }}
                              className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <span>Edit / Modify / Replace</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setFlyout(null);
                                handleCutSelected(flyout.entity);
                              }}
                              className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <span>Cut / Move</span>
                              <span className="text-[11px] text-slate-600 dark:text-slate-300">Ctrl+X</span>
                            </button>
                            <div className="h-px bg-slate-200 dark:bg-slate-700 my-1" />
                            <button
                              type="button"
                              onClick={() => {
                                setFlyout(null);
                                requestDeleteFile(target);
                              }}
                              className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 cursor-pointer"
                            >
                              <span>Delete</span>
                              <span className="text-[11px] opacity-70">Del</span>
                            </button>
                          </>
                        )}
                      </>
                    );
                  })()}

                {flyout.entity.kind === 'folder' &&
                  (() => {
                    const target = folderMap.get(flyout.entity.id);
                    if (!target) return null;
                    const manageable = canManageFolder(target);
                    const deletable = canDeleteFolder(target);
                    if (!manageable && !deletable) return null;
                    return (
                      <>
                        {manageable && (
                          <>
                            <div className="h-px bg-slate-200 dark:bg-slate-700 my-1" />
                            <button
                              type="button"
                              onClick={() => {
                                setFlyout(null);
                                startInlineRename(flyout.entity);
                              }}
                              className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <span>Rename</span>
                              <span className="text-[11px] text-slate-600 dark:text-slate-300">F2</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setFlyout(null);
                                openEditFolderModal(target);
                              }}
                              className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <span>Edit Folder &amp; Access</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setFlyout(null);
                                handleCutSelected(flyout.entity);
                              }}
                              className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <span>Cut / Move</span>
                              <span className="text-[11px] text-slate-600 dark:text-slate-300">Ctrl+X</span>
                            </button>
                          </>
                        )}
                        {deletable && (
                          <>
                            <div className="h-px bg-slate-200 dark:bg-slate-700 my-1" />
                            <button
                              type="button"
                              onClick={() => {
                                setFlyout(null);
                                requestDeleteFolder(target);
                              }}
                              className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 cursor-pointer"
                            >
                              <span>Delete Folder</span>
                              <span className="text-[11px] opacity-70">Del</span>
                            </button>
                          </>
                        )}
                      </>
                    );
                  })()}

                <div className="h-px bg-slate-200 dark:bg-slate-700 my-1" />
                <button
                  type="button"
                  onClick={() => {
                    setSelectedEntity(flyout.entity);
                    setDetailsOpen(true);
                    setFlyout(null);
                  }}
                  className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <span>Properties / Details</span>
                </button>
              </>
            )}

            {flyout.kind === 'blank' && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setFlyout(null);
                    openCreateFolderModal();
                  }}
                  className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <span className="inline-flex items-center gap-2">
                    <FolderSvg size={15} />
                    New Folder
                  </span>
                  <span className="text-[11px] text-slate-600 dark:text-slate-300">Ctrl+Shift+N</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFlyout(null);
                    openUploadModal();
                  }}
                  className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <span>Upload Files...</span>
                </button>
                {clipboardCut && (
                  <>
                    <div className="h-px bg-slate-200 dark:bg-slate-700 my-1" />
                    <button
                      type="button"
                      onClick={() => {
                        setFlyout(null);
                        void handlePasteMove();
                      }}
                      className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/40 cursor-pointer"
                    >
                      <span>Paste / Move Here</span>
                      <span className="text-[11px] opacity-75">Ctrl+V</span>
                    </button>
                  </>
                )}
                <div className="h-px bg-slate-200 dark:bg-slate-700 my-1" />
                <button
                  type="button"
                  onClick={() => {
                    setFlyout(null);
                    setDetailsOpen((prev) => !prev);
                  }}
                  className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <span>{detailsOpen ? 'Hide Details Pane' : 'Show Details Pane'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFlyout(null);
                    onToast('Synced with Firebase Storage');
                  }}
                  className="flex items-center justify-between px-3 py-1.5 rounded-lg text-left text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <span>Refresh</span>
                </button>
              </>
            )}
          </div>,
          document.body
        )}

      {/* ===================================================================
          PORTALED MODALS (VIEWER, UPLOAD, CREATE/EDIT FOLDER, EDIT FILE, DELETE)
         =================================================================== */}
      {createPortal(
        <>
          {/* IN-APP FILE VIEWER & INLINE EDITOR MODAL */}
          {viewerFile && (
            <div
              className="ov"
              onClick={(e) => {
                if (e.target === e.currentTarget && !viewerSavingText) {
                  closeFileViewer();
                }
              }}
            >
              <div className="md sh-viewer-md">
                <div className="sh-viewer-hd">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <h3 className="sh-viewer-title">{viewerFile.name}</h3>
                    <div className="sh-viewer-path">
                      {getFolderPathLabel(viewerFile.folderId)} · {formatFileSize(viewerFile.sizeBytes)}{' '}
                      · {viewerFile.category} · Uploaded by {viewerFile.uploadedBy}
                    </div>
                  </div>

                  <div className="sh-viewer-acts">
                    {(viewerFile.allowDownload !== false || canManageFile(viewerFile)) && (
                      <button
                        type="button"
                        className="sh-act-btn"
                        disabled={downloadingFileId === viewerFile.fileId}
                        onClick={() => void handleInAppDownload(viewerFile)}
                      >
                        {downloadingFileId === viewerFile.fileId ? 'Downloading...' : 'Download'}
                      </button>
                    )}

                    {viewerKind === 'text' &&
                      canManageFile(viewerFile) &&
                      !viewerLoading &&
                      !viewerError &&
                      (!viewerEditingText ? (
                        <button
                          type="button"
                          className="sh-act-btn primary"
                          onClick={() => {
                            setViewerDraftText(viewerText);
                            setViewerEditingText(true);
                          }}
                        >
                          Edit Content
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="sh-act-btn"
                            disabled={viewerSavingText}
                            onClick={() => {
                              setViewerEditingText(false);
                              setViewerConfirmSaveText(false);
                              setViewerDraftText(viewerText);
                            }}
                          >
                            Cancel Edit
                          </button>
                          <button
                            type="button"
                            className="sh-act-btn primary"
                            disabled={viewerSavingText}
                            onClick={() => setViewerConfirmSaveText(true)}
                          >
                            Save Changes
                          </button>
                        </>
                      ))}

                    {canManageFile(viewerFile) && (
                      <>
                        <button
                          type="button"
                          className="sh-act-btn"
                          onClick={() => openEditFileModal(viewerFile)}
                        >
                          Modify / Replace
                        </button>
                        <button
                          type="button"
                          className="sh-act-btn danger"
                          onClick={() => requestDeleteFile(viewerFile)}
                        >
                          Delete
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      className="sh-act-btn"
                      disabled={viewerSavingText}
                      onClick={closeFileViewer}
                    >
                      Close
                    </button>
                  </div>
                </div>

                <div className="sh-viewer-stage">
                  {viewerLoading ? (
                    <div className="sh-viewer-binary">
                      <div style={{ fontWeight: 600, fontSize: 14 }}>
                        Loading file from Firebase Storage...
                      </div>
                      <div className="sub" style={{ marginTop: 6 }}>
                        Streaming &ldquo;{viewerFile.name}&rdquo;
                      </div>
                    </div>
                  ) : viewerError ? (
                    <div className="sh-viewer-binary">
                      <div className="er" style={{ margin: '0 auto 14px', maxWidth: 520 }}>
                        {viewerError}
                      </div>
                      <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn g"
                          onClick={() => void loadFileIntoViewer(viewerFile)}
                        >
                          Retry Preview
                        </button>
                        {canManageFile(viewerFile) && (
                          <button
                            type="button"
                            className="btn"
                            onClick={() => openEditFileModal(viewerFile)}
                          >
                            Modify / Replace File
                          </button>
                        )}
                      </div>
                    </div>
                  ) : viewerKind === 'image' && viewerPreviewUrl ? (
                    <div className="sh-viewer-img-wrap">
                      <img
                        src={viewerPreviewUrl}
                        alt={viewerFile.name}
                        className="sh-viewer-img"
                        onError={() =>
                          handleDirectMediaError(
                            `This image ("${viewerFile.name}") could not be rendered in the browser. Try downloading or re-uploading it.`
                          )
                        }
                      />
                    </div>
                  ) : viewerKind === 'pdf' && viewerPreviewUrl ? (
                    <div>
                      <iframe
                        title={viewerFile.name}
                        src={viewerPreviewUrl}
                        className="sh-viewer-pdf"
                      />
                      <div className="sub" style={{ marginTop: 6, textAlign: 'center' }}>
                        If your browser blocks embedded PDF display, use the Download button above to
                        view it locally.
                      </div>
                    </div>
                  ) : viewerKind === 'video' && viewerPreviewUrl ? (
                    <div className="sh-viewer-img-wrap">
                      <video
                        src={viewerPreviewUrl}
                        controls
                        preload="metadata"
                        className="sh-viewer-media"
                        onError={() =>
                          handleDirectMediaError(
                            'This video codec is not supported for inline browser playback. Click Download above to play it locally.'
                          )
                        }
                      />
                    </div>
                  ) : viewerKind === 'audio' && viewerPreviewUrl ? (
                    <div className="sh-viewer-binary">
                      <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 14 }}>
                        {viewerFile.name}
                      </div>
                      <audio
                        src={viewerPreviewUrl}
                        controls
                        preload="metadata"
                        style={{ width: 'min(520px, 100%)' }}
                        onError={() =>
                          handleDirectMediaError(
                            'This audio format is not supported for inline playback. Click Download above to play it locally.'
                          )
                        }
                      />
                    </div>
                  ) : viewerKind === 'spreadsheet' && viewerSheets.length > 0 ? (
                    <div>
                      <div className="sh-sheet-tabs">
                        {viewerSheets.map((s, idx) => (
                          <button
                            key={s.name}
                            type="button"
                            className={`sh-sheet-tab${idx === viewerSheetIdx ? ' on' : ''}`}
                            onClick={() => setViewerSheetIdx(idx)}
                          >
                            {s.name} ({s.totalRows} rows)
                          </button>
                        ))}
                      </div>
                      <div className="sh-sheet-wrap">
                        <table className="sh-sheet-tbl">
                          <tbody>
                            {(viewerSheets[viewerSheetIdx]?.rows || []).map((row, rIdx) => (
                              <tr key={rIdx}>
                                {row.map((cell, cIdx) => (
                                  <td key={cIdx} title={cell}>
                                    {cell}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      {(viewerSheets[viewerSheetIdx]?.totalRows || 0) > 500 && (
                        <div className="sub" style={{ marginTop: 8 }}>
                          Showing first 500 of {viewerSheets[viewerSheetIdx].totalRows} rows. Click
                          Download above to open the complete workbook locally.
                        </div>
                      )}
                    </div>
                  ) : viewerKind === 'text' ? (
                    viewerEditingText ? (
                      <div>
                        <textarea
                          className="sh-viewer-textarea"
                          value={viewerDraftText}
                          onChange={(e) => setViewerDraftText(e.target.value)}
                          disabled={viewerSavingText}
                          spellCheck={false}
                        />
                        {viewerConfirmSaveText && (
                          <div className="sh-connect-callout" style={{ marginTop: 12, marginBottom: 0 }}>
                            <div>
                              <b>Confirm overwriting &ldquo;{viewerFile.name}&rdquo;?</b>
                              <div className="sub">
                                This will save your edited content directly to Firebase Storage for
                                all team members.
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: 8 }}>
                              <button
                                type="button"
                                className="btn g"
                                disabled={viewerSavingText}
                                onClick={() => setViewerConfirmSaveText(false)}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                className="btn"
                                disabled={viewerSavingText}
                                onClick={() => void handleConfirmSaveInlineText()}
                              >
                                {viewerSavingText ? 'Saving...' : 'Confirm & Overwrite'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    ) : (
                      <pre className="sh-viewer-pre">{viewerText || '(Empty file)'}</pre>
                    )
                  ) : (
                    <div className="sh-viewer-binary">
                      <div style={{ fontWeight: 700, fontSize: 16, color: 'var(--tx)' }}>
                        {viewerFile.name}
                      </div>
                      <div className="sub" style={{ marginTop: 6 }}>
                        In-browser preview is not available for this file format (
                        {viewerFile.mimeType || 'binary file'}). You can download it directly or
                        replace it with a newer version right here.
                      </div>
                      {viewerFile.description && (
                        <div style={{ marginTop: 10, fontSize: 13 }}>
                          <b>Notes:</b> {viewerFile.description}
                        </div>
                      )}
                      <div
                        style={{
                          marginTop: 16,
                          display: 'flex',
                          gap: 8,
                          justifyContent: 'center',
                          flexWrap: 'wrap',
                        }}
                      >
                        {(viewerFile.allowDownload !== false || canManageFile(viewerFile)) && (
                          <button
                            type="button"
                            className="btn"
                            disabled={downloadingFileId === viewerFile.fileId}
                            onClick={() => void handleInAppDownload(viewerFile)}
                          >
                            {downloadingFileId === viewerFile.fileId
                              ? 'Downloading...'
                              : 'Download File'}
                          </button>
                        )}
                        {canManageFile(viewerFile) && (
                          <button
                            type="button"
                            className="btn g"
                            onClick={() => openEditFileModal(viewerFile)}
                          >
                            Modify / Replace File
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                <div className="sh-viewer-foot">
                  <span>
                    Branch: <b>{viewerFile.branch}</b> · Location: <b>{viewerFile.location}</b> ·
                    Access: <b>{ACCESS_LABELS[viewerFile.accessScope]}</b>
                  </span>
                  <span>
                    Uploaded {formatDateFromTs(viewerFile.createdAt)}
                    {viewerFile.description ? ` · ${viewerFile.description}` : ''}
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* UPLOAD TO FIREBASE STORAGE MODAL */}
          {showUploadModal && (
            <div
              className="ov"
              onClick={(e) => {
                if (e.target === e.currentTarget && !uploading) setShowUploadModal(false);
              }}
            >
              <div className="md" style={{ width: 'min(560px, 100%)' }}>
                <h3 style={{ marginTop: 0 }}>Upload files to Firebase Storage</h3>
                <div className="sub" style={{ marginBottom: 12 }}>
                  Fast, direct resumable uploads into Firebase Storage with no file size or file count limit.
                </div>

                <div
                  className="sh-dropzone"
                  onClick={() => !uploading && fileInputRef.current?.click()}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (!uploading && e.dataTransfer.files?.length) {
                      handleAddFiles(e.dataTransfer.files);
                    }
                  }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      if (e.target.files?.length) {
                        handleAddFiles(e.target.files);
                        e.target.value = '';
                      }
                    }}
                  />
                  <b>Click to choose files or drag &amp; drop here</b>
                  <div className="sub">
                    Any file format · Unlimited file size &amp; count (stored directly in Firebase Storage)
                  </div>
                </div>

                {queuedFiles.length > 0 && (
                  <div className="sh-queue">
                    {queuedFiles.map((f, idx) => (
                      <div key={`${f.name}_${f.size}_${idx}`} className="sh-queue-item">
                        <span
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {f.name} <span className="sub">({formatFileSize(f.size)})</span>
                        </span>
                        {!uploading && (
                          <button
                            type="button"
                            className="sh-link-btn danger"
                            onClick={() =>
                              setQueuedFiles((prev) => prev.filter((_, i) => i !== idx))
                            }
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                <div className="fg">
                  <div>
                    <label htmlFor="up-fld">Target folder path</label>
                    <select
                      id="up-fld"
                      value={upFolderId}
                      onChange={(e) => setUpFolderId(e.target.value)}
                      disabled={uploading}
                    >
                      <option value="">Shared Drives (Root)</option>
                      {visibleFolders.map((fld) => (
                        <option key={fld.folderId} value={fld.folderId}>
                          {getFolderPathLabel(fld.folderId)}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="up-cat">Category</label>
                    <select
                      id="up-cat"
                      value={upCategory}
                      onChange={(e) => setUpCategory(e.target.value)}
                      disabled={uploading}
                    >
                      {SHARED_FILE_CATEGORIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="up-br">Branch</label>
                    <select
                      id="up-br"
                      value={upBranch}
                      onChange={(e) => setUpBranch(e.target.value)}
                      disabled={uploading}
                    >
                      <option value="All">All branches</option>
                      {branches.map((b) => (
                        <option key={b} value={b}>
                          {b}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="up-loc">Location</label>
                    <select
                      id="up-loc"
                      value={upLocation}
                      onChange={(e) => setUpLocation(e.target.value)}
                      disabled={uploading}
                    >
                      <option value="All">All locations</option>
                      {locations.map((l) => (
                        <option key={l} value={l}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <label htmlFor="up-scope">Who can access in KEJMIN OPS</label>
                <select
                  id="up-scope"
                  value={upScope}
                  onChange={(e) => setUpScope(e.target.value as ShareAccessScope)}
                  disabled={uploading}
                >
                  <option value="all">All team members (Everyone in KEJMIN OPS)</option>
                  <option value="branch">Selected Branch only</option>
                  <option value="location">Selected Location only</option>
                  <option value="selected">Specific selected employees</option>
                </select>

                {upScope === 'selected' && (
                  <div className="sh-emp-picker">
                    {activeEmployees.map((emp) => (
                      <label key={emp.empId} className="sh-emp-chk">
                        <input
                          type="checkbox"
                          checked={upAllowedEmpIds.includes(emp.empId)}
                          onChange={() =>
                            toggleEmpSelection(emp.empId, upAllowedEmpIds, setUpAllowedEmpIds)
                          }
                          disabled={uploading}
                        />
                        <span>
                          {emp.name} <span className="sub">({emp.role})</span>
                        </span>
                      </label>
                    ))}
                  </div>
                )}

                <label htmlFor="up-desc">Description / notes (optional)</label>
                <input
                  id="up-desc"
                  type="text"
                  maxLength={400}
                  placeholder="Brief note about this document..."
                  value={upDescription}
                  onChange={(e) => setUpDescription(e.target.value)}
                  disabled={uploading}
                />

                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    cursor: 'pointer',
                    marginTop: 12,
                  }}
                >
                  <input
                    type="checkbox"
                    style={{ width: 'auto' }}
                    checked={upAllowDownload}
                    onChange={(e) => setUpAllowDownload(e.target.checked)}
                    disabled={uploading}
                  />
                  <span style={{ color: 'var(--tx)', fontWeight: 500 }}>
                    Allow direct Download button for team members
                  </span>
                </label>

                {uploadProgress && (
                  <div style={{ marginTop: 12 }}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        fontSize: 12,
                        marginBottom: 4,
                        gap: 8,
                      }}
                    >
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        Uploading {uploadProgress.index}/{uploadProgress.total}:{' '}
                        {uploadProgress.fileName} (
                        {formatFileSize(uploadProgress.bytesTransferred)} /{' '}
                        {formatFileSize(uploadProgress.totalBytes)})
                      </span>
                      <b>{uploadProgress.percent}%</b>
                    </div>
                    <div className="bar">
                      <i style={{ width: `${uploadProgress.percent}%` }} />
                    </div>
                  </div>
                )}

                {uploadErr && <div className="er">{uploadErr}</div>}

                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
                  <button
                    type="button"
                    className="btn g"
                    disabled={uploading}
                    onClick={() => setShowUploadModal(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={uploading || queuedFiles.length === 0}
                    onClick={() => void handleStartUpload()}
                  >
                    {uploading
                      ? 'Uploading...'
                      : `Upload ${queuedFiles.length || ''} file${queuedFiles.length === 1 ? '' : 's'}`}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* CREATE / EDIT / MOVE FOLDER MODAL */}
          {folderModalMode && (
            <div
              className="ov"
              onClick={(e) => {
                if (e.target === e.currentTarget && !fldBusy) setFolderModalMode(null);
              }}
            >
              <form className="md" onSubmit={(e) => void handleSaveFolder(e)}>
                <h3 style={{ marginTop: 0 }}>
                  {folderModalMode === 'create' ? 'Create Shared Folder' : 'Edit / Move Shared Folder'}
                </h3>

                <label htmlFor="fld-name">Folder name</label>
                <input
                  id="fld-name"
                  type="text"
                  maxLength={100}
                  required
                  placeholder="e.g. Monthly MIS Reports, Plant 1 SOPs"
                  value={fldName}
                  onChange={(e) => setFldName(e.target.value)}
                  disabled={fldBusy}
                />

                <label htmlFor="fld-parent">Parent folder path</label>
                <select
                  id="fld-parent"
                  value={fldParentId}
                  onChange={(e) => setFldParentId(e.target.value)}
                  disabled={fldBusy}
                >
                  <option value="">Shared Drives (Root)</option>
                  {visibleFolders
                    .filter((f) => !blockedParentIds.has(f.folderId))
                    .map((fld) => (
                      <option key={fld.folderId} value={fld.folderId}>
                        {getFolderPathLabel(fld.folderId)}
                      </option>
                    ))}
                </select>

                <div className="fg">
                  <div>
                    <label htmlFor="fld-br">Branch</label>
                    <select
                      id="fld-br"
                      value={fldBranch}
                      onChange={(e) => setFldBranch(e.target.value)}
                      disabled={fldBusy}
                    >
                      <option value="All">All branches</option>
                      {branches.map((b) => (
                        <option key={b} value={b}>
                          {b}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="fld-loc">Location</label>
                    <select
                      id="fld-loc"
                      value={fldLocation}
                      onChange={(e) => setFldLocation(e.target.value)}
                      disabled={fldBusy}
                    >
                      <option value="All">All locations</option>
                      {locations.map((l) => (
                        <option key={l} value={l}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <label htmlFor="fld-scope">Folder access</label>
                <select
                  id="fld-scope"
                  value={fldScope}
                  onChange={(e) => setFldScope(e.target.value as ShareAccessScope)}
                  disabled={fldBusy}
                >
                  <option value="all">All team members</option>
                  <option value="branch">Selected Branch only</option>
                  <option value="location">Selected Location only</option>
                  <option value="selected">Specific selected employees</option>
                </select>

                {fldScope === 'selected' && (
                  <div className="sh-emp-picker">
                    {activeEmployees.map((emp) => (
                      <label key={emp.empId} className="sh-emp-chk">
                        <input
                          type="checkbox"
                          checked={fldAllowedEmpIds.includes(emp.empId)}
                          onChange={() =>
                            toggleEmpSelection(emp.empId, fldAllowedEmpIds, setFldAllowedEmpIds)
                          }
                          disabled={fldBusy}
                        />
                        <span>
                          {emp.name} <span className="sub">({emp.role})</span>
                        </span>
                      </label>
                    ))}
                  </div>
                )}

                <label htmlFor="fld-desc">Description (optional)</label>
                <input
                  id="fld-desc"
                  type="text"
                  maxLength={300}
                  placeholder="What files belong in this folder?"
                  value={fldDescription}
                  onChange={(e) => setFldDescription(e.target.value)}
                  disabled={fldBusy}
                />

                {fldErr && <div className="er">{fldErr}</div>}

                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
                  <button
                    type="button"
                    className="btn g"
                    disabled={fldBusy}
                    onClick={() => setFolderModalMode(null)}
                  >
                    Cancel
                  </button>
                  <button type="submit" className="btn" disabled={fldBusy}>
                    {fldBusy
                      ? 'Saving...'
                      : folderModalMode === 'create'
                      ? 'Create Folder'
                      : 'Confirm & Save'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* EDIT / MODIFY / REPLACE FILE MODAL */}
          {editingFile && (
            <div
              className="ov"
              onClick={(e) => {
                if (e.target === e.currentTarget && !efBusy) setEditingFile(null);
              }}
            >
              <form
                className="md"
                style={{ width: 'min(560px, 100%)' }}
                onSubmit={(e) => void handleSaveEditFile(e)}
              >
                <h3 style={{ marginTop: 0 }}>Edit / Modify shared file</h3>
                <div className="sub" style={{ marginBottom: 8 }}>
                  Confirming will update this file&apos;s name, folder path, sharing settings
                  {efReplaceFile ? ', and overwrite the file content in Firebase Storage.' : '.'}
                </div>

                <label htmlFor="ef-name">File name</label>
                <input
                  id="ef-name"
                  type="text"
                  maxLength={200}
                  required
                  value={efName}
                  onChange={(e) => setEfName(e.target.value)}
                  disabled={efBusy}
                />

                <div className="fg">
                  <div>
                    <label htmlFor="ef-fld">Folder path (move file)</label>
                    <select
                      id="ef-fld"
                      value={efFolderId}
                      onChange={(e) => setEfFolderId(e.target.value)}
                      disabled={efBusy}
                    >
                      <option value="">Shared Drives (Root)</option>
                      {visibleFolders.map((fld) => (
                        <option key={fld.folderId} value={fld.folderId}>
                          {getFolderPathLabel(fld.folderId)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="ef-cat">Category</label>
                    <select
                      id="ef-cat"
                      value={efCategory}
                      onChange={(e) => setEfCategory(e.target.value)}
                      disabled={efBusy}
                    >
                      {SHARED_FILE_CATEGORIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="ef-br">Branch</label>
                    <select
                      id="ef-br"
                      value={efBranch}
                      onChange={(e) => setEfBranch(e.target.value)}
                      disabled={efBusy}
                    >
                      <option value="All">All branches</option>
                      {branches.map((b) => (
                        <option key={b} value={b}>
                          {b}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="ef-loc">Location</label>
                    <select
                      id="ef-loc"
                      value={efLocation}
                      onChange={(e) => setEfLocation(e.target.value)}
                      disabled={efBusy}
                    >
                      <option value="All">All locations</option>
                      {locations.map((l) => (
                        <option key={l} value={l}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Replace / Upload New Version Box */}
                <div className="sh-replace-box">
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--tx)' }}>
                        Replace file content (optional)
                      </div>
                      <div className="sub" style={{ fontSize: 11.5 }}>
                        {efReplaceFile
                          ? `Selected: ${efReplaceFile.name} (${formatFileSize(efReplaceFile.size)})`
                          : 'Upload an updated version directly to Firebase Storage (no size limit)'}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        ref={replaceFileInputRef}
                        type="file"
                        style={{ display: 'none' }}
                        onChange={(e) => {
                          const picked = e.target.files?.[0] || null;
                          if (picked) {
                            setEfReplaceFile(picked);
                          }
                          e.target.value = '';
                        }}
                      />
                      <button
                        type="button"
                        className="sh-act-btn"
                        disabled={efBusy}
                        onClick={() => replaceFileInputRef.current?.click()}
                      >
                        {efReplaceFile ? 'Change File' : 'Choose New Version'}
                      </button>
                      {efReplaceFile && (
                        <button
                          type="button"
                          className="sh-act-btn danger"
                          disabled={efBusy}
                          onClick={() => setEfReplaceFile(null)}
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>
                  {efReplacePct !== null && (
                    <div style={{ marginTop: 8 }}>
                      <div className="bar">
                        <i style={{ width: `${efReplacePct}%` }} />
                      </div>
                    </div>
                  )}
                </div>

                <label htmlFor="ef-scope">Who can access</label>
                <select
                  id="ef-scope"
                  value={efScope}
                  onChange={(e) => setEfScope(e.target.value as ShareAccessScope)}
                  disabled={efBusy}
                >
                  <option value="all">All team members</option>
                  <option value="branch">Selected Branch only</option>
                  <option value="location">Selected Location only</option>
                  <option value="selected">Specific selected employees</option>
                </select>

                {efScope === 'selected' && (
                  <div className="sh-emp-picker">
                    {activeEmployees.map((emp) => (
                      <label key={emp.empId} className="sh-emp-chk">
                        <input
                          type="checkbox"
                          checked={efAllowedEmpIds.includes(emp.empId)}
                          onChange={() =>
                            toggleEmpSelection(emp.empId, efAllowedEmpIds, setEfAllowedEmpIds)
                          }
                          disabled={efBusy}
                        />
                        <span>
                          {emp.name} <span className="sub">({emp.role})</span>
                        </span>
                      </label>
                    ))}
                  </div>
                )}

                <label htmlFor="ef-desc">Description</label>
                <input
                  id="ef-desc"
                  type="text"
                  maxLength={400}
                  value={efDescription}
                  onChange={(e) => setEfDescription(e.target.value)}
                  disabled={efBusy}
                />

                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    cursor: 'pointer',
                    marginTop: 12,
                  }}
                >
                  <input
                    type="checkbox"
                    style={{ width: 'auto' }}
                    checked={efAllowDownload}
                    onChange={(e) => setEfAllowDownload(e.target.checked)}
                    disabled={efBusy}
                  />
                  <span style={{ color: 'var(--tx)', fontWeight: 500 }}>
                    Allow direct Download button for team members
                  </span>
                </label>

                {efErr && <div className="er">{efErr}</div>}

                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
                  <button
                    type="button"
                    className="btn g"
                    disabled={efBusy}
                    onClick={() => setEditingFile(null)}
                  >
                    Cancel
                  </button>
                  <button type="submit" className="btn" disabled={efBusy}>
                    {efBusy
                      ? 'Saving...'
                      : efReplaceFile
                      ? 'Confirm & Replace File'
                      : 'Confirm & Save'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* EXPLICIT DELETE CONFIRMATION MODAL */}
          {deleteTarget && (
            <div
              className="ov"
              onClick={(e) => {
                if (e.target === e.currentTarget && !deleteBusy) setDeleteTarget(null);
              }}
            >
              <div className="md">
                <h3 style={{ marginTop: 0, color: 'var(--red)' }}>
                  {deleteTarget.kind === 'file'
                    ? 'Delete shared file?'
                    : 'Delete shared folder?'}
                </h3>
                <p style={{ marginTop: 8, marginBottom: 12 }}>
                  Are you sure you want to permanently delete{' '}
                  <b>
                    &ldquo;
                    {deleteTarget.kind === 'file'
                      ? deleteTarget.file.name
                      : deleteTarget.folder.name}
                    &rdquo;
                  </b>
                  ? Team members will immediately lose access to it in KEJMIN OPS.
                </p>

                {deleteErr && <div className="er">{deleteErr}</div>}

                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 18 }}>
                  <button
                    type="button"
                    className="btn g"
                    disabled={deleteBusy}
                    onClick={() => setDeleteTarget(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn r"
                    style={{ background: 'var(--red)', color: '#fff' }}
                    disabled={deleteBusy}
                    onClick={() => void handleConfirmDelete()}
                  >
                    {deleteBusy ? 'Deleting...' : 'Confirm Delete'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </>,
        document.body
      )}
    </div>
  );
};
