import { useState, useEffect, useRef } from 'react';
import { PhotoBook, PhotoItem, GoogleDriveFile } from '../types/photobook.ts';
import {
  RESTRICTED_ROOT_FOLDER_NAME,
  GoogleDriveFolder,
  ServiceAccountDriveStatus,
  fetchServiceAccountStatus,
  fetchSharedRootFolders,
  fetchSharedFolderContents,
  fetchDriveThumbnailBlobUrl,
  fetchDriveImageBlobUrl,
  fetchDriveImageAsDataUrl,
  isFolderWithinRestrictedTree,
} from '../services/googleDrive.ts';
import { isAdminAuthenticated, isTotpPersistedInServerEnv } from '../services/adminAuth.ts';
import {
  testGitHubConnection,
  commitFileToGitHub,
} from '../services/githubService.ts';
import {
  buildPhotobooksConfigPayload,
  parseGitHubRepoString,
  detectDefaultGitHubRepo,
  generateUniqueMonographSlug,
  sanitizeMonographSlugInput,
} from '../utils/githubSync.ts';
import {
  formatArchivalCatalogDate,
  formatArchivalFileSize,
  convertImageToSquareMatteDataUrl,
  QuarterTurnRotation,
  normalizeRotationDegrees,
  rotateSquareImageDataUrl,
} from '../utils/imageMatte.ts';
import { InformationConfig } from './InformationView.tsx';
import SpaceArchiveMatteImage from './SpaceArchiveMatteImage.tsx';
import ConfirmationDialog from './ConfirmationDialog.tsx';

interface StagedLocalPhoto {
  id: string;
  file: File;
  previewUrl: string;
  rotation: QuarterTurnRotation;
}

interface StagedUploadState {
  target: 'new-monograph' | 'selected-book';
  items: StagedLocalPhoto[];
}

function getRotationTailwindClass(rotation: QuarterTurnRotation): string {
  if (rotation === 90) return 'rotate-90';
  if (rotation === 180) return 'rotate-180';
  if (rotation === 270) return '-rotate-90';
  return 'rotate-0';
}

function flipAspectRatioLabel(label?: string): string {
  if (!label) return '1:1';
  const match = label.trim().match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/);
  if (!match) return label;
  return `${match[2]}:${match[1]}`;
}

function ServiceAccountDriveThumb({
  fileId,
  name,
  rotation = 0,
}: {
  fileId: string;
  name: string;
  rotation?: QuarterTurnRotation;
}) {
  const [blobUrl, setBlobUrl] = useState<string>('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;
    setFailed(false);

    fetchDriveThumbnailBlobUrl(fileId)
      .then((url) => {
        if (active) {
          createdUrl = url;
          setBlobUrl(url);
        } else {
          URL.revokeObjectURL(url);
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });

    return () => {
      active = false;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [fileId]);

  if (failed) {
    return (
      <div className="aspect-square bg-neutral-950 border border-white/10 flex items-center justify-center text-[10px] font-mono text-neutral-500 p-2 text-center">
        PREVIEW UNAVAILABLE
      </div>
    );
  }

  if (!blobUrl) {
    return (
      <div className="aspect-square bg-neutral-950 border border-white/10 flex items-center justify-center text-[10px] font-mono text-neutral-600 animate-pulse">
        LOADING...
      </div>
    );
  }

  return (
    <SpaceArchiveMatteImage
      src={blobUrl}
      alt={name}
      title={name}
      showArchivalStamp={false}
      mattePaddingClass="p-1.5"
      imageRotation={rotation}
      className="aspect-square"
    />
  );
}

interface AdminConsoleProps {
  isAdmin: boolean;
  books: PhotoBook[];
  onUpdateBooks: (books: PhotoBook[]) => void;
  mainBannerPhoto?: PhotoItem;
  catalogDescription: string;
  onUpdateCatalogDescription: (desc: string) => void;
  informationConfig: InformationConfig;
  onUpdateInformationConfig: (config: InformationConfig) => void;
  onClose: () => void;
}

export default function AdminConsole({
  isAdmin,
  books,
  onUpdateBooks,
  mainBannerPhoto,
  catalogDescription,
  onUpdateCatalogDescription,
  informationConfig,
  onUpdateInformationConfig,
  onClose,
}: AdminConsoleProps) {
  // Tabs: 'drive-folders' | 'captions' | 'info-editor' | 'github-sync'
  const [activeTab, setActiveTab] = useState<'drive-folders' | 'captions' | 'info-editor' | 'github-sync'>('drive-folders');

  // Google Drive state (powered by Service Account — accesses ONLY shared '사진' folder and its subfolders/files)
  const [serviceAccountStatus, setServiceAccountStatus] = useState<ServiceAccountDriveStatus | null>(null);
  const [copiedEmail, setCopiedEmail] = useState(false);
  const [folders, setFolders] = useState<GoogleDriveFolder[]>([]);
  const [selectedFolder, setSelectedFolder] = useState<GoogleDriveFolder | null>(null);
  const [subfolders, setSubfolders] = useState<GoogleDriveFolder[]>([]);
  const [breadcrumbs, setBreadcrumbs] = useState<GoogleDriveFolder[]>([]);
  const [rootPhotoFolder, setRootPhotoFolder] = useState<GoogleDriveFolder | null>(null);
  const [folderImages, setFolderImages] = useState<GoogleDriveFile[]>([]);
  const [isLoadingDrive, setIsLoadingDrive] = useState(false);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [isImportingFolder, setIsImportingFolder] = useState(false);
  const [selectedDrivePhotoIds, setSelectedDrivePhotoIds] = useState<Set<string>>(new Set());
  const [drivePhotoRotations, setDrivePhotoRotations] = useState<Record<string, QuarterTurnRotation>>({});
  const [stagedUploadModal, setStagedUploadModal] = useState<StagedUploadState | null>(null);
  const stagedItemsRef = useRef<StagedLocalPhoto[]>([]);
  const [rotatingPhotoId, setRotatingPhotoId] = useState<string | null>(null);
  const [targetBookForAppend, setTargetBookForAppend] = useState<string>(() => books[0]?.id || '');
  const [showGitHubAdvanced, setShowGitHubAdvanced] = useState<boolean>(false);

  // GitHub Settings state (reads only from secure storage entered directly in UI)
  const [githubToken, setGithubToken] = useState<string>(() => {
    try {
      return (
        sessionStorage.getItem('jwy_gh_pat') ||
        localStorage.getItem('jwy_gh_token') ||
        ''
      );
    } catch (_) {
      return '';
    }
  });
  const [githubRepo, setGithubRepo] = useState<string>(() => {
    try {
      const saved = localStorage.getItem('jwy_gh_repo');
      if (
        saved &&
        saved !== 'iamcoolkorean/jwy-photobook' &&
        saved !== 'iamcoolkorean/jwyphotobook' &&
        saved !== 'iamcoolkorean/photobook'
      ) {
        return saved;
      }
    } catch (_) {}
    return detectDefaultGitHubRepo();
  });
  const [githubBranch, setGithubBranch] = useState<string>(() => {
    return (
      (import.meta as any).env?.VITE_GITHUB_BRANCH ||
      localStorage.getItem('jwy_gh_branch') ||
      'main'
    );
  });

  const [githubStatus, setGithubStatus] = useState<string | null>(null);
  const [isTestingGitHub, setIsTestingGitHub] = useState(false);
  const [isSyncingGitHub, setIsSyncingGitHub] = useState(false);
  const [isExportingImages, setIsExportingImages] = useState(false);
  const [exportProgress, setExportProgress] = useState<string | null>(null);

  // Caption Editing state
  const [selectedBookForEdit, setSelectedBookForEdit] = useState<PhotoBook>(books[0] || null);
  const [slugInput, setSlugInput] = useState<string>(books[0]?.id || '');
  const [slugError, setSlugError] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedBookForEdit) {
      setSlugInput('');
      setSlugError(null);
      return;
    }
    setSlugInput((prev) => {
      if (prev.replace(/-+$/g, '') === selectedBookForEdit.id) {
        return prev;
      }
      return selectedBookForEdit.id;
    });
    setSlugError(null);
  }, [selectedBookForEdit?.id]);

  // Confirmation modal
  const [confirmModal, setConfirmModal] = useState<{
    isOpen: boolean;
    title: string;
    description: string;
    action: () => void;
  }>({
    isOpen: false,
    title: '',
    description: '',
    action: () => {},
  });

  // Save GitHub config locally and to session
  const handleSaveGitHubConfig = () => {
    try {
      if (githubToken) {
        sessionStorage.setItem('jwy_gh_pat', githubToken);
        localStorage.setItem('jwy_gh_token', githubToken);
      } else {
        sessionStorage.removeItem('jwy_gh_pat');
        localStorage.removeItem('jwy_gh_token');
      }
      localStorage.setItem('jwy_gh_repo', githubRepo);
      localStorage.setItem('jwy_gh_branch', githubBranch);
      setGithubStatus('GitHub repository configuration saved.');
    } catch (_) {
      setGithubStatus('Failed to access browser storage.');
    }
  };

  // Load contents (all subfolders and image files) of a folder via Service Account backend
  const selectFolderInternal = async (folder: GoogleDriveFolder) => {
    setSelectedFolder(folder);
    setSelectedDrivePhotoIds(new Set());
    setDrivePhotoRotations({});
    setIsLoadingDrive(true);
    setDriveError(null);
    try {
      const contents = await fetchSharedFolderContents(folder.id);
      setFolderImages(contents.images || []);
      setSubfolders(contents.subfolders || []);
    } catch (err: any) {
      setDriveError(err?.message || `Failed to load contents of folder [${folder.name}].`);
    } finally {
      setIsLoadingDrive(false);
    }
  };

  // 1. Google Drive: Check Service Account status and load shared '사진' folder(s)
  const loadSharedPhotoArchive = async () => {
    setIsLoadingDrive(true);
    setDriveError(null);
    try {
      const status = await fetchServiceAccountStatus();
      setServiceAccountStatus(status);

      if (!status.configured) {
        setFolders([]);
        setRootPhotoFolder(null);
        setSelectedFolder(null);
        setSubfolders([]);
        setFolderImages([]);
        setBreadcrumbs([]);
        return;
      }

      const rootRes = await fetchSharedRootFolders(RESTRICTED_ROOT_FOLDER_NAME);
      setFolders(rootRes.folders || []);

      if (rootRes.rootFolder) {
        setRootPhotoFolder(rootRes.rootFolder);
        setBreadcrumbs([]);
        await selectFolderInternal(rootRes.rootFolder);
      } else {
        setRootPhotoFolder(null);
        setSelectedFolder(null);
        setSubfolders([]);
        setFolderImages([]);
        setBreadcrumbs([]);
      }
    } catch (err: any) {
      setDriveError(
        err?.message || `An error occurred while loading the shared '${RESTRICTED_ROOT_FOLDER_NAME}' folder.`
      );
    } finally {
      setIsLoadingDrive(false);
    }
  };

  useEffect(() => {
    if (isAdmin && isAdminAuthenticated()) {
      loadSharedPhotoArchive();
    }
  }, [isAdmin]);

  // 2. Select a shared root folder
  const handleSelectFolder = async (folder: GoogleDriveFolder) => {
    setBreadcrumbs([]);
    setRootPhotoFolder(folder);
    await selectFolderInternal(folder);
  };

  // Navigate deeper into any subfolder inside the shared photo folder
  const handleNavigateToSubfolder = async (sub: GoogleDriveFolder) => {
    const ancestorIds = [...breadcrumbs.map((b) => b.id), ...(selectedFolder ? [selectedFolder.id] : [])];
    if (!isFolderWithinRestrictedTree(sub.id, rootPhotoFolder?.id || null, ancestorIds)) {
      setDriveError(
        `Access is restricted strictly to the shared '${RESTRICTED_ROOT_FOLDER_NAME}' folder and its subfolders.`
      );
      return;
    }
    if (selectedFolder) {
      setBreadcrumbs((prev) => [...prev, selectedFolder]);
    }
    await selectFolderInternal(sub);
  };

  // Navigate back to a breadcrumb ancestor (bounded at the shared root folder)
  const handleNavigateToBreadcrumb = async (index: number) => {
    const target = breadcrumbs[index];
    if (!target) return;
    const newCrumbs = breadcrumbs.slice(0, index);
    setBreadcrumbs(newCrumbs);
    await selectFolderInternal(target);
  };

  // Reset back to top-level shared root photo folder
  const handleResetToRootPhotoFolder = async () => {
    if (!rootPhotoFolder) return;
    setBreadcrumbs([]);
    await selectFolderInternal(rootPhotoFolder);
  };

  // Toggle selection of an individual shared Drive photo
  const handleToggleSelectDrivePhoto = (fileId: string) => {
    setSelectedDrivePhotoIds((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) {
        next.delete(fileId);
      } else {
        next.add(fileId);
      }
      return next;
    });
  };

  // Select all or deselect all photos in the active folder
  const handleSelectAllDrivePhotos = () => {
    if (selectedDrivePhotoIds.size === folderImages.length) {
      setSelectedDrivePhotoIds(new Set());
    } else {
      setSelectedDrivePhotoIds(new Set(folderImages.map((f) => f.id)));
    }
  };

  // Rotate an individual Google Drive photo preview before import
  const handleRotateDrivePhoto = (fileId: string, delta: 90 | -90) => {
    setDrivePhotoRotations((prev) => ({
      ...prev,
      [fileId]: normalizeRotationDegrees((prev[fileId] || 0) + delta),
    }));
  };

  // Rotate all currently selected Google Drive photos
  const handleRotateSelectedDrivePhotos = (delta: 90 | -90) => {
    if (selectedDrivePhotoIds.size === 0) return;
    setDrivePhotoRotations((prev) => {
      const next = { ...prev };
      selectedDrivePhotoIds.forEach((id) => {
        next[id] = normalizeRotationDegrees((next[id] || 0) + delta);
      });
      return next;
    });
  };

  // Copy Service Account email for easy folder sharing in Google Drive
  const handleCopyServiceAccountEmail = async () => {
    if (!serviceAccountStatus?.serviceAccountEmail) return;
    try {
      await navigator.clipboard.writeText(serviceAccountStatus.serviceAccountEmail);
      setCopiedEmail(true);
      setTimeout(() => setCopiedEmail(false), 2000);
    } catch (_) {}
  };

  // Helper to read local File as Data URL (base64)
  const readFileAsDataUrl = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  };

  // Convert GoogleDriveFile array to PhotoItem array in high resolution via Service Account proxy
  const convertDriveFilesToPhotoItems = async (files: GoogleDriveFile[]): Promise<PhotoItem[]> => {
    const photos: PhotoItem[] = [];

    for (const file of files) {
      let imageUrl = '';
      if (file.id) {
        try {
          imageUrl = await fetchDriveImageAsDataUrl(file.id);
        } catch (e) {
          console.warn('Failed to load as Data URL, attempting blob URL fallback:', e);
          try {
            imageUrl = await fetchDriveImageBlobUrl(file.id);
          } catch (blobErr) {
            console.warn('Blob URL fallback also failed:', blobErr);
          }
        }
      }

      // Convert image to 1:1 square canvas with symmetric white matting (and user-selected rotation)
      let aspectLabel = '1:1';
      if (imageUrl) {
        try {
          const rotation = drivePhotoRotations[file.id] || 0;
          const square = await convertImageToSquareMatteDataUrl(imageUrl, 2000, 0.025, rotation);
          imageUrl = square.dataUrl;
          aspectLabel = square.aspectRatioLabel;
        } catch (e) {
          console.warn('Square canvas conversion fallback:', e);
        }
      }

      const activeSeriesName = selectedFolder?.name || RESTRICTED_ROOT_FOLDER_NAME;

      photos.push({
        id: `drive-p-${file.id}`,
        title: file.name.replace(/\.[^/.]+$/, '').toUpperCase(),
        subtitle: `${activeSeriesName} Series`,
        imageUrl,
        aspectRatioLabel: aspectLabel,
        year: new Date().getFullYear().toString(),
        location: 'SEOUL, KOREA',
        filmStockOrCamera: file.imageMediaMetadata?.cameraModel || 'Drive Digital Raw',
        notes: `Plate from Google Drive Folder [${activeSeriesName}].`,
        fileSize: formatArchivalFileSize(Number(file.size)),
        isDriveAsset: true,
        driveFileId: file.id,
      });
    }
    return photos;
  };

  // 3. Create a new photobook monograph from selected photos (or all photos in current subfolder)
  const handleCreatePhotobookFromDrive = async (onlySelected: boolean = false) => {
    const filesToImport = onlySelected
      ? folderImages.filter((f) => selectedDrivePhotoIds.has(f.id))
      : folderImages;

    if (filesToImport.length === 0) return;
    setIsImportingFolder(true);
    try {
      const photos = await convertDriveFilesToPhotoItems(filesToImport);
      const folderName = selectedFolder?.name || 'CURATED';
      const monographTitle = folderName.toUpperCase();

      const newMonograph: PhotoBook = {
        id: generateUniqueMonographSlug(monographTitle, books),
        title: monographTitle,
        subtitle: new Date().getFullYear().toString(),
        edition: `EDITION ${String(books.length + 1).padStart(2, '0')}`,
        year: new Date().getFullYear().toString(),
        curatorNote: `Curated from Google Drive "${folderName}" on ${formatArchivalCatalogDate(
          new Date()
        )}.`,
        coverImage: photos[0],
        photos,
      };

      const updated = [newMonograph, ...books];
      onUpdateBooks(updated);
      setSelectedBookForEdit(newMonograph);
      setSelectedDrivePhotoIds(new Set());
      setDrivePhotoRotations({});
      setDriveError(null);
      setActiveTab('captions');
    } catch (err: any) {
      setDriveError(err?.message || 'Failed to create monograph.');
    } finally {
      setIsImportingFolder(false);
    }
  };

  // Add selected photos to an existing photobook
  const handleAddPhotosToExistingBook = async (targetBookId: string) => {
    const filesToImport = folderImages.filter((f) => selectedDrivePhotoIds.has(f.id));
    if (filesToImport.length === 0) return;
    setIsImportingFolder(true);
    try {
      const newPhotos = await convertDriveFilesToPhotoItems(filesToImport);
      const targetBook = books.find((b) => b.id === targetBookId);
      if (!targetBook) throw new Error('Target monograph not found.');

      const updatedBook: PhotoBook = {
        ...targetBook,
        photos: [...targetBook.photos, ...newPhotos],
      };

      const updatedBooks = books.map((b) => (b.id === targetBookId ? updatedBook : b));
      onUpdateBooks(updatedBooks);
      setSelectedBookForEdit(updatedBook);
      setSelectedDrivePhotoIds(new Set());
      setDrivePhotoRotations({});
      setDriveError(null);
      setActiveTab('captions');
    } catch (err: any) {
      setDriveError(err?.message || 'Failed to add photos to monograph.');
    } finally {
      setIsImportingFolder(false);
    }
  };

  // Reorder photobooks in catalogue
  const handleMoveBook = (index: number, direction: 'up' | 'down') => {
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= books.length) return;
    const reordered = [...books];
    const temp = reordered[index];
    reordered[index] = reordered[targetIndex];
    reordered[targetIndex] = temp;
    onUpdateBooks(reordered);
  };

  // Delete a photobook
  const handleDeleteBook = (bookId: string) => {
    const updated = books.filter((b) => b.id !== bookId);
    onUpdateBooks(updated);
    if (selectedBookForEdit?.id === bookId) {
      setSelectedBookForEdit(updated[0] || null);
    }
  };

  // Reorder photos within a photobook
  const handleMovePhotoInBook = (photoIndex: number, direction: 'up' | 'down') => {
    if (!selectedBookForEdit) return;
    const targetIndex = direction === 'up' ? photoIndex - 1 : photoIndex + 1;
    if (targetIndex < 0 || targetIndex >= selectedBookForEdit.photos.length) return;

    const newPhotos = [...selectedBookForEdit.photos];
    const temp = newPhotos[photoIndex];
    newPhotos[photoIndex] = newPhotos[targetIndex];
    newPhotos[targetIndex] = temp;

    const updatedBook: PhotoBook = {
      ...selectedBookForEdit,
      photos: newPhotos,
      coverImage: newPhotos[0] || selectedBookForEdit.coverImage,
    };

    setSelectedBookForEdit(updatedBook);
    onUpdateBooks(books.map((b) => (b.id === updatedBook.id ? updatedBook : b)));
  };

  // Set photo as cover of monograph
  const handleSetCoverPhoto = (photo: PhotoItem) => {
    if (!selectedBookForEdit) return;
    const updatedBook: PhotoBook = {
      ...selectedBookForEdit,
      coverImage: photo,
    };
    setSelectedBookForEdit(updatedBook);
    onUpdateBooks(books.map((b) => (b.id === updatedBook.id ? updatedBook : b)));
  };

  // Delete photo from monograph
  const handleDeletePhotoFromBook = (photoId: string) => {
    if (!selectedBookForEdit) return;
    const updatedPhotos = selectedBookForEdit.photos.filter((p) => p.id !== photoId);
    const updatedBook: PhotoBook = {
      ...selectedBookForEdit,
      photos: updatedPhotos,
      coverImage:
        selectedBookForEdit.coverImage.id === photoId
          ? updatedPhotos[0] || selectedBookForEdit.coverImage
          : selectedBookForEdit.coverImage,
    };
    setSelectedBookForEdit(updatedBook);
    onUpdateBooks(books.map((b) => (b.id === updatedBook.id ? updatedBook : b)));
  };

  // Keep staged items ref synced & revoke preview blob URLs on unmount
  useEffect(() => {
    stagedItemsRef.current = stagedUploadModal?.items || [];
  }, [stagedUploadModal]);

  useEffect(() => {
    return () => {
      stagedItemsRef.current.forEach((item) => URL.revokeObjectURL(item.previewUrl));
    };
  }, []);

  // Rotate an already-imported plate inside the selected monograph
  const handleRotatePlateInBook = async (photo: PhotoItem, delta: 90 | -90) => {
    if (!selectedBookForEdit || !photo.imageUrl || rotatingPhotoId) return;
    setRotatingPhotoId(photo.id);
    try {
      const rotatedDataUrl = await rotateSquareImageDataUrl(photo.imageUrl, delta);
      const updatedAspectLabel = flipAspectRatioLabel(photo.aspectRatioLabel);

      const updatedPhotos = selectedBookForEdit.photos.map((p) =>
        p.id === photo.id
          ? { ...p, imageUrl: rotatedDataUrl, aspectRatioLabel: updatedAspectLabel }
          : p
      );

      const updatedCover =
        selectedBookForEdit.coverImage.id === photo.id
          ? {
              ...selectedBookForEdit.coverImage,
              imageUrl: rotatedDataUrl,
              aspectRatioLabel: updatedAspectLabel,
            }
          : selectedBookForEdit.coverImage;

      const updatedBook: PhotoBook = {
        ...selectedBookForEdit,
        photos: updatedPhotos,
        coverImage: updatedCover,
      };

      setSelectedBookForEdit(updatedBook);
      onUpdateBooks(books.map((b) => (b.id === updatedBook.id ? updatedBook : b)));
    } catch (err) {
      console.error('Failed to rotate plate:', err);
    } finally {
      setRotatingPhotoId(null);
    }
  };

  // Stage local device files for rotation preview before creating or appending
  const stageLocalFiles = (
    files: FileList | null,
    target: 'new-monograph' | 'selected-book'
  ) => {
    if (!files || files.length === 0) return;
    const items: StagedLocalPhoto[] = Array.from(files).map((file, idx) => ({
      id: `staged-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      file,
      previewUrl: URL.createObjectURL(file),
      rotation: 0,
    }));
    setStagedUploadModal({ target, items });
  };

  const handleStageLocalFilesForNewMonograph = (e: React.ChangeEvent<HTMLInputElement>) => {
    stageLocalFiles(e.target.files, 'new-monograph');
    e.target.value = '';
  };

  const handleStageLocalFilesForSelectedBook = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!selectedBookForEdit) return;
    stageLocalFiles(e.target.files, 'selected-book');
    e.target.value = '';
  };

  const closeStagedUploadModal = () => {
    if (stagedUploadModal) {
      stagedUploadModal.items.forEach((item) => URL.revokeObjectURL(item.previewUrl));
    }
    setStagedUploadModal(null);
  };

  const handleRotateStagedItem = (itemId: string, delta: 90 | -90) => {
    setStagedUploadModal((prev) => {
      if (!prev) return null;
      return {
        ...prev,
        items: prev.items.map((item) =>
          item.id === itemId
            ? { ...item, rotation: normalizeRotationDegrees(item.rotation + delta) }
            : item
        ),
      };
    });
  };

  const handleRotateAllStagedItems = (delta: 90 | -90) => {
    setStagedUploadModal((prev) => {
      if (!prev) return null;
      return {
        ...prev,
        items: prev.items.map((item) => ({
          ...item,
          rotation: normalizeRotationDegrees(item.rotation + delta),
        })),
      };
    });
  };

  const handleRemoveStagedItem = (itemId: string) => {
    setStagedUploadModal((prev) => {
      if (!prev) return null;
      const targetItem = prev.items.find((i) => i.id === itemId);
      if (targetItem) URL.revokeObjectURL(targetItem.previewUrl);
      const remaining = prev.items.filter((i) => i.id !== itemId);
      if (remaining.length === 0) return null;
      return { ...prev, items: remaining };
    });
  };

  const handleConfirmStagedUpload = async () => {
    if (!stagedUploadModal || stagedUploadModal.items.length === 0) return;
    const { target, items } = stagedUploadModal;
    setIsImportingFolder(true);
    setDriveError(null);

    try {
      const photos: PhotoItem[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const rawDataUrl = await readFileAsDataUrl(item.file);
        let finalDataUrl = rawDataUrl;
        let aspectLabel = '1:1';
        try {
          const square = await convertImageToSquareMatteDataUrl(
            rawDataUrl,
            2000,
            0.025,
            item.rotation
          );
          finalDataUrl = square.dataUrl;
          aspectLabel = square.aspectRatioLabel;
        } catch (convErr) {
          console.warn('Square canvas conversion error for local file:', convErr);
        }

        photos.push({
          id: `local-p-${Date.now()}-${i}`,
          title: item.file.name.replace(/\.[^/.]+$/, '').toUpperCase(),
          subtitle:
            target === 'selected-book' && selectedBookForEdit
              ? `${selectedBookForEdit.title} Plate`
              : 'Archival Plate',
          imageUrl: finalDataUrl,
          aspectRatioLabel: aspectLabel,
          year: new Date().getFullYear().toString(),
          location: 'SEOUL, KOREA',
          filmStockOrCamera: 'High-Res Digital Raw',
          notes: `Uploaded file [${item.file.name}].`,
          fileSize: formatArchivalFileSize(item.file.size),
          isDriveAsset: false,
        });
      }

      if (photos.length > 0) {
        if (target === 'new-monograph') {
          const monographTitle = `COLLECTION ${String(books.length + 1).padStart(2, '0')}`;
          const newMonograph: PhotoBook = {
            id: generateUniqueMonographSlug(monographTitle, books),
            title: monographTitle,
            subtitle: new Date().getFullYear().toString(),
            edition: `EDITION ${String(books.length + 1).padStart(2, '0')}`,
            year: new Date().getFullYear().toString(),
            curatorNote: `Curated from ${photos.length} uploaded plates on ${formatArchivalCatalogDate(new Date())}.`,
            coverImage: photos[0],
            photos,
          };

          const updated = [newMonograph, ...books];
          onUpdateBooks(updated);
          setSelectedBookForEdit(newMonograph);
          setActiveTab('captions');
        } else if (target === 'selected-book' && selectedBookForEdit) {
          const updatedBook: PhotoBook = {
            ...selectedBookForEdit,
            photos: [...selectedBookForEdit.photos, ...photos],
          };
          const updatedBooks = books.map((b) => (b.id === updatedBook.id ? updatedBook : b));
          onUpdateBooks(updatedBooks);
          setSelectedBookForEdit(updatedBook);
        }
      }

      closeStagedUploadModal();
    } catch (err: any) {
      setDriveError(err?.message || 'Failed to upload photo files.');
    } finally {
      setIsImportingFolder(false);
    }
  };

  // 4. Test GitHub Connection
  const handleTestGitHub = async () => {
    if (!githubToken) {
      setGithubStatus('Please provide a GitHub Personal Access Token.');
      return;
    }
    const repoInfo = parseGitHubRepoString(githubRepo, githubBranch);
    if (!repoInfo) {
      setGithubStatus('Invalid repo format. Please use "owner/repo" (e.g., jwygallery/photo).');
      return;
    }

    setIsTestingGitHub(true);
    setGithubStatus('Testing repository connection...');
    const res = await testGitHubConnection(githubToken, repoInfo.owner, repoInfo.repo);
    setIsTestingGitHub(false);

    if (res.success) {
      setGithubStatus(`Connection Verified! Repository: ${res.repoName}`);
    } else {
      setGithubStatus(`Connection Failed: ${res.error}`);
    }
  };

  // 5. Unified "COMMIT TO SERVER" handler
  const handleUnifiedCommitToServer = async () => {
    if (!githubToken) {
      setGithubStatus('Error: GitHub Personal Access Token required. Configure in settings below.');
      return;
    }
    const repoInfo = parseGitHubRepoString(githubRepo, githubBranch);
    if (!repoInfo) {
      setGithubStatus('Error: Invalid repository format (owner/repo).');
      return;
    }

    setIsSyncingGitHub(true);
    setGithubStatus('Uploading all catalog updates and metadata to server...');

    try {
      const payload = buildPhotobooksConfigPayload(
        books,
        mainBannerPhoto?.id || 'master-intro-photo',
        'JWY',
        catalogDescription,
        informationConfig
      );
      const commitMsg = `chore(archive): sync all photobooks, catalog & settings [${new Date().toISOString()}]`;

      const result = await commitFileToGitHub(
        githubToken,
        repoInfo.owner,
        repoInfo.repo,
        'data/photobooks.json',
        payload,
        commitMsg,
        repoInfo.branch
      );

      if (result.success) {
        setGithubStatus(`✓ Success: All changes committed to server. (SHA: ${result.commitSha?.slice(0, 7)})`);
      } else {
        setGithubStatus(`Commit Failed: ${result.error}`);
      }
    } catch (err: any) {
      setGithubStatus(`Sync Error: ${err?.message}`);
    } finally {
      setIsSyncingGitHub(false);
    }
  };

  // 7. Update caption & descriptions in selected book
  const handleUpdateBookMetadata = (
    updates: Partial<PhotoBook> | keyof PhotoBook,
    val?: string
  ) => {
    if (!selectedBookForEdit) return;
    const previousId = selectedBookForEdit.id;
    const patch: Partial<PhotoBook> =
      typeof updates === 'string' ? { [updates]: val } : updates;
    const updatedBook = { ...selectedBookForEdit, ...patch };
    setSelectedBookForEdit(updatedBook);
    const updatedList = books.map((b) => (b.id === previousId ? updatedBook : b));
    onUpdateBooks(updatedList);
  };

  // Update URL Slug (ID) with sanitization and duplicate check
  const handleSlugInputChange = (rawValue: string) => {
    if (!selectedBookForEdit) return;
    const sanitized = sanitizeMonographSlugInput(rawValue);
    setSlugInput(sanitized);

    const finalized = sanitized.replace(/-+$/g, '');
    if (!finalized) {
      setSlugError('URL Slug cannot be empty (use lowercase letters, numbers, or hyphens).');
      return;
    }

    const isDuplicate = books.some(
      (b) => b.id !== selectedBookForEdit.id && b.id === finalized
    );
    if (isDuplicate) {
      setSlugError(`Duplicate slug: "${finalized}" is already used by another monograph.`);
      return;
    }

    setSlugError(null);
    if (finalized !== selectedBookForEdit.id) {
      const previousId = selectedBookForEdit.id;
      handleUpdateBookMetadata('id', finalized);
      if (targetBookForAppend === previousId) {
        setTargetBookForAppend(finalized);
      }
    }
  };

  const handleSlugInputBlur = () => {
    if (!selectedBookForEdit) return;
    const finalized = slugInput.replace(/-+$/g, '');
    if (!finalized) {
      setSlugInput(selectedBookForEdit.id);
      setSlugError(null);
      return;
    }
    const isDuplicate = books.some(
      (b) => b.id !== selectedBookForEdit.id && b.id === finalized
    );
    if (!isDuplicate) {
      setSlugInput(finalized);
      setSlugError(null);
    }
  };

  const handleAutoGenerateSlug = () => {
    if (!selectedBookForEdit) return;
    const nextSlug = generateUniqueMonographSlug(
      selectedBookForEdit.title,
      books,
      selectedBookForEdit.id
    );
    const previousId = selectedBookForEdit.id;
    setSlugInput(nextSlug);
    setSlugError(null);
    if (nextSlug !== previousId) {
      handleUpdateBookMetadata('id', nextSlug);
      if (targetBookForAppend === previousId) {
        setTargetBookForAppend(nextSlug);
      }
    }
  };

  const handleUpdatePhotoMetadata = (photoId: string, field: keyof PhotoItem, val: string) => {
    if (!selectedBookForEdit) return;
    const updatedPhotos = selectedBookForEdit.photos.map((p) =>
      p.id === photoId ? { ...p, [field]: val } : p
    );
    const updatedBook = {
      ...selectedBookForEdit,
      photos: updatedPhotos,
      coverImage: updatedPhotos[0] || selectedBookForEdit.coverImage,
    };
    const updatedList = books.map((b) => (b.id === updatedBook.id ? updatedBook : b));
    setSelectedBookForEdit(updatedBook);
    onUpdateBooks(updatedList);
  };

  // 8. Update Information Page Sections
  const handleUpdateInfoSection = (secId: string, field: 'title' | 'content', val: string) => {
    const updatedSections = informationConfig.sections.map((s) =>
      s.id === secId ? { ...s, [field]: val } : s
    );
    onUpdateInformationConfig({ ...informationConfig, sections: updatedSections });
  };

  const handleAddInfoSection = () => {
    const newSec = {
      id: `sec-${Date.now()}`,
      title: `${String(informationConfig.sections.length + 1).padStart(2, '0')}. New Section`,
      content: 'Enter section content description here.',
    };
    onUpdateInformationConfig({
      ...informationConfig,
      sections: [...informationConfig.sections, newSec],
    });
  };

  const handleDeleteInfoSection = (secId: string) => {
    const filtered = informationConfig.sections.filter((s) => s.id !== secId);
    onUpdateInformationConfig({ ...informationConfig, sections: filtered });
  };

  // Security Guard: Requires verified administrator session
  if (!isAdmin || !isAdminAuthenticated()) {
    return (
      <div className="w-full bg-[#0A0A0A] text-white py-24 px-4 min-h-screen flex items-center justify-center select-none">
        <div className="max-w-md w-full border border-red-900/60 bg-red-950/20 p-8 text-center space-y-4 shadow-2xl">
          <div className="text-[11px] font-sans text-red-400 uppercase tracking-[0.2em]">SECURITY ENFORCEMENT</div>
          <h2 className="text-xl font-light text-white tracking-tight uppercase">ACCESS RESTRICTED</h2>
          <p className="text-xs text-neutral-400 font-light leading-relaxed">
            The curator console requires a verified administrator password and Google OTP session.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="w-full bg-[#0A0A0A] text-white py-12 px-4 sm:px-6 min-h-screen"
      data-testid="admin-console-screen"
    >
      <div className="max-w-6xl mx-auto space-y-10">
        {/* Header Strip */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/10 pb-6">
          <div>
            <h1 className="text-2xl sm:text-3xl font-light tracking-tight text-white">
              Archive Management & Publishing
            </h1>
          </div>

          <button
            onClick={onClose}
            className="px-4 py-2 bg-neutral-900 border border-neutral-700 hover:border-white text-xs font-light tracking-tight uppercase text-neutral-300 hover:text-white rounded-none cursor-pointer transition-colors self-start sm:self-auto"
          >
            ← Return to Gallery
          </button>
        </div>

        {!isTotpPersistedInServerEnv() && (
          <div className="p-4 border border-amber-800/60 bg-amber-950/20 text-amber-200 font-mono text-xs leading-relaxed">
            Google OTP is active for this server session. To keep the same Authenticator key across server restarts or deployments, save the generated Base32 key into the{' '}
            <span className="text-white">ADMIN_TOTP_SECRET</span> server secret.
          </div>
        )}

        {/* Tab Navigation */}
        <div className="flex flex-wrap items-center gap-2 border-b border-white/10 pb-3 font-light text-xs tracking-tight uppercase">
          <button
            onClick={() => setActiveTab('drive-folders')}
            className={`px-4 py-2 border rounded-none cursor-pointer transition-colors ${
              activeTab === 'drive-folders'
                ? 'bg-white text-black border-white font-medium'
                : 'bg-transparent text-neutral-400 border-transparent hover:text-white'
            }`}
          >
            1. Google Drive
          </button>
          <button
            onClick={() => setActiveTab('captions')}
            className={`px-4 py-2 border rounded-none cursor-pointer transition-colors ${
              activeTab === 'captions'
                ? 'bg-white text-black border-white font-medium'
                : 'bg-transparent text-neutral-400 border-transparent hover:text-white'
            }`}
          >
            2. Monographs & Captions
          </button>
          <button
            onClick={() => setActiveTab('info-editor')}
            className={`px-4 py-2 border rounded-none cursor-pointer transition-colors ${
              activeTab === 'info-editor'
                ? 'bg-white text-black border-white font-medium'
                : 'bg-transparent text-neutral-400 border-transparent hover:text-white'
            }`}
          >
            3. Information Page
          </button>
          <button
            onClick={() => setActiveTab('github-sync')}
            className={`px-4 py-2 border rounded-none cursor-pointer transition-colors ${
              activeTab === 'github-sync'
                ? 'bg-white text-black border-white font-medium'
                : 'bg-transparent text-neutral-400 border-transparent hover:text-white'
            }`}
          >
            4. Server Sync
          </button>
        </div>

        {/* ================= TAB 1: SERVICE ACCOUNT SHARED '사진' FOLDER ================= */}
        {activeTab === 'drive-folders' && (
          <section className="space-y-8">
            <div className="max-w-3xl">
              <h2 className="text-xl font-light text-white mb-2">
                Google Drive Archive ({rootPhotoFolder?.name || RESTRICTED_ROOT_FOLDER_NAME})
              </h2>
              <p className="text-sm text-neutral-400 font-light leading-relaxed">
                Connected via a dedicated Google Service Account. Only the{' '}
                <span className="text-white font-mono">'{rootPhotoFolder?.name || RESTRICTED_ROOT_FOLDER_NAME}'</span>{' '}
                folder explicitly shared with the Service Account (and all of its subfolders &amp; photographs) is accessible.
              </p>
            </div>

            {/* Device Local Files Direct Upload */}
            <div className="p-4 border border-white/20 bg-neutral-950 flex flex-col sm:flex-row sm:items-center justify-between gap-3 font-mono text-xs">
              <div>
                <span className="text-white font-medium block">UPLOAD PHOTOGRAPHS FROM DEVICE</span>
                <span className="text-neutral-400 text-[11px] block mt-0.5">
                  Select high-resolution image files directly from your computer to create a new monograph.
                </span>
              </div>
              <label className="px-4 py-2 bg-white text-black hover:bg-neutral-200 border border-white font-mono text-xs uppercase tracking-wider font-medium rounded-none cursor-pointer transition-colors whitespace-nowrap shrink-0">
                <span>⬆ Upload from Device...</span>
                <input
                  type="file"
                  multiple
                  accept="image/*"
                  onChange={handleStageLocalFilesForNewMonograph}
                  disabled={isImportingFolder}
                  className="hidden"
                />
              </label>
            </div>

            {/* Service Account Status & Shared Folder Controls */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={loadSharedPhotoArchive}
                  disabled={isLoadingDrive}
                  className="px-4 py-2 bg-white text-black hover:bg-neutral-200 border border-white font-mono text-xs uppercase tracking-wider font-medium rounded-none cursor-pointer transition-colors disabled:opacity-50"
                >
                  {isLoadingDrive
                    ? 'Syncing Shared Folder...'
                    : `Reload Shared '${rootPhotoFolder?.name || RESTRICTED_ROOT_FOLDER_NAME}' Folder`}
                </button>
              </div>

              {serviceAccountStatus?.serviceAccountEmail && (
                <div className="flex items-center gap-2 bg-neutral-950 border border-white/15 px-3 py-1.5 font-mono text-[11px]">
                  <span className="text-neutral-500 uppercase">Service Account:</span>
                  <span className="text-white select-all">{serviceAccountStatus.serviceAccountEmail}</span>
                  <button
                    type="button"
                    onClick={handleCopyServiceAccountEmail}
                    className="px-2 py-0.5 bg-neutral-900 border border-white/20 hover:border-white text-neutral-300 hover:text-white text-[10px] uppercase cursor-pointer"
                  >
                    {copiedEmail ? 'Copied' : 'Copy'}
                  </button>
                </div>
              )}
            </div>

            {driveError && (
              <div className="p-4 border border-red-900 bg-red-950/20 text-red-400 font-mono text-xs">
                {driveError}
              </div>
            )}

            {/* Setup Notice when GOOGLE_SERVICE_ACCOUNT_JSON is not yet configured */}
            {serviceAccountStatus && !serviceAccountStatus.configured ? (
              <div className="p-6 border border-white/20 bg-neutral-950 font-mono text-xs space-y-4">
                <div className="text-white uppercase tracking-widest font-medium">
                  Service Account Configuration Required
                </div>
                <p className="text-neutral-400 leading-relaxed">
                  Add <span className="text-white">GOOGLE_SERVICE_ACCOUNT_JSON</span> to your server environment secrets, then share your Google Drive{' '}
                  <span className="text-white">'사진'</span> folder with the service account&apos;s{' '}
                  <span className="text-white">client_email</span> as Editor.
                </p>
                <ol className="list-decimal list-inside space-y-1.5 text-neutral-300">
                  <li>Google Cloud Console → IAM &amp; Admin → Service Accounts → Create &amp; Download JSON Key.</li>
                  <li>Enable Google Drive API in the same Google Cloud project.</li>
                  <li>In Google Drive, share the &apos;사진&apos; folder with the JSON&apos;s <span className="text-white">client_email</span> as Editor.</li>
                  <li>Paste the JSON contents into <span className="text-white">GOOGLE_SERVICE_ACCOUNT_JSON</span> in Secrets and click Reload.</li>
                </ol>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
                {/* Shared Root Folders list (4 cols) */}
                <div className="lg:col-span-4 space-y-4">
                  <div className="flex items-center justify-between font-mono text-xs text-neutral-400">
                    <span>Shared Folders ({folders.length})</span>
                    <span className="text-[10px] text-neutral-500">
                      {isLoadingDrive ? 'Loading...' : 'Service Account'}
                    </span>
                  </div>

                  {isLoadingDrive && folders.length === 0 ? (
                    <div className="p-8 border border-white/10 text-center font-mono text-xs text-neutral-500 uppercase">
                      Loading shared '{RESTRICTED_ROOT_FOLDER_NAME}' folder...
                    </div>
                  ) : folders.length === 0 ? (
                    <div className="p-8 border border-white/10 text-center font-mono text-xs text-neutral-500 space-y-3">
                      <p>No shared folder found for this Service Account.</p>
                      <p className="text-neutral-600 leading-relaxed">
                        In Google Drive, right-click your &apos;{RESTRICTED_ROOT_FOLDER_NAME}&apos; folder → Share → add the Service Account email above as Editor, then click Reload.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2 max-h-[500px] overflow-y-auto pr-1">
                      {folders.map((folder) => {
                        const isRootActive = rootPhotoFolder?.id === folder.id;
                        return (
                          <div
                            key={folder.id}
                            onClick={() => handleSelectFolder(folder)}
                            className={`p-3 border text-left cursor-pointer transition-colors font-mono text-xs flex items-center justify-between ${
                              isRootActive
                                ? 'border-white bg-neutral-900 text-white font-medium'
                                : 'border-white/10 hover:border-white/30 text-neutral-400 bg-neutral-950/50'
                            }`}
                          >
                            <div className="truncate pr-2">
                              <span className="block truncate text-white">📁 {folder.name}</span>
                              <span className="text-[10px] text-neutral-500">
                                {formatArchivalCatalogDate(folder.modifiedTime || folder.createdTime)}
                              </span>
                            </div>
                            <span className="text-[10px] text-neutral-500 uppercase shrink-0">
                              {isRootActive ? '[ Open ]' : 'Select'}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Folder Sub-albums & Photographs (8 cols) */}
                <div className="lg:col-span-8 space-y-6">
                  {selectedFolder ? (
                    <div className="border border-white/10 bg-neutral-950 p-6 space-y-6">
                      {/* Active Folder Header & Breadcrumbs */}
                      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b border-white/10 pb-4">
                        <div className="space-y-2">
                          <span className="font-mono text-[10px] text-neutral-500 uppercase tracking-widest block">
                            SHARED PHOTO FOLDER
                          </span>
                          <h3 className="text-xl font-light text-white flex items-center gap-2">
                            <span>📁</span>
                            <span>{selectedFolder.name}</span>
                          </h3>

                          {/* Breadcrumbs Navigation (strictly rooted at shared folder) */}
                          {breadcrumbs.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs text-neutral-400 pt-1">
                              <button
                                onClick={handleResetToRootPhotoFolder}
                                className="text-neutral-300 hover:text-white underline cursor-pointer bg-transparent border-0 p-0"
                              >
                                📁 [Root: '{rootPhotoFolder?.name || RESTRICTED_ROOT_FOLDER_NAME}']
                              </button>
                              {breadcrumbs.slice(1).map((crumb, idx) => (
                                <span key={crumb.id} className="flex items-center gap-1.5">
                                  <span className="text-neutral-600">/</span>
                                  <button
                                    onClick={() => handleNavigateToBreadcrumb(idx + 1)}
                                    className="text-neutral-300 hover:text-white underline cursor-pointer bg-transparent border-0 p-0"
                                  >
                                    {crumb.name}
                                  </button>
                                </span>
                              ))}
                              <span className="text-neutral-600">/</span>
                              <span className="text-white font-medium">{selectedFolder.name}</span>
                            </div>
                          )}

                          <span className="font-mono text-xs text-neutral-400 block">
                            {folderImages.length} photographs found · {subfolders.length} subfolders
                            {selectedDrivePhotoIds.size > 0 && (
                              <span className="text-white ml-2 font-medium bg-neutral-800 px-2 py-0.5">
                                {selectedDrivePhotoIds.size} selected
                              </span>
                            )}
                          </span>
                        </div>

                        {/* Photobook Publishing & Photo Appending Actions */}
                        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                          {selectedDrivePhotoIds.size > 0 ? (
                            <>
                              <button
                                onClick={() =>
                                  setConfirmModal({
                                    isOpen: true,
                                    title: `Create Monograph from ${selectedDrivePhotoIds.size} Photographs`,
                                    description: `Create a new 1:1 square monograph from the selected ${selectedDrivePhotoIds.size} photographs and proceed to editor.`,
                                    action: () => handleCreatePhotobookFromDrive(true),
                                  })
                                }
                                disabled={isImportingFolder}
                                className="px-4 py-2.5 bg-white text-black hover:bg-neutral-200 border border-white font-mono text-xs uppercase tracking-wider font-medium rounded-none cursor-pointer transition-colors disabled:opacity-50 shrink-0"
                              >
                                {isImportingFolder
                                  ? 'Publishing...'
                                  : `Publish Selected (${selectedDrivePhotoIds.size}) →`}
                              </button>

                              {books.length > 0 && (
                                <div className="flex items-center gap-1.5 bg-black border border-neutral-700 px-2 py-1">
                                  <select
                                    value={targetBookForAppend}
                                    onChange={(e) => setTargetBookForAppend(e.target.value)}
                                    className="bg-black text-white text-xs font-mono border-0 focus:outline-hidden"
                                  >
                                    {books.map((b) => (
                                      <option key={b.id} value={b.id}>
                                        {b.title} ({b.photos.length}p)
                                      </option>
                                    ))}
                                  </select>
                                  <button
                                    onClick={() => handleAddPhotosToExistingBook(targetBookForAppend || books[0].id)}
                                    disabled={isImportingFolder}
                                    className="px-3 py-1 bg-neutral-800 hover:bg-neutral-700 text-white border border-neutral-600 font-mono text-xs uppercase cursor-pointer whitespace-nowrap"
                                  >
                                    Add →
                                  </button>
                                </div>
                              )}
                            </>
                          ) : (
                            <button
                              onClick={() =>
                                setConfirmModal({
                                  isOpen: true,
                                  title: `Publish Monograph from Folder "${selectedFolder.name}"?`,
                                  description: `Publish all ${folderImages.length} photographs in this folder as a new monograph with 1:1 square matting and proceed to editor.`,
                                  action: () => handleCreatePhotobookFromDrive(false),
                                })
                              }
                              disabled={folderImages.length === 0 || isImportingFolder}
                              className="px-5 py-2.5 bg-white text-black hover:bg-neutral-200 border border-white font-mono text-xs uppercase tracking-wider font-medium rounded-none cursor-pointer transition-colors disabled:opacity-50 shrink-0"
                            >
                              {isImportingFolder ? 'Publishing...' : 'Publish Full Folder as Monograph →'}
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Subfolders inside this folder */}
                      {subfolders.length > 0 && (
                        <div className="p-4 border border-white/10 bg-black space-y-3">
                          <div className="flex items-center justify-between">
                            <span className="font-mono text-[10px] text-neutral-400 uppercase tracking-widest block">
                              📁 Subfolders ({subfolders.length})
                            </span>
                            <span className="text-[10px] text-neutral-500 font-mono">
                              Click to browse subfolder
                            </span>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                            {subfolders.map((sub) => (
                              <button
                                key={sub.id}
                                onClick={() => handleNavigateToSubfolder(sub)}
                                className="p-3 border border-white/20 bg-neutral-950 hover:bg-neutral-900 hover:border-white text-left font-mono text-xs flex items-center justify-between group transition-colors rounded-none cursor-pointer"
                              >
                                <div className="truncate pr-2">
                                  <span className="block truncate text-white">📁 {sub.name}</span>
                                  <span className="text-[10px] text-neutral-500 block">
                                    {formatArchivalCatalogDate(sub.modifiedTime || sub.createdTime)}
                                  </span>
                                </div>
                                <span className="text-[10px] text-neutral-400 group-hover:text-white shrink-0">
                                  Open →
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Photographs inside this folder */}
                      {folderImages.length > 0 ? (
                        <div className="space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2">
                            <span className="font-mono text-[10px] text-neutral-400 uppercase tracking-widest block">
                              Photographs in Folder ({folderImages.length} Plates)
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {selectedDrivePhotoIds.size > 0 && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleRotateSelectedDrivePhotos(-90)}
                                    title="Rotate selected photos 90° counter-clockwise"
                                    className="px-2 py-1 bg-neutral-900 border border-neutral-700 hover:border-white text-white font-mono text-[10px] uppercase cursor-pointer"
                                  >
                                    ↺ Selected -90°
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleRotateSelectedDrivePhotos(90)}
                                    title="Rotate selected photos 90° clockwise"
                                    className="px-2 py-1 bg-neutral-900 border border-neutral-700 hover:border-white text-white font-mono text-[10px] uppercase cursor-pointer"
                                  >
                                    ↻ Selected +90°
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                onClick={handleSelectAllDrivePhotos}
                                className="px-2.5 py-1 bg-neutral-900 border border-neutral-700 hover:border-white text-white font-mono text-[10px] uppercase cursor-pointer"
                              >
                                {selectedDrivePhotoIds.size === folderImages.length ? 'Deselect All' : 'Select All'}
                              </button>
                            </div>
                          </div>

                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 max-h-[420px] overflow-y-auto pr-1">
                            {folderImages.map((img) => {
                              const isSelected = selectedDrivePhotoIds.has(img.id);
                              const rotation = drivePhotoRotations[img.id] || 0;
                              return (
                                <div
                                  key={img.id}
                                  onClick={() => handleToggleSelectDrivePhoto(img.id)}
                                  className={`border p-2 bg-black space-y-1.5 cursor-pointer transition-all relative ${
                                    isSelected
                                      ? 'border-white ring-1 ring-white bg-neutral-900'
                                      : 'border-white/10 hover:border-white/40'
                                  }`}
                                >
                                  {rotation !== 0 && (
                                    <div className="absolute top-3 left-3 z-10 bg-black/85 border border-white/40 text-white px-1.5 py-0.5 font-mono text-[10px]">
                                      {rotation}°
                                    </div>
                                  )}

                                  <div className="absolute top-3 right-3 z-10">
                                    <div
                                      className={`w-5 h-5 flex items-center justify-center font-mono text-xs border ${
                                        isSelected
                                          ? 'bg-white text-black border-white font-bold'
                                          : 'bg-black/80 text-transparent border-white/40'
                                      }`}
                                    >
                                      ✓
                                    </div>
                                  </div>

                                  <ServiceAccountDriveThumb
                                    fileId={img.id}
                                    name={img.name}
                                    rotation={rotation}
                                  />

                                  <div className="flex items-center justify-between gap-1.5 pt-0.5">
                                    <span className="block truncate text-[10px] font-mono text-neutral-400">
                                      {img.name}
                                    </span>
                                    <div className="flex items-center gap-1 shrink-0">
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleRotateDrivePhoto(img.id, -90);
                                        }}
                                        title="Rotate 90° Left"
                                        className="px-1.5 py-0.5 bg-neutral-900 border border-white/20 hover:border-white text-neutral-200 hover:text-white font-mono text-[10px] cursor-pointer"
                                      >
                                        ↺
                                      </button>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleRotateDrivePhoto(img.id, 90);
                                        }}
                                        title="Rotate 90° Right"
                                        className="px-1.5 py-0.5 bg-neutral-900 border border-white/20 hover:border-white text-neutral-200 hover:text-white font-mono text-[10px] cursor-pointer"
                                      >
                                        ↻
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : (
                        <div className="border border-dashed border-white/10 p-8 text-center text-neutral-500 font-mono text-xs">
                          {subfolders.length > 0 ? (
                            <p>
                              No photographs in this folder root.
                              <br />
                              Open one of the <span className="text-white">subfolders</span> above to browse album photos.
                            </p>
                          ) : (
                            <p>No photograph files found in this folder.</p>
                          )}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="border border-dashed border-white/10 p-12 text-center text-neutral-500 font-mono text-xs uppercase">
                      Select a shared folder on the left to browse subfolders and photographs.
                    </div>
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        {/* ================= TAB 2: PHOTOBOOKS LIST, REORDERING & PLATE EDITOR ================= */}
        {activeTab === 'captions' && (
          <section className="space-y-8">
            <div className="max-w-3xl space-y-4">
              <h2 className="text-xl font-light text-white">
                Monographs & Captions Editor
              </h2>
              <p className="text-sm text-neutral-400 font-light leading-relaxed">
                Organize monograph exhibition sequence, reorder plates, and edit titles, curator notes, and technical metadata.
              </p>

              {/* Monographs Page Subtitle Description */}
              <div className="p-4 border border-white/10 bg-neutral-950 space-y-2 font-mono text-xs">
                <label className="text-neutral-400 uppercase tracking-widest block font-medium">
                  Monographs Page Introduction (Subtitle)
                </label>
                <textarea
                  rows={2}
                  value={catalogDescription}
                  onChange={(e) => onUpdateCatalogDescription(e.target.value)}
                  className="w-full bg-black border border-neutral-700 p-2.5 text-white focus:outline-hidden focus:border-white text-xs font-light"
                />
              </div>
            </div>

            {/* 1. Photobooks Order & Selection Bar */}
            <div className="space-y-3 border-b border-white/10 pb-6">
              <div className="flex items-center justify-between font-mono text-xs text-neutral-400">
                <span>Monograph Exhibition Sequence ({books.length})</span>
                <span className="text-[10px] text-neutral-500">
                  Use ↑ / ↓ to adjust catalog sequence
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {books.map((b, idx) => {
                  const isSelected = selectedBookForEdit?.id === b.id;
                  return (
                    <div
                      key={b.id}
                      className={`p-3 border transition-colors flex items-center justify-between gap-3 ${
                        isSelected
                          ? 'border-white bg-neutral-900 text-white'
                          : 'border-white/10 bg-neutral-950/60 hover:border-white/30 text-neutral-400'
                      }`}
                    >
                      <div
                        onClick={() => setSelectedBookForEdit(b)}
                        className="truncate flex-1 cursor-pointer"
                      >
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[10px] text-neutral-500">
                            {String(idx + 1).padStart(2, '0')}.
                          </span>
                          <span className="font-medium text-xs text-white truncate">{b.title}</span>
                        </div>
                        <span className="text-[10px] text-neutral-500 font-mono block">
                          Plates: {b.photos.length} · {isSelected ? '[ Editing ]' : 'Click to edit'}
                        </span>
                      </div>

                      <div className="flex items-center gap-1 shrink-0 font-mono text-xs">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMoveBook(idx, 'up');
                          }}
                          title="Move Up"
                          className="px-2 py-1 bg-neutral-800 hover:bg-neutral-700 disabled:opacity-30 text-white cursor-pointer"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          disabled={idx === books.length - 1}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleMoveBook(idx, 'down');
                          }}
                          title="Move Down"
                          className="px-2 py-1 bg-neutral-800 hover:bg-neutral-700 disabled:opacity-30 text-white cursor-pointer"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmModal({
                              isOpen: true,
                              title: `Delete monograph "${b.title}"?`,
                              description: 'This monograph and all associated photo metadata will be removed from the gallery.',
                              action: () => handleDeleteBook(b.id),
                            });
                          }}
                          title="Delete Monograph"
                          className="px-2 py-1 bg-red-950/40 border border-red-900 hover:bg-red-900/60 text-red-400 cursor-pointer"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 2. Detailed Editor for Currently Selected Photobook */}
            {selectedBookForEdit && (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
                {/* Monograph Overview Edit (4 cols) */}
                <div className="lg:col-span-4 border border-white/10 bg-neutral-950 p-6 space-y-4 font-light text-xs">
                  <div className="flex items-center justify-between border-b border-white/10 pb-3">
                    <span className="text-white uppercase tracking-widest block font-medium">
                      Monograph Overview
                    </span>
                    <span className="text-[10px] text-neutral-500">
                      Total: {selectedBookForEdit.photos.length} plates
                    </span>
                  </div>

                  <div>
                    <label className="text-neutral-500 uppercase block mb-1">Monograph Title (제목)</label>
                    <input
                      type="text"
                      value={selectedBookForEdit.title}
                      onChange={(e) => handleUpdateBookMetadata('title', e.target.value)}
                      className="w-full bg-black border border-neutral-700 px-3 py-2 text-white focus:outline-hidden focus:border-white text-xs"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-neutral-500 uppercase">URL Slug (ID)</label>
                      <button
                        type="button"
                        onClick={handleAutoGenerateSlug}
                        title="Generate URL Slug from Monograph Title"
                        className="text-[10px] font-mono uppercase text-neutral-400 hover:text-white bg-transparent border-0 p-0 cursor-pointer transition-colors"
                      >
                        [ Auto from Title ]
                      </button>
                    </div>
                    <input
                      type="text"
                      value={slugInput}
                      onChange={(e) => handleSlugInputChange(e.target.value)}
                      onBlur={handleSlugInputBlur}
                      placeholder="e.g., 001-nogodan"
                      className={`w-full bg-black border px-3 py-2 text-white font-mono focus:outline-hidden text-xs ${
                        slugError ? 'border-red-500 focus:border-red-400' : 'border-neutral-700 focus:border-white'
                      }`}
                    />
                    <span className="mt-1 block font-mono text-[10px] text-neutral-500 truncate">
                      #/book/{selectedBookForEdit.id}
                    </span>
                    {slugError && (
                      <p className="mt-1 text-[10px] font-mono text-red-400 leading-snug">
                        {slugError}
                      </p>
                    )}
                  </div>

                  <div>
                    <label className="text-neutral-500 uppercase block mb-1">
                      Date (날짜)
                    </label>
                    <input
                      type="text"
                      value={selectedBookForEdit.subtitle ?? ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        handleUpdateBookMetadata({ subtitle: val, year: val });
                      }}
                      placeholder="e.g., 2024 or 2024.10"
                      className="w-full bg-black border border-neutral-700 px-3 py-2 text-white focus:outline-hidden focus:border-white text-xs"
                    />
                  </div>

                  <div>
                    <label className="text-neutral-500 uppercase block mb-1">
                      Curator Note / Comment (코멘트)
                    </label>
                    <textarea
                      rows={5}
                      value={selectedBookForEdit.curatorNote ?? ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        handleUpdateBookMetadata('curatorNote', val);
                      }}
                      placeholder="Enter monograph curator note or artistic comment..."
                      className="w-full bg-black border border-neutral-700 p-3 text-white focus:outline-hidden focus:border-white text-xs font-light"
                    />
                  </div>

                  <div className="pt-2 border-t border-white/10 space-y-2">
                    <span className="text-neutral-400 uppercase text-[10px] tracking-widest block">
                      Active Cover Artwork
                    </span>
                    <div className="bg-white p-2 w-32 h-32 flex items-center justify-center mx-auto">
                      <img
                        src={selectedBookForEdit.coverImage.imageUrl}
                        alt={selectedBookForEdit.coverImage.title}
                        className="max-w-full max-h-full object-contain"
                      />
                    </div>
                    <span className="block text-center text-[10px] text-neutral-400 truncate">
                      {selectedBookForEdit.coverImage.title}
                    </span>
                  </div>
                </div>

                {/* Individual Photo Details & Plate Reordering (8 cols) */}
                <div className="lg:col-span-8 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs text-neutral-400 border-b border-white/10 pb-2">
                    <div className="flex items-center gap-3">
                      <span className="uppercase tracking-widest">
                        Plates Sequence ({selectedBookForEdit.photos.length} Plates)
                      </span>
                      <label className="px-2.5 py-1 bg-white text-black hover:bg-neutral-200 border border-white text-[10px] uppercase font-medium cursor-pointer transition-colors whitespace-nowrap">
                        <span>＋ Upload Photos from Device</span>
                        <input
                          type="file"
                          multiple
                          accept="image/*"
                          onChange={handleStageLocalFilesForSelectedBook}
                          disabled={isImportingFolder}
                          className="hidden"
                        />
                      </label>
                    </div>
                    <span className="text-[10px] text-neutral-500">
                      Use ↑ / ↓ to adjust plate sequence
                    </span>
                  </div>

                  <div className="space-y-4">
                    {selectedBookForEdit.photos.map((photo, pIdx) => {
                      const isCover = selectedBookForEdit.coverImage.id === photo.id;
                      const isRotatingThis = rotatingPhotoId === photo.id;
                      return (
                        <div
                          key={photo.id}
                          className="p-4 border border-white/10 bg-neutral-950/80 grid grid-cols-1 md:grid-cols-12 gap-4 font-mono text-xs items-start"
                        >
                          <div className="md:col-span-3 bg-white p-2 aspect-square flex items-center justify-center relative">
                            {isCover && (
                              <div className="absolute top-1 left-1 bg-black text-white text-[9px] px-1.5 py-0.5 uppercase tracking-wider font-bold">
                                COVER
                              </div>
                            )}
                            <img
                              src={photo.imageUrl}
                              alt={photo.title}
                              className="max-w-full max-h-full object-contain"
                            />
                          </div>

                          <div className="md:col-span-9 space-y-3">
                            {/* Reorder and Action Toolbar */}
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2">
                              <span className="text-neutral-400 text-[11px] font-medium">
                                PLATE #{String(pIdx + 1).padStart(2, '0')}
                              </span>

                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={isRotatingThis}
                                  onClick={() => handleRotatePlateInBook(photo, -90)}
                                  title="Rotate Plate 90° Left"
                                  className="px-2 py-0.5 bg-neutral-900 border border-neutral-700 hover:border-white disabled:opacity-30 text-white cursor-pointer text-[10px]"
                                >
                                  ↺ -90°
                                </button>
                                <button
                                  type="button"
                                  disabled={isRotatingThis}
                                  onClick={() => handleRotatePlateInBook(photo, 90)}
                                  title="Rotate Plate 90° Right"
                                  className="px-2 py-0.5 bg-neutral-900 border border-neutral-700 hover:border-white disabled:opacity-30 text-white cursor-pointer text-[10px]"
                                >
                                  ↻ +90°
                                </button>
                                <button
                                  type="button"
                                  disabled={pIdx === 0}
                                  onClick={() => handleMovePhotoInBook(pIdx, 'up')}
                                  title="Move Up"
                                  className="px-2 py-0.5 bg-neutral-800 hover:bg-neutral-700 disabled:opacity-30 text-white cursor-pointer text-[10px]"
                                >
                                  ↑ Up
                                </button>
                                <button
                                  type="button"
                                  disabled={pIdx === selectedBookForEdit.photos.length - 1}
                                  onClick={() => handleMovePhotoInBook(pIdx, 'down')}
                                  title="Move Down"
                                  className="px-2 py-0.5 bg-neutral-800 hover:bg-neutral-700 disabled:opacity-30 text-white cursor-pointer text-[10px]"
                                >
                                  ↓ Down
                                </button>
                                {!isCover && (
                                  <button
                                    type="button"
                                    onClick={() => handleSetCoverPhoto(photo)}
                                    title="Set as monograph cover"
                                    className="px-2 py-0.5 bg-neutral-900 border border-neutral-700 hover:border-white text-white cursor-pointer text-[10px]"
                                  >
                                    ✦ Set Cover
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmModal({
                                      isOpen: true,
                                      title: `Remove plate "${photo.title}"?`,
                                      description: `This photograph plate will be removed from "${selectedBookForEdit.title}".`,
                                      action: () => handleDeletePhotoFromBook(photo.id),
                                    });
                                  }}
                                  title="Remove from Monograph"
                                  className="px-2 py-0.5 bg-red-950/40 border border-red-900 hover:bg-red-900/60 text-red-400 cursor-pointer text-[10px]"
                                >
                                  ✕ Remove
                                </button>
                              </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              <div>
                                <label className="text-neutral-500 uppercase block mb-0.5 text-[10px]">
                                  Plate Title (제목)
                                </label>
                                <input
                                  type="text"
                                  value={photo.title}
                                  onChange={(e) => handleUpdatePhotoMetadata(photo.id, 'title', e.target.value)}
                                  className="w-full bg-black border border-neutral-700 px-2 py-1 text-white focus:outline-hidden focus:border-white text-xs"
                                />
                              </div>
                              <div>
                                <label className="text-neutral-500 uppercase block mb-0.5 text-[10px]">
                                  Series (시리즈)
                                </label>
                                <input
                                  type="text"
                                  value={photo.subtitle || ''}
                                  onChange={(e) => handleUpdatePhotoMetadata(photo.id, 'subtitle', e.target.value)}
                                  placeholder="e.g., #2 Series"
                                  className="w-full bg-black border border-neutral-700 px-2 py-1 text-white focus:outline-hidden focus:border-white text-xs"
                                />
                              </div>
                            </div>


                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="text-neutral-500 uppercase block mb-0.5 text-[10px]">
                                  Location
                                </label>
                                <input
                                  type="text"
                                  value={photo.location || ''}
                                  onChange={(e) => handleUpdatePhotoMetadata(photo.id, 'location', e.target.value)}
                                  className="w-full bg-black border border-neutral-700 px-2 py-1 text-white focus:outline-hidden focus:border-white text-xs"
                                />
                              </div>
                              <div>
                                <label className="text-neutral-500 uppercase block mb-0.5 text-[10px]">
                                  Camera / Film
                                </label>
                                <input
                                  type="text"
                                  value={photo.filmStockOrCamera || ''}
                                  onChange={(e) =>
                                    handleUpdatePhotoMetadata(photo.id, 'filmStockOrCamera', e.target.value)
                                  }
                                  className="w-full bg-black border border-neutral-700 px-2 py-1 text-white focus:outline-hidden focus:border-white text-xs"
                                />
                              </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </section>
        )}

        {/* ================= TAB 4: INFORMATION PAGE EDITOR ================= */}
        {activeTab === 'info-editor' && (
          <section className="space-y-8">
            <div className="max-w-3xl">
              <h2 className="text-xl font-light text-white mb-2">
                Information Page Editor
              </h2>
              <p className="text-sm text-neutral-400 font-light leading-relaxed">
                Customize the titles, headings, and individual section descriptions shown on the INFORMATION page.
              </p>
            </div>

            <div className="space-y-6 max-w-4xl">
              {/* Header Titles */}
              <div className="p-6 border border-white/10 bg-neutral-950 grid grid-cols-1 sm:grid-cols-2 gap-4 font-mono text-xs">
                <div>
                  <label className="text-neutral-500 uppercase block mb-1">Top Kicker Label</label>
                  <input
                    type="text"
                    value={informationConfig.kicker}
                    onChange={(e) =>
                      onUpdateInformationConfig({ ...informationConfig, kicker: e.target.value })
                    }
                    className="w-full bg-black border border-neutral-700 px-3 py-2 text-white focus:outline-hidden focus:border-white"
                  />
                </div>
                <div>
                  <label className="text-neutral-500 uppercase block mb-1">Main Heading</label>
                  <input
                    type="text"
                    value={informationConfig.heading}
                    onChange={(e) =>
                      onUpdateInformationConfig({ ...informationConfig, heading: e.target.value })
                    }
                    className="w-full bg-black border border-neutral-700 px-3 py-2 text-white focus:outline-hidden focus:border-white"
                  />
                </div>
              </div>

              {/* Individual Sections */}
              <div className="space-y-4">
                <div className="flex items-center justify-between font-mono text-xs text-neutral-400">
                  <span>INFORMATION SECTIONS ({informationConfig.sections.length})</span>
                  <button
                    onClick={handleAddInfoSection}
                    className="px-3 py-1 bg-white text-black font-medium uppercase tracking-wider rounded-none cursor-pointer"
                  >
                    + ADD SECTION
                  </button>
                </div>

                {informationConfig.sections.map((sec, idx) => (
                  <div key={sec.id} className="p-6 border border-white/10 bg-neutral-950 font-mono text-xs space-y-4">
                    <div className="flex items-center justify-between">
                      <span className="text-neutral-500 uppercase">SECTION #{idx + 1}</span>
                      <button
                        onClick={() => handleDeleteInfoSection(sec.id)}
                        className="text-red-400 hover:text-red-300 uppercase underline cursor-pointer bg-transparent border-0 p-0"
                      >
                        DELETE SECTION
                      </button>
                    </div>

                    <div>
                      <label className="text-neutral-500 uppercase block mb-1">Subheading</label>
                      <input
                        type="text"
                        value={sec.title}
                        onChange={(e) => handleUpdateInfoSection(sec.id, 'title', e.target.value)}
                        className="w-full bg-black border border-neutral-700 px-3 py-2 text-white focus:outline-hidden focus:border-white"
                      />
                    </div>

                    <div>
                      <label className="text-neutral-500 uppercase block mb-1">Section Content</label>
                      <textarea
                        rows={4}
                        value={sec.content}
                        onChange={(e) => handleUpdateInfoSection(sec.id, 'content', e.target.value)}
                        className="w-full bg-black border border-neutral-700 p-3 text-white focus:outline-hidden focus:border-white text-xs font-light"
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </section>
        )}

        {/* ================= TAB 5: SIMPLE SERVER COMMIT (COMMIT TO SERVER) ================= */}
        {activeTab === 'github-sync' && (
          <section className="py-12 px-4 max-w-2xl mx-auto text-center space-y-8 select-none">
            <div className="space-y-6">
              <button
                onClick={handleUnifiedCommitToServer}
                disabled={isSyncingGitHub}
                className="w-full py-5 bg-white text-black hover:bg-neutral-200 border-2 border-white font-mono text-sm sm:text-base uppercase tracking-[0.25em] font-medium rounded-none cursor-pointer transition-all disabled:opacity-50 shadow-2xl shadow-black active:translate-y-0.5"
              >
                {isSyncingGitHub ? 'COMMITTING ALL CHANGES TO SERVER...' : 'COMMIT TO SERVER'}
              </button>

              {githubStatus && (
                <div
                  className={`p-4 border font-mono text-xs leading-relaxed ${
                    githubStatus.includes('Success') || githubStatus.includes('Verified')
                      ? 'border-emerald-800 bg-emerald-950/30 text-emerald-300'
                      : githubStatus.includes('Error') || githubStatus.includes('Failed')
                      ? 'border-red-800 bg-red-950/30 text-red-400'
                      : 'border-white/20 bg-neutral-950 text-neutral-300'
                  }`}
                >
                  {githubStatus}
                </div>
              )}
            </div>

            {/* Collapsible Repository Configuration */}
            <div className="pt-6 border-t border-white/10">
              <button
                type="button"
                onClick={() => setShowGitHubAdvanced(!showGitHubAdvanced)}
                className="text-neutral-500 hover:text-neutral-300 text-[11px] font-mono uppercase tracking-wider underline bg-transparent border-0 cursor-pointer"
              >
                {showGitHubAdvanced ? '▲ HIDE REPOSITORY CONFIGURATION' : '▼ REPOSITORY CONFIGURATION'}
              </button>

              {showGitHubAdvanced && (
                <div className="mt-6 p-6 border border-white/10 bg-neutral-950 text-left font-mono text-xs space-y-4">
                  <div>
                    <label className="text-neutral-500 uppercase block mb-1">
                      GitHub Personal Access Token (PAT)
                    </label>
                    <input
                      type="password"
                      placeholder="ghp_xxxxxxxxxxxxxxxxxxxx"
                      value={githubToken}
                      onChange={(e) => setGithubToken(e.target.value)}
                      className="w-full bg-black border border-neutral-700 px-3 py-2 text-white focus:outline-hidden focus:border-white"
                    />
                  </div>

                  <div>
                    <label className="text-neutral-500 uppercase block mb-1">
                      Repository Name (owner/repo)
                    </label>
                    <input
                      type="text"
                      placeholder="jwygallery/photo"
                      value={githubRepo}
                      onChange={(e) => setGithubRepo(e.target.value)}
                      className="w-full bg-black border border-neutral-700 px-3 py-2 text-white focus:outline-hidden focus:border-white"
                    />
                  </div>

                  <div>
                    <label className="text-neutral-500 uppercase block mb-1">Target Branch</label>
                    <input
                      type="text"
                      value={githubBranch}
                      onChange={(e) => setGithubBranch(e.target.value)}
                      className="w-full bg-black border border-neutral-700 px-3 py-2 text-white focus:outline-hidden focus:border-white"
                    />
                  </div>

                  <div className="pt-2 flex flex-wrap gap-3">
                    <button
                      onClick={handleSaveGitHubConfig}
                      className="px-4 py-2 bg-neutral-900 border border-neutral-700 hover:border-neutral-500 text-white cursor-pointer uppercase tracking-wider"
                    >
                      SAVE CONFIG
                    </button>
                    <button
                      onClick={handleTestGitHub}
                      disabled={isTestingGitHub}
                      className="px-4 py-2 bg-neutral-900 border border-neutral-700 hover:border-white text-white cursor-pointer uppercase tracking-wider disabled:opacity-50"
                    >
                      {isTestingGitHub ? 'TESTING...' : 'TEST CONNECTION'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>
        )}
      </div>

      {/* Pre-upload rotation & staging modal for local device files */}
      {stagedUploadModal && (
        <div
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-xs flex items-center justify-center p-4"
          data-testid="staged-upload-rotation-modal"
        >
          <div className="w-full max-w-4xl bg-[#0A0A0A] border border-white/25 shadow-2xl flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between gap-4 px-6 py-4 border-b border-white/10">
              <div>
                <span className="font-mono text-[10px] text-neutral-400 uppercase tracking-widest block">
                  PRE-UPLOAD ORIENTATION CHECK
                </span>
                <h3 className="text-base sm:text-lg font-light text-white mt-0.5">
                  {stagedUploadModal.target === 'new-monograph'
                    ? `Upload ${stagedUploadModal.items.length} Photographs as New Monograph`
                    : `Add ${stagedUploadModal.items.length} Photographs to "${selectedBookForEdit?.title}"`}
                </h3>
              </div>

              <button
                type="button"
                onClick={closeStagedUploadModal}
                disabled={isImportingFolder}
                aria-label="Close upload staging modal"
                className="w-8 h-8 flex items-center justify-center border border-white/20 hover:border-white text-neutral-400 hover:text-white font-mono text-sm cursor-pointer disabled:opacity-40"
              >
                ×
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-3 border-b border-white/10 bg-neutral-950 font-mono text-xs">
              <span className="text-neutral-400 text-[11px]">
                Rotate individual photographs before 1:1 museum matting is generated.
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleRotateAllStagedItems(-90)}
                  disabled={isImportingFolder}
                  className="px-2.5 py-1 bg-neutral-900 border border-neutral-700 hover:border-white text-white text-[10px] uppercase cursor-pointer disabled:opacity-40"
                >
                  ↺ Rotate All -90°
                </button>
                <button
                  type="button"
                  onClick={() => handleRotateAllStagedItems(90)}
                  disabled={isImportingFolder}
                  className="px-2.5 py-1 bg-neutral-900 border border-neutral-700 hover:border-white text-white text-[10px] uppercase cursor-pointer disabled:opacity-40"
                >
                  ↻ Rotate All +90°
                </button>
              </div>
            </div>

            <div className="p-6 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
              {stagedUploadModal.items.map((item) => (
                <div
                  key={item.id}
                  className="border border-white/15 bg-black p-2.5 space-y-2 flex flex-col justify-between relative"
                >
                  <div className="aspect-square bg-white p-2 flex items-center justify-center relative overflow-hidden">
                    {item.rotation !== 0 && (
                      <div className="absolute top-1.5 left-1.5 z-10 bg-black/85 text-white px-1.5 py-0.5 font-mono text-[10px]">
                        {item.rotation}°
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => handleRemoveStagedItem(item.id)}
                      disabled={isImportingFolder}
                      title="Remove from upload queue"
                      className="absolute top-1.5 right-1.5 z-10 w-5 h-5 flex items-center justify-center bg-black/80 hover:bg-red-900 text-white font-mono text-[10px] cursor-pointer disabled:opacity-40"
                    >
                      ✕
                    </button>
                    <img
                      src={item.previewUrl}
                      alt={item.file.name}
                      className={`max-w-full max-h-full object-contain transition-transform duration-200 ${getRotationTailwindClass(
                        item.rotation
                      )}`}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <span className="block truncate font-mono text-[10px] text-neutral-300">
                      {item.file.name}
                    </span>
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-mono text-[9px] text-neutral-500">
                        {formatArchivalFileSize(item.file.size)}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleRotateStagedItem(item.id, -90)}
                          disabled={isImportingFolder}
                          title="Rotate 90° Left"
                          className="px-2 py-0.5 bg-neutral-900 border border-white/20 hover:border-white text-white font-mono text-[10px] cursor-pointer disabled:opacity-40"
                        >
                          ↺ -90°
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRotateStagedItem(item.id, 90)}
                          disabled={isImportingFolder}
                          title="Rotate 90° Right"
                          className="px-2 py-0.5 bg-neutral-900 border border-white/20 hover:border-white text-white font-mono text-[10px] cursor-pointer disabled:opacity-40"
                        >
                          ↻ +90°
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-white/10 bg-neutral-950 font-mono text-xs">
              <button
                type="button"
                onClick={closeStagedUploadModal}
                disabled={isImportingFolder}
                className="px-4 py-2 bg-neutral-900 border border-neutral-700 hover:border-white text-neutral-300 hover:text-white uppercase cursor-pointer disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmStagedUpload}
                disabled={isImportingFolder || stagedUploadModal.items.length === 0}
                className="px-5 py-2 bg-white text-black hover:bg-neutral-200 border border-white uppercase tracking-wider font-medium cursor-pointer disabled:opacity-50"
              >
                {isImportingFolder
                  ? 'Processing & Matting...'
                  : stagedUploadModal.target === 'new-monograph'
                  ? `Upload & Create Monograph (${stagedUploadModal.items.length}) →`
                  : `Upload to Monograph (${stagedUploadModal.items.length}) →`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation modal for critical actions */}
      <ConfirmationDialog
        isOpen={confirmModal.isOpen}
        title={confirmModal.title}
        description={confirmModal.description}
        confirmLabel="PROCEED"
        cancelLabel="CANCEL"
        onConfirm={() => {
          confirmModal.action();
          setConfirmModal((prev) => ({ ...prev, isOpen: false }));
        }}
        onCancel={() => setConfirmModal((prev) => ({ ...prev, isOpen: false }))}
      />
    </div>
  );
}
