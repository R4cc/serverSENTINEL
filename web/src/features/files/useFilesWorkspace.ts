import { type ChangeEvent, type Dispatch, type MutableRefObject, type SetStateAction, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api } from "../../api";
import { demoFixtures, demoServerId, isDemoServerId } from "../../demoRuntime";
import type { FileEntry, FileListing, FilePreview, GeneralJob, InstalledMod, ManagedServer, Notify, PublicUser } from "../../types";
import type { FilePreviewState } from "../../app/uiState";
import { isEditableFile, isPreviewableFile, joinPublicPath, parentPath } from "../../utils/files";
import { hasFileManagerPermission, isServerPropertiesPath, type FileManagerPermission } from "../../utils/permissions";
import { validateSafePath } from "../../utils/validation";
import { clearDeletedFileState, defaultDuplicateName, errorMessage, fileNameValidation, publicPathContains } from "../../utils/appHelpers";
import { formatBytes } from "../../utils/format";
import { adjacentFilePath, retainedFileFocus, updateFileSelection, type FileSelectionModifiers } from "./fileSelection";
import { writeStoredFileLocation } from "./fileLocationStorage";
import { fileMoveTargetPath, isFileMoveDestination, moveDemoFileTree } from "./fileMove";
import { defaultFileSort, nextFileSort, sortFileEntries } from "./fileSorting";
import { unsupportedEditorMessage } from "./fileEditorSession";
import { useFileEditorSession } from "./useFileEditorSession";
import { useZipExtraction } from "./useZipExtraction";
import type { RequestConfirmation } from "../../components/useConfirmationController";

type DownloadIntent =
  | {
      mode: "individual";
      totalSize: number;
      files: Array<{ name: string; path: string; size: number; url: string }>;
    }
  | {
      mode: "archive";
      totalSize: number;
      filename: string;
      url: string;
      expiresAt: string;
    };

type UseFilesWorkspaceOptions = {
  activeServer: ManagedServer | null | undefined;
  activeServerIsDemo: boolean;
  activeServerIdRef: MutableRefObject<string>;
  demoMode: boolean;
  demoFiles: Record<string, string>;
  setDemoFiles: (updater: Record<string, string> | ((current: Record<string, string>) => Record<string, string>)) => void;
  demoInstalledMods: InstalledMod[];
  setDemoInstalledMods: (updater: InstalledMod[] | ((current: InstalledMod[]) => InstalledMod[])) => void;
  isProvisioning: boolean;
  dockerOperationalLock: boolean;
  serverMutationLocked?: boolean;
  serverMutationBlockedReason?: string;
  runtimeControlsDisabledReason: string;
  serverRequiresStoppedForMutableConfig: boolean;
  stoppedServerMutationMessage: string;
  permissionUser: PublicUser | null;
  formatDisplayDate: (value: string | number | Date) => string;
  notify: Notify;
  setNotice: (message: string) => void;
  handleStaleSession: (error: unknown) => boolean;
  refreshModsAfterFilesChange: () => Promise<unknown> | unknown;
  setActiveJobs: Dispatch<SetStateAction<GeneralJob[]>>;
  requestConfirmation: RequestConfirmation;
};

const emptyFilePreview: FilePreviewState = { path: "", loading: false, data: null, error: "" };

function demoFilePreview(entry: FileEntry, content: string): FilePreview {
  if (!isPreviewableFile(entry)) return { path: entry.path, preview: "unsupported", message: "Preview unavailable" };
  if (new Blob([content]).size > 96 * 1024) return { path: entry.path, preview: "too_large", message: "File too large to preview" };
  return { path: entry.path, preview: "text", content };
}

function downloadUrl(url: string, filename: string) {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

export type FileActionDialog =
  | { kind: "create"; value: string; error: string }
  | { kind: "rename"; value: string; error: string; entry: FileEntry }
  | { kind: "duplicate"; value: string; error: string; entry: FileEntry }
  | { kind: "delete"; error: string; entries: FileEntry[] };

export function useFilesWorkspace({
  activeServer,
  activeServerIsDemo,
  activeServerIdRef,
  demoMode,
  demoFiles,
  setDemoFiles,
  demoInstalledMods,
  setDemoInstalledMods,
  isProvisioning,
  dockerOperationalLock,
  serverMutationLocked = false,
  serverMutationBlockedReason = "",
  runtimeControlsDisabledReason,
  serverRequiresStoppedForMutableConfig,
  stoppedServerMutationMessage,
  permissionUser,
  formatDisplayDate,
  notify,
  setNotice,
  handleStaleSession,
  refreshModsAfterFilesChange,
  setActiveJobs,
  requestConfirmation
}: UseFilesWorkspaceOptions) {
  const [listing, setListing] = useState<FileListing>({ path: "/", entries: [] });
  const [selectedFilePaths, setSelectedFilePaths] = useState<string[]>([]);
  const [focusedFilePath, setFocusedFilePath] = useState("");
  const [selectionAnchorPath, setSelectionAnchorPath] = useState("");
  const [fileActionDialog, setFileActionDialog] = useState<FileActionDialog | null>(null);
  const [fileBackStack, setFileBackStack] = useState<string[]>([]);
  const [fileForwardStack, setFileForwardStack] = useState<string[]>([]);
  const [fileSort, setFileSort] = useState(defaultFileSort);
  const [fileSearch, setFileSearch] = useState("");
  const [filePreview, setFilePreview] = useState(emptyFilePreview);
  const [fileOperationBusy, setFileOperationBusy] = useState("");
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesLoaded, setFilesLoaded] = useState(false);
  const [filesError, setFilesError] = useState("");
  const listingRequestRef = useRef<AbortController | null>(null);
  const loadingPathRef = useRef("");
  const shownPathRef = useRef(listing.path);
  shownPathRef.current = listing.path;
  const fileScope = useMemo(() => JSON.stringify([activeServer?.id, permissionUser]), [activeServer?.id, permissionUser]);
  useEffect(() => () => {
    listingRequestRef.current?.abort();
    listingRequestRef.current = null;
  }, [fileScope]);
  const fileUploadRef = useRef<HTMLInputElement>(null);
  const fileSelectAllRef = useRef<HTMLInputElement>(null);

  const editor = useFileEditorSession({
    activeServer,
    activeServerIsDemo,
    listing,
    setListing,
    demoFiles,
    setDemoFiles,
    demoInstalledMods,
    isProvisioning,
    dockerOperationalLock,
    serverMutationLocked,
    serverMutationBlockedReason,
    runtimeControlsDisabledReason,
    serverRequiresStoppedForMutableConfig,
    stoppedServerMutationMessage,
    permissionUser,
    formatDisplayDate,
    notify,
    setNotice,
    handleStaleSession,
    setSelectedFilePaths,
    setFocusedFilePath,
    setSelectionAnchorPath,
    refreshFiles: (serverId, path) => reloadShownFolder(serverId, path)
  });
  const { selectedPath, dirty } = editor.state;
  const { openFile, resetEditorState } = editor.actions;

  const can = (path: string, action: FileManagerPermission) => activeServerIsDemo || hasFileManagerPermission(permissionUser, path, action);
  const canViewCurrentFiles = can(listing.path, "view");
  const canUploadToCurrentPath = can(listing.path, "upload");

  const selectedFilePathSet = useMemo(() => new Set(selectedFilePaths), [selectedFilePaths]);
  const selectedEntries = useMemo(
    () => listing.entries.filter((entry) => selectedFilePathSet.has(entry.path)),
    [listing.entries, selectedFilePathSet]
  );
  const selectedEntry = selectedEntries.length === 1 ? selectedEntries[0] : null;
  const selectedZipEntry = selectedEntry?.type === "file" && /\.zip$/i.test(selectedEntry.name) ? selectedEntry : null;
  const selectedTotalSize = useMemo(
    () => selectedEntries.reduce((total, entry) => total + (entry.type === "file" ? entry.size : 0), 0),
    [selectedEntries]
  );
  const sortedFileEntries = useMemo(() => {
    const query = fileSearch.trim().toLocaleLowerCase();
    return sortFileEntries(query ? listing.entries.filter((entry) => entry.name.toLocaleLowerCase().includes(query)) : listing.entries, fileSort);
  }, [listing.entries, fileSort, fileSearch]);
  const sortedFilePaths = useMemo(() => sortedFileEntries.map((entry) => entry.path), [sortedFileEntries]);
  const allFilesSelected = sortedFilePaths.length > 0 && sortedFilePaths.every((path) => selectedFilePathSet.has(path));
  const someFilesSelected = !allFilesSelected && sortedFilePaths.some((path) => selectedFilePathSet.has(path));

  function selectFileEntry(path: string, modifiers: FileSelectionModifiers = {}) {
    const result = updateFileSelection(selectedFilePaths, sortedFilePaths, path, selectionAnchorPath, modifiers);
    setSelectedFilePaths(result.selectedPaths);
    setSelectionAnchorPath(result.anchorPath);
    setFocusedFilePath(path);
  }

  function clearFileSelection() {
    setSelectedFilePaths([]);
    setSelectionAnchorPath("");
    setFocusedFilePath("");
  }

  function selectOnly(path: string) {
    setFileSearch("");
    setSelectedFilePaths([path]);
    setSelectionAnchorPath(path);
    setFocusedFilePath(path);
  }

  function changeFileSearch(value: string) {
    setFileSearch(value);
    clearFileSelection();
  }

  function toggleSelectAllFiles() {
    setSelectedFilePaths(allFilesSelected ? [] : sortedFilePaths);
  }

  function moveFileFocus(path: string, direction: -1 | 1, extendSelection = false) {
    const nextPath = adjacentFilePath(sortedFilePaths, path, direction);
    if (!nextPath) return "";
    setFocusedFilePath(nextPath);
    if (extendSelection) selectFileEntry(nextPath, { range: true });
    else {
      setSelectedFilePaths([nextPath]);
      setSelectionAnchorPath(nextPath);
    }
    return nextPath;
  }

  const selectionSummary = selectedEntries.length === 0
    ? ""
    : `${selectedEntries.length} ${selectedEntries.length === 1 ? "item" : "items"} selected${selectedTotalSize > 0 ? ` · ${formatBytes(selectedTotalSize).replace(" ", "\u00a0")}` : ""}`;
  const fileRuntimeLocked = isProvisioning || dockerOperationalLock;
  const fileMutationLocked = fileRuntimeLocked || serverMutationLocked;
  const zip = useZipExtraction({
    activeServer,
    archive: selectedZipEntry,
    allowed: Boolean(selectedZipEntry && !activeServerIsDemo && !fileMutationLocked && !fileOperationBusy && can(selectedZipEntry.path, "view")),
    scope: fileScope,
    notify,
    setActiveJobs,
    requestConfirmation,
    setStarting: (starting) => setFileOperationBusy(starting ? "zip-extract" : ""),
    onExtracted: async (serverId) => {
      await reloadShownFolder(serverId);
      await refreshModsAfterFilesChange();
    }
  });
  const fileMutationsPaused = fileMutationLocked || Boolean(fileOperationBusy || zip.operationId);
  const needsStoppedServer = (path: string) => serverRequiresStoppedForMutableConfig && isServerPropertiesPath(path);
  const selectionNeedsStoppedServer = selectedEntries.some((entry) => needsStoppedServer(entry.path));
  const canMutateSelection = (action: FileManagerPermission) => selectedEntries.length > 0
    && !fileMutationsPaused && !selectionNeedsStoppedServer && selectedEntries.every((entry) => can(entry.path, action));
  const canOpenSelectedFile = Boolean(selectedEntry?.type === "file" && isEditableFile(selectedEntry) && can(selectedEntry.path, "view") && !fileRuntimeLocked);
  const canDownloadSelectedItems = selectedEntries.length > 0 && selectedEntries.every((entry) => can(entry.path, "download")) && !fileRuntimeLocked && !fileOperationBusy;
  const canDuplicateSelectedFile = selectedEntry?.type === "file" && canMutateSelection("duplicate");
  const canRenameSelectedItem = Boolean(selectedEntry) && canMutateSelection("rename");
  const canDeleteSelectedItems = canMutateSelection("delete");

  function canDragFileEntry(entry: FileEntry) {
    return !fileMutationsPaused && !needsStoppedServer(entry.path) && can(entry.path, "rename");
  }

  function canMoveFileEntry(entry: FileEntry, destinationPath: string) {
    if (!canDragFileEntry(entry) || !isFileMoveDestination(entry, destinationPath)) return false;
    const targetPath = fileMoveTargetPath(entry, destinationPath);
    return !needsStoppedServer(targetPath) && can(targetPath, "rename");
  }
  const runtimeBlockedReason = isProvisioning
    ? "Server setup is still running."
    : dockerOperationalLock
      ? runtimeControlsDisabledReason || "Server files are unavailable until the server's node is reachable again."
      : "";
  const busyReason = fileOperationBusy ? "A file operation is already running." : "";
  const fileReadActionBlockedReason = runtimeBlockedReason || busyReason;
  const fileActionBlockedReason = runtimeBlockedReason
    || (serverMutationLocked
      ? serverMutationBlockedReason
      : selectionNeedsStoppedServer
        ? "Stop the server to change server.properties."
        : busyReason || (zip.operationId ? "ZIP extraction is running. File mutations are temporarily disabled." : ""));
  const fileBreadcrumbs = useMemo(() => {
    const parts = listing.path.split("/").filter(Boolean);
    return [
      { label: "/", path: "/" },
      ...parts.map((part, index) => ({ label: part, path: `/${parts.slice(0, index + 1).join("/")}` }))
    ];
  }, [listing.path]);

  useEffect(() => {
    if (fileSelectAllRef.current) {
      fileSelectAllRef.current.indeterminate = someFilesSelected;
    }
  }, [someFilesSelected]);

  useEffect(() => {
    const controller = new AbortController();
    if (!selectedEntry) {
      setFilePreview(emptyFilePreview);
      return;
    }
    if (selectedEntry.type === "directory") {
      setFilePreview({
        path: selectedEntry.path,
        loading: false,
        data: { path: selectedEntry.path, preview: "unsupported", message: "Preview unavailable" },
        error: ""
      });
      return;
    }
    void loadFilePreview(selectedEntry, controller.signal);
    return () => controller.abort();
  }, [selectedEntry, fileScope, demoFiles]);

  function applyPostLoadSelection(nextEntries: FileEntry[], preserveSelection: boolean) {
    if (!preserveSelection) {
      setSelectedFilePaths([]);
      setFocusedFilePath("");
      setSelectionAnchorPath("");
      return;
    }
    const availablePaths = nextEntries.map((entry) => entry.path);
    const available = new Set(availablePaths);
    setSelectedFilePaths((current) => current.filter((entryPath) => available.has(entryPath)));
    setFocusedFilePath((current) => retainedFileFocus(current, availablePaths));
  }

  async function loadFiles(serverId: string, path: string, historyMode: "replace" | "push" | "back" | "forward" = "replace", preserveSelection = false) {
    if (serverId !== activeServerIdRef.current) return;
    listingRequestRef.current?.abort();
    const controller = new AbortController();
    listingRequestRef.current = controller;
    loadingPathRef.current = path;
    if (isProvisioning) {
      listingRequestRef.current = null;
      setFilesLoading(false);
      return false;
    }
    if (!can(path, "view")) {
      listingRequestRef.current = null;
      setFilesLoading(false);
      const message = "View files permission is required for this folder.";
      setFilesError(message);
      setNotice(message);
      return false;
    }
    const previousPath = shownPathRef.current;
    setFilesLoading(true);
    setFilesError("");
    setNotice("");
    try {
      const nextListing = demoMode && isDemoServerId(serverId)
        ? demoFixtures().demoListing(path, demoFiles, demoInstalledMods)
        : await api<FileListing>(`/api/servers/${serverId}/files?path=${encodeURIComponent(path)}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (activeServerIdRef.current === serverId) {
        setListing(nextListing);
        shownPathRef.current = nextListing.path;
        if (nextListing.path !== previousPath) setFileSearch("");
        setFilesLoaded(true);
        writeStoredFileLocation(serverId, nextListing.path);
        applyPostLoadSelection(nextListing.entries, preserveSelection);
        setFilesError("");
        if (historyMode === "push" && nextListing.path !== previousPath) {
          setFileBackStack((current) => [...current, previousPath].slice(-50));
          setFileForwardStack([]);
        }
      }
      return true;
    } catch (error) {
      if (controller.signal.aborted || activeServerIdRef.current !== serverId) return;
      if (error instanceof ApiError && [401, 403].includes(error.status)) {
        setListing({ path, entries: [] });
        setFilesLoaded(false);
        clearFileSelection();
        setFilePreview(emptyFilePreview);
      }
      if (handleStaleSession(error)) return false;
      const message = errorMessage(error, "Could not load server files. Check that the server path is available.");
      setFilesError(message);
      setNotice(message);
      notify("error", message);
      return false;
    } finally {
      if (listingRequestRef.current === controller) {
        listingRequestRef.current = null;
        if (activeServerIdRef.current === serverId) setFilesLoading(false);
      }
    }
  }

  async function reloadShownFolder(serverId: string, path = shownPathRef.current) {
    const stillShown = () => activeServerIdRef.current === serverId && shownPathRef.current === path
      && (!listingRequestRef.current || loadingPathRef.current === path);
    if (!stillShown()) return false;
    await loadFiles(serverId, path, "replace", true);
    return stillShown();
  }

  async function refreshFolder(serverId: string, folder: string) {
    if (publicPathContains(folder, shownPathRef.current)) await reloadShownFolder(serverId);
  }

  async function navigateFiles(path: string) {
    if (!activeServer) return;
    await loadFiles(activeServer.id, path, "push");
  }

  async function refreshCurrentFiles() {
    if (!activeServer) return;
    await loadFiles(activeServer.id, listing.path, "replace", true);
  }

  async function navigateFilesUp() {
    if (listing.path !== "/") await navigateFiles(parentPath(listing.path));
  }

  async function navigateBackFiles() {
    if (!activeServer || fileBackStack.length === 0) return;
    const target = fileBackStack[fileBackStack.length - 1];
    const currentPath = listing.path;
    const loaded = await loadFiles(activeServer.id, target, "back");
    if (loaded) {
      setFileBackStack((current) => current.slice(0, -1));
      setFileForwardStack((entries) => [currentPath, ...entries].slice(0, 50));
    }
  }

  async function navigateForwardFiles() {
    if (!activeServer || fileForwardStack.length === 0) return;
    const target = fileForwardStack[0];
    const currentPath = listing.path;
    const loaded = await loadFiles(activeServer.id, target, "forward");
    if (loaded) {
      setFileForwardStack((current) => current.slice(1));
      setFileBackStack((entries) => [...entries, currentPath].slice(-50));
    }
  }

  function activateFileEntry(entry: FileEntry) {
    if (entry.type === "directory") {
      void navigateFiles(entry.path);
      return;
    }
    if (!isEditableFile(entry)) {
      const message = unsupportedEditorMessage(entry);
      setSelectedFilePaths([entry.path]);
      setNotice(message);
      notify("warning", message);
      return;
    }
    void openFile(entry.path);
  }

  async function loadFilePreview(entry: FileEntry, signal: AbortSignal) {
    if (!activeServer) return;
    const finish = (result: Partial<FilePreviewState>) => {
      if (!signal.aborted) setFilePreview((current) => current.path === entry.path ? { ...emptyFilePreview, path: entry.path, ...result } : current);
    };
    setFilePreview({ ...emptyFilePreview, path: entry.path, loading: true });
    if (!can(entry.path, "view")) {
      finish({ error: "View files permission is required to preview this file." });
      return;
    }
    if (activeServerIsDemo) {
      finish({ data: demoFilePreview(entry, demoFiles[entry.path] ?? "") });
      return;
    }
    try {
      finish({ data: await api<FilePreview>(`/api/servers/${activeServer.id}/file/preview?path=${encodeURIComponent(entry.path)}`, { signal }) });
    } catch (error) {
      finish({ error: errorMessage(error, "Could not load a preview for this file.") });
    }
  }

  function openCreateFolderDialog() {
    if (fileMutationLocked || !canUploadToCurrentPath || fileOperationBusy) return;
    setFileActionDialog({ kind: "create", value: "", error: "" });
  }

  function openRenameDialog() {
    if (!selectedEntry || !canRenameSelectedItem) return;
    setFileActionDialog({ kind: "rename", value: selectedEntry.name, error: "", entry: selectedEntry });
  }

  function openDuplicateDialog() {
    if (!selectedEntry || !canDuplicateSelectedFile) return;
    setFileActionDialog({ kind: "duplicate", value: defaultDuplicateName(selectedEntry.name), error: "", entry: selectedEntry });
  }

  function openDeleteDialog() {
    if (!canDeleteSelectedItems) return;
    setFileActionDialog({ kind: "delete", error: "", entries: [...selectedEntries] });
  }

  function closeFileActionDialog() {
    if (!fileOperationBusy) setFileActionDialog(null);
  }

  function setFileActionDialogValue(value: string) {
    setFileActionDialog((current) => current && current.kind !== "delete" ? { ...current, value, error: "" } : current);
  }

  async function submitFileActionDialog() {
    const dialog = fileActionDialog;
    if (!dialog || fileOperationBusy) return;
    if (dialog.kind !== "delete") {
      const nameError = fileNameValidation(dialog.value);
      if (nameError) {
        setFileActionDialog({ ...dialog, error: nameError });
        return;
      }
    }
    if (dialog.kind === "create") await createFolder(dialog.value.trim());
    else if (dialog.kind === "rename") await renameFile(dialog.value.trim(), dialog.entry);
    else if (dialog.kind === "duplicate") await duplicateFile(dialog.value.trim(), dialog.entry);
    else await deleteFiles(dialog.entries);
  }

  async function runFileOperation(kind: string, failureMessage: string, operation: () => Promise<void>) {
    setFileOperationBusy(kind);
    try {
      await operation();
    } catch (error) {
      const message = errorMessage(error, failureMessage);
      if (fileActionDialog) setFileActionDialog((current) => current && { ...current, error: message });
      else notify("error", message);
    } finally {
      setFileOperationBusy("");
    }
  }

  function commitDemoFiles(files: Record<string, string>, mods = demoInstalledMods) {
    setDemoFiles(files);
    if (mods !== demoInstalledMods) setDemoInstalledMods(mods);
    setListing(demoFixtures().demoListing(listing.path, files, mods));
  }

  /** Warns and returns true when `entry` holds the file open in the editor with unsaved changes. */
  function blockedByUnsavedEditor(entry: FileEntry, action: string) {
    if (!dirty || !selectedPath || !publicPathContains(entry.path, selectedPath)) return false;
    const message = `Save or discard the open editor changes before ${action} this item.`;
    setNotice(message);
    notify("warning", message);
    setFileActionDialog((current) => current && { ...current, error: message });
    return true;
  }

  function closePreviewWithin(entry: FileEntry) {
    if (filePreview.path && publicPathContains(entry.path, filePreview.path)) setFilePreview(emptyFilePreview);
  }

  async function deleteFiles(entries: FileEntry[]) {
    if (!activeServer || !canDeleteSelectedItems) return;
    const invalidPath = entries.map((entry) => validateSafePath(entry.path)).find(Boolean);
    if (invalidPath) {
      setNotice(invalidPath);
      notify("error", invalidPath);
      setFileActionDialog((current) => current && { ...current, error: invalidPath });
      return;
    }
    setFileOperationBusy("delete");
    setNotice("");
    try {
      if (activeServerIsDemo) {
        const isDeleted = (path: string) => entries.some((entry) => publicPathContains(entry.path, path));
        commitDemoFiles(
          Object.fromEntries(Object.entries(demoFiles).filter(([path]) => !isDeleted(path))),
          demoInstalledMods.filter((mod) => !entries.some((entry) => entry.path === `/mods/${mod.filename}`))
        );
        clearDeletedFileState(entries, selectedPath, filePreview.path, resetEditorState, setFilePreview);
        setSelectedFilePaths([]);
        setFileActionDialog(null);
        notify("success", entries.length === 1 ? `Deleted ${entries[0].name}` : `Deleted ${entries.length} items`);
        return;
      }

      const failures: string[] = [];
      const deletedEntries: FileEntry[] = [];
      const deleteTargets = entries.filter((entry) => !entries.some((candidate) => (
        candidate.path !== entry.path
        && candidate.type === "directory"
        && publicPathContains(candidate.path, entry.path)
      )));
      for (const entry of deleteTargets) {
        try {
          const recursive = entry.type === "directory" ? "&recursive=true" : "";
          await api(`/api/servers/${activeServer.id}/file?path=${encodeURIComponent(entry.path)}${recursive}`, {
            method: "DELETE"
          });
          deletedEntries.push(entry);
        } catch (error) {
          failures.push(`${entry.name}: ${errorMessage(error, "Delete failed")}`);
        }
      }
      if (deletedEntries.length) {
        clearDeletedFileState(deletedEntries, selectedPath, filePreview.path, resetEditorState, setFilePreview);
        setSelectedFilePaths((current) => current.filter((path) => !deletedEntries.some((entry) => publicPathContains(entry.path, path))));
        notify("success", deletedEntries.length === 1 ? `Deleted ${deletedEntries[0].name}` : `Deleted ${deletedEntries.length} items`);
        setFileActionDialog(null);
      }
      await reloadShownFolder(activeServer.id, listing.path);
      await refreshModsAfterFilesChange();
      if (failures.length) {
        const message = `Could not delete ${failures.length} item${failures.length === 1 ? "" : "s"}: ${failures.slice(0, 3).join("; ")}${failures.length > 3 ? "; ..." : ""}`;
        setNotice(message);
        notify("error", message);
        if (!deletedEntries.length) setFileActionDialog((current) => current && { ...current, error: message });
      }
    } finally {
      setFileOperationBusy("");
    }
  }

  async function createFolder(name: string) {
    if (!activeServer || fileMutationLocked || !canUploadToCurrentPath) return;
    await runFileOperation("new-folder", "Could not create the folder.", async () => {
      const folderPath = joinPublicPath(listing.path, name);
      let folderShown = true;
      if (activeServerIsDemo) {
        commitDemoFiles({ ...demoFiles, [joinPublicPath(folderPath, ".serversentinel-folder")]: "" });
      } else {
        await api(`/api/servers/${activeServer.id}/folder`, {
          method: "POST",
          body: JSON.stringify({ path: listing.path, name })
        });
        folderShown = await reloadShownFolder(activeServer.id, listing.path);
      }
      if (folderShown) selectOnly(folderPath);
      setFileActionDialog(null);
      notify("success", `Created ${name}`);
    });
  }

  async function uploadFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !activeServer || fileOperationBusy) return;
    if (fileMutationLocked || !canUploadToCurrentPath) return;
    const nameError = fileNameValidation(file.name);
    if (nameError) {
      notify("error", nameError);
      return;
    }
    if (listing.entries.some((entry) => entry.name === file.name)) {
      notify("error", "A file or folder with that name already exists. Rename the file before uploading it.");
      return;
    }
    if (file.size > 256 * 1024 * 1024) {
      notify("error", "Upload is larger than the 256 MiB file manager limit.");
      return;
    }
    await runFileOperation("upload", "Could not upload the file.", async () => {
      const targetPath = joinPublicPath(listing.path, file.name);
      let folderShown = true;
      if (activeServerIsDemo) {
        commitDemoFiles({ ...demoFiles, [targetPath]: await file.text() });
      } else {
        const form = new FormData();
        form.append("path", listing.path);
        form.append("size", String(file.size));
        form.append("file", file, file.name);
        await api(`/api/servers/${activeServer.id}/files/upload`, {
          method: "POST",
          body: form
        });
        folderShown = await reloadShownFolder(activeServer.id, listing.path);
      }
      if (folderShown) selectOnly(targetPath);
      notify("success", `Uploaded ${file.name}`);
    });
  }

  async function downloadSelectedItems() {
    if (!activeServer || !canDownloadSelectedItems) return;
    await runFileOperation("download", "Could not download the selected items.", async () => {
      if (activeServerIsDemo) {
        const files = selectedEntries.filter((entry) => entry.type === "file");
        const content = files.length === 1
          ? demoFiles[files[0].path] ?? ""
          : files.map((entry) => `# ${entry.path}\n${demoFiles[entry.path] ?? ""}`).join("\n\n");
        const url = URL.createObjectURL(new Blob([content], { type: "application/octet-stream" }));
        downloadUrl(url, files.length === 1 ? files[0].name : "demo-selection.txt");
        URL.revokeObjectURL(url);
        return;
      }
      const intent = await api<DownloadIntent>(`/api/servers/${activeServer.id}/files/download/intent`, {
        method: "POST",
        timeoutMs: 30_000,
        body: JSON.stringify({ paths: selectedEntries.map((entry) => entry.path) })
      });
      if (intent.mode === "archive") downloadUrl(intent.url, intent.filename);
      else for (const file of intent.files) downloadUrl(file.url, file.name);
    });
  }

  async function renameFile(name: string, entry: FileEntry) {
    if (!activeServer || !canRenameSelectedItem || blockedByUnsavedEditor(entry, "renaming")) return;
    if (name === entry.name) {
      setFileActionDialog(null);
      return;
    }
    await runFileOperation("rename", "Could not rename the selected item.", async () => {
      const targetPath = joinPublicPath(parentPath(entry.path), name);
      let folderShown = true;
      if (activeServerIsDemo) {
        commitDemoFiles(moveDemoFileTree(demoFiles, entry.path, targetPath));
      } else {
        await api(`/api/servers/${activeServer.id}/file`, {
          method: "PATCH",
          body: JSON.stringify({ path: entry.path, name })
        });
        folderShown = await reloadShownFolder(activeServer.id, listing.path);
      }
      if (folderShown) selectOnly(targetPath);
      if (selectedPath && publicPathContains(entry.path, selectedPath)) {
        void openFile(selectedPath.replace(entry.path, targetPath), true);
      }
      closePreviewWithin(entry);
      setFileActionDialog(null);
      notify("success", `Renamed to ${name}`);
    });
  }

  async function moveFileEntry(entry: FileEntry, destinationPath: string) {
    if (!activeServer || !canMoveFileEntry(entry, destinationPath) || blockedByUnsavedEditor(entry, "moving")) return;
    await runFileOperation("move", `Could not move ${entry.name}.`, async () => {
      const targetPath = fileMoveTargetPath(entry, destinationPath);
      let folderShown = true;
      if (activeServerIsDemo) {
        const nextFiles = moveDemoFileTree(demoFiles, entry.path, targetPath);
        const movedMod = demoInstalledMods.find((mod) => `/mods/${mod.filename}` === entry.path);
        if (movedMod) {
          nextFiles[targetPath] = `Demo mod file: ${movedMod.displayName || movedMod.filename}`;
          commitDemoFiles(nextFiles, demoInstalledMods.filter((mod) => mod !== movedMod));
        } else commitDemoFiles(nextFiles);
      } else {
        await api(`/api/servers/${activeServer.id}/file/move`, {
          method: "POST",
          body: JSON.stringify({ path: entry.path, destinationPath })
        });
        folderShown = await reloadShownFolder(activeServer.id, listing.path);
        await refreshModsAfterFilesChange();
      }
      if (folderShown) clearFileSelection();
      if (selectedPath && publicPathContains(entry.path, selectedPath)) resetEditorState();
      closePreviewWithin(entry);
      notify("success", `Moved ${entry.name} to ${destinationPath}`);
    });
  }

  async function duplicateFile(name: string, entry: FileEntry) {
    if (!activeServer || !canDuplicateSelectedFile) return;
    await runFileOperation("duplicate", "Could not duplicate the selected file.", async () => {
      const targetPath = joinPublicPath(parentPath(entry.path), name);
      let folderShown = true;
      if (activeServerIsDemo) {
        commitDemoFiles({ ...demoFiles, [targetPath]: demoFiles[entry.path] ?? "" });
      } else {
        await api(`/api/servers/${activeServer.id}/file/duplicate`, {
          method: "POST",
          body: JSON.stringify({ path: entry.path, name })
        });
        folderShown = await reloadShownFolder(activeServer.id, listing.path);
      }
      if (folderShown) selectOnly(targetPath);
      setFileActionDialog(null);
      notify("success", `Duplicated ${entry.name}`);
    });
  }

  function clearWorkspace() {
    setFileSearch("");
    listingRequestRef.current?.abort();
    listingRequestRef.current = null;
    setListing({ path: "/", entries: [] });
    setFilesLoaded(false);
    setFilesError("");
    setFilesLoading(false);
    setSelectedFilePaths([]);
    setFocusedFilePath("");
    setSelectionAnchorPath("");
    setFileActionDialog(null);
    setFileBackStack([]);
    setFileForwardStack([]);
    setFilePreview(emptyFilePreview);
    resetEditorState();
  }

  function initializeDemoRoot(path = "/") {
    setFileSearch("");
    listingRequestRef.current?.abort();
    listingRequestRef.current = null;
    const nextListing = demoFixtures().demoListing(path, demoFiles, demoInstalledMods);
    setListing(nextListing);
    setFilesLoaded(true);
    writeStoredFileLocation(activeServer?.id ?? demoServerId, nextListing.path);
  }

  return {
    data: {
      listing,
      selectedEntries,
      selectedEntry,
      selectedZipEntry,
      selectedTotalSize,
      sortedFileEntries,
      selectionSummary,
      fileBreadcrumbs,
      filePreview,
      zipDestinationListing: zip.destination
    },
    state: {
      ...editor.state,
      filesLoading,
      filesLoaded,
      filesError,
      fileBackStack,
      fileForwardStack,
      fileOperationBusy,
      focusedFilePath,
      fileActionDialog,
      canViewCurrentFiles,
      canUploadToCurrentPath,
      canOpenSelectedFile,
      canExtractSelectedZip: zip.canExtract,
      canDownloadSelectedItems,
      canDuplicateSelectedFile,
      canRenameSelectedItem,
      canDeleteSelectedItems,
      fileActionBlockedReason,
      fileReadActionBlockedReason,
      zipDestinationLoading: zip.destinationLoading,
      zipOperationId: zip.operationId,
      selectedFilePaths,
      selectedFilePathSet,
      fileSort,
      fileSearch,
      allFilesSelected
    },
    refs: {
      fileUploadRef,
      fileSelectAllRef
    },
    actions: {
      ...editor.actions,
      loadFiles,
      refreshCurrentFiles,
      refreshFolder,
      navigateFiles,
      navigateBackFiles,
      navigateForwardFiles,
      navigateFilesUp,
      activateFileEntry,
      selectFileEntry,
      clearFileSelection,
      changeFileSearch,
      toggleSelectAllFiles,
      toggleFileSort: (id: Parameters<typeof nextFileSort>[1]) => setFileSort((current) => nextFileSort(current, id)),
      moveFileFocus,
      canDragFileEntry,
      canMoveFileEntry,
      moveFileEntry,
      openCreateFolderDialog,
      uploadFile,
      downloadSelectedItems,
      extractSelectedZipHere: zip.extractHere,
      extractSelectedZipToFolder: zip.extractToFolder,
      openZipDestinationPicker: zip.openDestinationPicker,
      loadZipDestination: zip.loadDestination,
      closeZipDestination: zip.closeDestination,
      confirmZipDestination: zip.confirmDestination,
      resumeZipOperation: zip.resume,
      openDuplicateDialog,
      openRenameDialog,
      openDeleteDialog,
      closeFileActionDialog,
      setFileActionDialogValue,
      submitFileActionDialog,
      clearWorkspace,
      initializeDemoRoot,
      setFilesError,
      setFilesLoading,
      setListing,
      setFocusedFilePath
    }
  };
}

export type FilesWorkspace = ReturnType<typeof useFilesWorkspace>;
