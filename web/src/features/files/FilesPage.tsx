import "../../styles/file-manager.css";
import { Fragment, memo, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent, type MouseEvent } from "react";
import { AppIcon, FileTypeIcon } from "../../components/FileTypeIcon";
import { FileEditorModal } from "../../components/FileEditorModal";
import { InlineState } from "../../components/InlineState";
import { Banner, Button, LoadingLabel, SkeletonBlock, Surface } from "../../components/UiPrimitives";
import { ActionMenu, type ActionMenuItem } from "../../components/ActionMenu";
import { ContextMenu } from "../../components/ContextMenu";
import { DialogSurface } from "../../components/DialogSurface";
import { TableSortButton } from "../../components/TableControls";
import { SearchField } from "../../components/SearchField";
import { fileDisplayType, fileStatusLabel, isEditableFile, parentPath } from "../../utils/files";
import { formatBytes } from "../../utils/format";
import { hasFileManagerPermission } from "../../utils/permissions";
import { simpleTableAriaSort } from "../../utils/table";
import type { FileEntry, PublicUser } from "../../types";
import type { FileActionDialog, FilesWorkspace } from "./useFilesWorkspace";
import { fileContextSelectionIntent, fileEntryPointerIntent } from "./fileSelection";

type FileContextMenuState = {
  invocationId: number;
  kind: "selection" | "background";
  x: number;
  y: number;
  returnFocus: HTMLElement | null;
};

type FilesPageProps = {
  workspace: FilesWorkspace;
  activeServerIsDemo: boolean;
  permissionUser: PublicUser | null;
  isProvisioning: boolean;
  dockerOperationalLock: boolean;
  serverMutationLocked?: boolean;
  dateTimeFormatter: Intl.DateTimeFormat;
  onCopyText: (text: string) => void;
};

export function FilesPage({
  workspace,
  activeServerIsDemo,
  permissionUser,
  isProvisioning,
  dockerOperationalLock,
  serverMutationLocked = false,
  dateTimeFormatter,
  onCopyText
}: FilesPageProps) {
  const fileMutationLocked = isProvisioning || dockerOperationalLock || serverMutationLocked;
  const { data, state, refs, actions } = workspace;
  const {
    listing,
    selectedEntries,
    selectedEntry,
    selectedZipEntry,
    selectedTotalSize,
    sortedFileEntries,
    selectionSummary,
    fileBreadcrumbs,
    filePreview,
    zipDestinationListing
  } = data;
  const {
    filesLoading,
    filesLoaded,
    filesError,
    fileBackStack,
    fileForwardStack,
    fileOperationBusy,
    focusedFilePath,
    fileActionDialog,
    selectedPath,
    editorText,
    dirty,
    fileOpening,
    fileOpenFailed,
    fileReadError,
    fileSaveError,
    fileSaving,
    fileEditMode,
    fileLeaseBusy,
    fileLeaseMessage,
    discardEditorRequest,
    canViewCurrentFiles,
    canUploadToCurrentPath,
    canEditSelectedPath,
    editDisabledReason,
    canOpenSelectedFile,
    canExtractSelectedZip,
    canDownloadSelectedItems,
    canDuplicateSelectedFile,
    canRenameSelectedItem,
    canDeleteSelectedItems,
    fileActionBlockedReason,
    fileReadActionBlockedReason,
    zipDestinationLoading,
    zipOperationId,
    selectedFilePathSet,
    fileSort,
    fileSearch,
    allFilesSelected
  } = state;
  const breadcrumbRef = useRef<HTMLElement>(null);
  const phoneSelectAllRef = useRef<HTMLInputElement>(null);
  const fileTableRef = useRef<HTMLDivElement>(null);
  const rowButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const contextMenuInvocationRef = useRef(0);
  const draggedFilePathRef = useRef("");
  const dialogTriggerRef = useRef<HTMLElement | null>(null);
  const previousDialogOpenRef = useRef(false);
  // Opening a folder from the keyboard unmounts the focused row; land on the new listing instead of <body>.
  const focusListingAfterNavigationRef = useRef(false);
  const [fileContextMenu, setFileContextMenu] = useState<FileContextMenuState | null>(null);
  const [draggedFilePath, setDraggedFilePath] = useState("");
  const [fileDropTargetPath, setFileDropTargetPath] = useState("");
  const initialFilesLoading = filesLoading && !filesLoaded;
  const operationLabel = fileOperationBusy === "upload" ? "Uploading file…"
    : fileOperationBusy === "download" ? "Preparing download…"
    : fileOperationBusy === "new-folder" ? "Creating folder…"
      : fileOperationBusy === "rename" ? "Renaming item…"
        : fileOperationBusy === "move" ? "Moving item…"
        : fileOperationBusy === "duplicate" ? "Duplicating file…"
          : fileOperationBusy === "delete" ? "Deleting items…"
            : "";
  const emptyFolderVisible = filesLoaded && !filesError && sortedFileEntries.length === 0;
  const renderedFileRowCount = (initialFilesLoading ? 8 : sortedFileEntries.length + (emptyFolderVisible ? 1 : 0)) + 1;

  // The phone layout's select-all box, like the column heading's one, shows a partial selection.
  useEffect(() => {
    if (phoneSelectAllRef.current) phoneSelectAllRef.current.indeterminate = selectedEntries.length > 0 && !allFilesSelected;
  });

  useEffect(() => {
    breadcrumbRef.current?.querySelector<HTMLElement>(".active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    setFileContextMenu(null);
  }, [listing.path]);

  useEffect(() => {
    if (!focusListingAfterNavigationRef.current || filesLoading) return;
    focusListingAfterNavigationRef.current = false;
    const firstEntry = sortedFileEntries[0];
    const target = firstEntry ? rowButtonRefs.current.get(firstEntry.path) : breadcrumbRef.current?.querySelector<HTMLElement>(".active");
    target?.focus({ preventScroll: true });
  }, [listing, filesLoading]);

  function openFolderKeepingFocus(entry: FileEntry) {
    focusListingAfterNavigationRef.current = true;
    actions.activateFileEntry(entry);
  }

  useEffect(() => {
    const dialogOpen = Boolean(fileActionDialog);
    if (dialogOpen && !previousDialogOpenRef.current) dialogTriggerRef.current = document.activeElement as HTMLElement | null;
    if (!dialogOpen && previousDialogOpenRef.current) {
      if (dialogTriggerRef.current?.isConnected) dialogTriggerRef.current.focus();
      else fileTableRef.current?.focus();
    }
    previousDialogOpenRef.current = dialogOpen;
  }, [fileActionDialog]);

  function handleRowKeyDown(event: KeyboardEvent<HTMLButtonElement>, entryPath: string) {
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      const bounds = event.currentTarget.getBoundingClientRect();
      openEntryContextMenu(
        entryPath,
        Math.min(bounds.left + 48, bounds.right - 8),
        Math.min(bounds.top + 28, bounds.bottom - 4),
        event.currentTarget
      );
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const nextPath = actions.moveFileFocus(entryPath, event.key === "ArrowDown" ? 1 : -1, event.shiftKey);
      if (nextPath) requestAnimationFrame(() => rowButtonRefs.current.get(nextPath)?.focus());
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const entry = listing.entries.find((candidate) => candidate.path === entryPath);
      if (entry?.type === "directory") openFolderKeepingFocus(entry);
      else if (entry) actions.activateFileEntry(entry);
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      actions.selectFileEntry(entryPath, { toggle: true });
    }
  }

  function selectFromPointer(event: MouseEvent<HTMLElement>, path: string) {
    actions.selectFileEntry(path, {
      toggle: event.ctrlKey || event.metaKey,
      range: event.shiftKey,
      additive: event.shiftKey && (event.ctrlKey || event.metaKey)
    });
  }

  function openContextMenu(next: Omit<FileContextMenuState, "invocationId">) {
    contextMenuInvocationRef.current += 1;
    setFileContextMenu({ ...next, invocationId: contextMenuInvocationRef.current });
  }

  function applyContextMenuSelection(path?: string) {
    const intent = fileContextSelectionIntent(selectedEntries.map((entry) => entry.path), path);
    if (intent === "clear") actions.clearFileSelection();
    else if (intent === "replace" && path) actions.selectFileEntry(path);
    else if (path) actions.setFocusedFilePath(path);
  }

  function openEntryContextMenu(path: string, x: number, y: number, returnFocus: HTMLElement | null) {
    applyContextMenuSelection(path);
    openContextMenu({ kind: "selection", x, y, returnFocus });
  }

  function handleEntryContextMenu(event: MouseEvent<HTMLDivElement>, path: string) {
    event.preventDefault();
    event.stopPropagation();
    openEntryContextMenu(path, event.clientX, event.clientY, rowButtonRefs.current.get(path) ?? event.currentTarget);
  }

  function handleFileTableContextMenu(event: MouseEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (target.closest(".fileTableHead, .fileTableRow")) return;
    event.preventDefault();
    applyContextMenuSelection();
    openContextMenu({ kind: "background", x: event.clientX, y: event.clientY, returnFocus: fileTableRef.current });
  }

  function draggedEntry() {
    return listing.entries.find((entry) => entry.path === draggedFilePathRef.current);
  }

  function clearFileDrag() {
    draggedFilePathRef.current = "";
    setDraggedFilePath("");
    setFileDropTargetPath("");
  }

  function handleFileDragStart(event: DragEvent<HTMLDivElement>, entry: (typeof listing.entries)[number]) {
    if ((event.target as HTMLElement).closest("input") || !actions.canDragFileEntry(entry)) {
      event.preventDefault();
      return;
    }
    actions.selectFileEntry(entry.path);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-serversentinel-file", entry.path);
    draggedFilePathRef.current = entry.path;
    setDraggedFilePath(entry.path);
  }

  function handleFileDragOver(event: DragEvent<HTMLElement>, destinationPath: string) {
    const entry = draggedEntry();
    if (!entry || !actions.canMoveFileEntry(entry, destinationPath)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (fileDropTargetPath !== destinationPath) setFileDropTargetPath(destinationPath);
  }

  function handleFileDragLeave(event: DragEvent<HTMLElement>, destinationPath: string) {
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    if (fileDropTargetPath === destinationPath) setFileDropTargetPath("");
  }

  function handleFileDrop(event: DragEvent<HTMLElement>, destinationPath: string) {
    const entry = draggedEntry();
    if (!entry || !actions.canMoveFileEntry(entry, destinationPath)) return;
    event.preventDefault();
    clearFileDrag();
    void actions.moveFileEntry(entry, destinationPath);
  }

  const secondarySelectionActions: ActionMenuItem[] = [];
  // Three greyed-out extract items said one thing three times; when extraction is unavailable it is
  // one item, and the menu's note says why.
  if (selectedZipEntry && !canExtractSelectedZip) {
    secondarySelectionActions.push({ id: "extract-unavailable", label: "Extract…", icon: <AppIcon name="extract" />, onSelect: () => undefined, disabled: true, title: "ZIP extraction is unavailable" });
  } else if (selectedZipEntry) {
    secondarySelectionActions.push(
      { id: "extract-here", label: "Extract here", icon: <AppIcon name="extract" />, onSelect: actions.extractSelectedZipHere, disabled: !canExtractSelectedZip, title: "Extract all contents beside the ZIP, replacing files with the same name" },
      { id: "extract-folder", label: "Extract to folder", icon: <AppIcon name="extract" />, onSelect: actions.extractSelectedZipToFolder, disabled: !canExtractSelectedZip, title: `Extract to ${selectedZipEntry.name.replace(/\.zip$/i, "") || "archive"}/, replacing files with the same name` },
      { id: "extract-choose", label: "Choose extract folder", icon: <AppIcon name="folderPlus" />, onSelect: actions.openZipDestinationPicker, disabled: !canExtractSelectedZip, title: "Choose a server folder, replacing files with the same name" }
    );
  }
  if (selectedEntry?.type === "file") {
    secondarySelectionActions.push({ id: "duplicate", label: "Duplicate", icon: <AppIcon name="copy" />, onSelect: actions.openDuplicateDialog, disabled: !canDuplicateSelectedFile, title: fileActionBlockedReason || "Duplicate selected file" });
  }
  if (selectedEntry) {
    secondarySelectionActions.push({ id: "rename", label: "Rename", icon: <AppIcon name="rename" />, onSelect: actions.openRenameDialog, disabled: !canRenameSelectedItem, title: fileActionBlockedReason || "Rename selected item" });
  }
  if (selectedEntries.length > 0) {
    secondarySelectionActions.push({ id: "delete", label: "Delete", icon: <AppIcon name="trash" />, onSelect: actions.openDeleteDialog, disabled: !canDeleteSelectedItems, critical: true, title: fileActionBlockedReason || "Delete selected items" });
  }
  const expandedOverflowSelectionActions = secondarySelectionActions.filter((item) => item.id !== "duplicate" && item.id !== "rename" && item.id !== "delete");

  const selectionContextActions: ActionMenuItem[] = [];
  if (selectedEntry?.type === "directory") {
    const canOpenFolder = !isProvisioning
      && !dockerOperationalLock
      && !filesLoading
      && (activeServerIsDemo || hasFileManagerPermission(permissionUser, selectedEntry.path, "view"));
    selectionContextActions.push({
      id: "open-folder",
      label: "Open",
      icon: <AppIcon name="chevronRight" />,
      onSelect: () => openFolderKeepingFocus(selectedEntry),
      disabled: !canOpenFolder,
      title: fileReadActionBlockedReason || (canOpenFolder ? "Open folder" : "View files permission is required.")
    });
  } else if (selectedEntry?.type === "file" && isEditableFile(selectedEntry)) {
    selectionContextActions.push({
      id: "open-file",
      label: "Open",
      icon: <AppIcon name="view" />,
      onSelect: () => actions.openFile(selectedEntry.path),
      disabled: !canOpenSelectedFile,
      title: fileActionBlockedReason || "Open selected file read-only"
    });
  }
  if (selectedEntries.length > 0) {
    selectionContextActions.push({
      id: "download",
      label: "Download",
      icon: <AppIcon name="download" />,
      onSelect: actions.downloadSelectedItems,
      disabled: !canDownloadSelectedItems,
      title: fileReadActionBlockedReason || "Download selected items"
    });
  }
  const extractionActions = secondarySelectionActions.filter((item) => item.id.startsWith("extract-"));
  const mutationActions = secondarySelectionActions.filter((item) => !item.id.startsWith("extract-"));
  extractionActions.forEach((item, index) => selectionContextActions.push({
    ...item,
    separatorBefore: index === 0 && selectionContextActions.length > 0
  }));
  mutationActions.forEach((item, index) => selectionContextActions.push({
    ...item,
    separatorBefore: index === 0 && selectionContextActions.length > 0
  }));

  // A menu of greyed-out items otherwise gives no reason; the tooltips that carry it never show on touch.
  function unavailableNote(items: ActionMenuItem[]) {
    if (!items.some((item) => item.disabled)) return undefined;
    if (fileActionBlockedReason) return fileActionBlockedReason;
    if (activeServerIsDemo && items.some((item) => item.disabled && item.id.startsWith("extract-"))) return "ZIP extraction is not available on the demo server.";
    return undefined;
  }

  const backgroundContextActions: ActionMenuItem[] = [
    {
      id: "upload",
      label: "Upload file",
      icon: <AppIcon name="fileUp" />,
      onSelect: () => refs.fileUploadRef.current?.click(),
      disabled: fileMutationLocked || !canUploadToCurrentPath || Boolean(fileOperationBusy) || Boolean(zipOperationId),
      title: fileActionBlockedReason || "Upload a file to this folder"
    },
    {
      id: "new-folder",
      label: "New folder",
      icon: <AppIcon name="folderPlus" />,
      onSelect: actions.openCreateFolderDialog,
      disabled: fileMutationLocked || !canUploadToCurrentPath || Boolean(fileOperationBusy) || Boolean(zipOperationId),
      title: fileActionBlockedReason || "Create a folder here"
    }
  ];
  backgroundContextActions.push({
    id: "refresh",
    label: filesLoading ? "Refreshing" : "Refresh",
    icon: <AppIcon name="refresh" />,
    onSelect: () => void actions.refreshCurrentFiles(),
    disabled: isProvisioning || filesLoading || !canViewCurrentFiles,
    separatorBefore: backgroundContextActions.length > 0,
    title: canViewCurrentFiles ? "Reload this folder" : "View files permission is required for this folder"
  });

  const rowHandlersRef = useRef({
    handleFileDragStart,
    clearFileDrag,
    handleFileDragOver,
    handleFileDragLeave,
    handleFileDrop,
    handleEntryContextMenu,
    selectFromPointer,
    activateFileEntry: actions.activateFileEntry,
    toggleSelectEntry: (path: string) => actions.selectFileEntry(path, { toggle: true }),
    setFocusedFilePath: actions.setFocusedFilePath,
    handleRowKeyDown,
    setRowButtonRef: (path: string, node: HTMLButtonElement | null) => {
      if (node) rowButtonRefs.current.set(path, node);
      else rowButtonRefs.current.delete(path);
    }
  });
  rowHandlersRef.current = {
    handleFileDragStart,
    clearFileDrag,
    handleFileDragOver,
    handleFileDragLeave,
    handleFileDrop,
    handleEntryContextMenu,
    selectFromPointer,
    activateFileEntry: actions.activateFileEntry,
    toggleSelectEntry: (path: string) => actions.selectFileEntry(path, { toggle: true }),
    setFocusedFilePath: actions.setFocusedFilePath,
    handleRowKeyDown,
    setRowButtonRef: (path: string, node: HTMLButtonElement | null) => {
      if (node) rowButtonRefs.current.set(path, node);
      else rowButtonRefs.current.delete(path);
    }
  };
  const rowCallbacks = useMemo<FileTableRowCallbacks>(() => ({
    onDragStart: (event, entry) => rowHandlersRef.current.handleFileDragStart(event, entry),
    onDragEnd: () => rowHandlersRef.current.clearFileDrag(),
    onDragOver: (event, path) => rowHandlersRef.current.handleFileDragOver(event, path),
    onDragLeave: (event, path) => rowHandlersRef.current.handleFileDragLeave(event, path),
    onDrop: (event, path) => rowHandlersRef.current.handleFileDrop(event, path),
    onContextMenu: (event, path) => rowHandlersRef.current.handleEntryContextMenu(event, path),
    onSelectPointer: (event, path) => rowHandlersRef.current.selectFromPointer(event, path),
    onActivate: (entry) => rowHandlersRef.current.activateFileEntry(entry),
    onToggleSelect: (path) => rowHandlersRef.current.toggleSelectEntry(path),
    onFocus: (path) => rowHandlersRef.current.setFocusedFilePath(path),
    onKeyDown: (event, path) => rowHandlersRef.current.handleRowKeyDown(event, path),
    setButtonRef: (path, node) => rowHandlersRef.current.setRowButtonRef(path, node)
  }), []);
  const firstEntryPath = sortedFileEntries[0]?.path ?? "";

  return (
    <section className={`tabPage filesPage layoutWide${selectedEntries.length ? " filesPage--withInspector" : ""}`}>
      <section className="filesExplorer">
        <Surface className="filesPanel">
          <div className="fileNavBar">
            <div className="fileNavButtons uiToolbarPrimary">
              <Button variant="secondary" iconOnly className="iconOnlyButton" onClick={actions.navigateBackFiles} disabled={isProvisioning || fileBackStack.length === 0} title={fileBackStack.length === 0 ? "No previous folder" : "Back"} aria-label="Back">
                <AppIcon name="chevronLeft" />
              </Button>
              <Button variant="secondary" iconOnly className="iconOnlyButton" onClick={actions.navigateForwardFiles} disabled={isProvisioning || fileForwardStack.length === 0} title={fileForwardStack.length === 0 ? "No forward folder" : "Forward"} aria-label="Forward">
                <AppIcon name="chevronRight" />
              </Button>
              <Button variant="secondary" iconOnly className="iconOnlyButton" onClick={actions.navigateFilesUp} disabled={isProvisioning || listing.path === "/"} title={listing.path === "/" ? "Already at server root" : "Go up one folder"} aria-label="Go up one folder">
                <AppIcon name="arrowUp" />
              </Button>
              <Button variant="secondary" iconOnly className="iconOnlyButton" onClick={() => void actions.navigateFiles("/")} disabled={isProvisioning || listing.path === "/"} title={listing.path === "/" ? "Already at server root" : "Go to server root"} aria-label="Go to server root">
                <AppIcon name="home" />
              </Button>
            </div>
            <nav className="fileBreadcrumbs uiToolbarMeta" aria-label="Current folder" ref={breadcrumbRef}>
              {fileBreadcrumbs.map((crumb, index) => (
                <Fragment key={crumb.path}>
                {index > 0 && <span className="fileBreadcrumbSeparator" aria-hidden="true"><AppIcon name="chevronRight" /></span>}
                <button
                  type="button"
                  onClick={() => void actions.navigateFiles(crumb.path)}
                  className={`${crumb.path === listing.path ? "active" : ""} ${fileDropTargetPath === crumb.path ? "fileDropTarget" : ""}`.trim()}
                  aria-current={crumb.path === listing.path ? "location" : undefined}
                  title={draggedFilePath ? `Move to ${crumb.path}` : crumb.path}
                  aria-label={crumb.path === "/" ? "Server root" : undefined}
                  onDragOver={(event) => handleFileDragOver(event, crumb.path)}
                  onDragLeave={(event) => handleFileDragLeave(event, crumb.path)}
                  onDrop={(event) => handleFileDrop(event, crumb.path)}
                >
                  {crumb.path === "/" ? "Server root" : crumb.label}
                </button>
                </Fragment>
              ))}
            </nav>
            <div className="fileToolbar uiToolbarSecondary">
              <input ref={refs.fileUploadRef} className="hiddenInput" type="file" onChange={actions.uploadFile} />
              <Button variant="secondary" compact aria-label="Upload file" onClick={() => refs.fileUploadRef.current?.click()} disabled={fileMutationLocked || !canUploadToCurrentPath || Boolean(fileOperationBusy) || Boolean(zipOperationId)} title={fileActionBlockedReason || (!canUploadToCurrentPath ? "Upload files permission is required for this folder." : "Upload a file to this folder")}>
                <AppIcon name="fileUp" />
                <span className="fileToolbarLabel">Upload</span>
              </Button>
              <Button variant="secondary" compact aria-label="New folder" onClick={actions.openCreateFolderDialog} disabled={fileMutationLocked || !canUploadToCurrentPath || Boolean(fileOperationBusy) || Boolean(zipOperationId)} title={fileActionBlockedReason || (!canUploadToCurrentPath ? "Upload files permission is required for this folder." : "Create a folder here")}>
                <AppIcon name="folderPlus" />
                <span className="fileToolbarLabel">New folder</span>
              </Button>
              <Button variant="secondary" compact aria-label={filesLoading ? "Refreshing files" : "Refresh files"} onClick={() => void actions.refreshCurrentFiles()} disabled={isProvisioning || filesLoading || !canViewCurrentFiles} title={canViewCurrentFiles ? "Reload this folder" : "View files permission is required for this folder"} reserveLabel={<><AppIcon name="refresh" /><span className="fileToolbarLabel">Refreshing</span></>}>
                <AppIcon name="refresh" />
                <span className="fileToolbarLabel">{filesLoading ? "Refreshing" : "Refresh"}</span>
              </Button>
            </div>
          </div>

          <div className="fileFilterBar">
            <div className="fileFilterField">
              <SearchField label="File filter" placeholder="Filter this folder…" value={fileSearch} onChange={actions.changeFileSearch} />
            </div>
            <div className="selectionActionBar" role="group" aria-label="File selection actions">
              {/* One place reports what the list holds: the selection while there is one, otherwise the
                  folder's item count. It shares the filter's row, so it costs the list no height of its
                  own. On a phone, where that row is too narrow, it takes the place of the column
                  headings instead, bringing the select-all box and the one sortable column with it. */}
              <label className="filePhoneSelectAll" aria-label={allFilesSelected ? "Clear visible selection" : "Select all visible files"}>
                <input
                  ref={phoneSelectAllRef}
                  type="checkbox"
                  checked={allFilesSelected}
                  disabled={sortedFileEntries.length === 0}
                  onChange={actions.toggleSelectAllFiles}
                />
              </label>
              <span className="selectionSummary" role="status" aria-live="polite">
                {operationLabel || selectionSummary || (initialFilesLoading
                  ? <SkeletonBlock className="selectionSummarySkeleton" />
                  : fileSearch.trim() ? `${sortedFileEntries.length} of ${itemCount(listing.entries.length)}` : itemCount(sortedFileEntries.length))}
              </span>
              <div className="selectionActions">
                {selectedEntries.length === 0 && <span className="filePhoneSort">
                  <TableSortButton sorted={fileSort.id === "name" ? (fileSort.desc ? "desc" : "asc") : false} onClick={() => actions.toggleFileSort("name")} label="Name">Name</TableSortButton>
                </span>}
                {selectedEntries.length > 0 && <Button variant="ghost" compact iconOnly aria-label="Clear file selection" title="Clear selection" onClick={actions.clearFileSelection}><AppIcon name="x" /></Button>}
                {selectedEntry?.type === "file" && isEditableFile(selectedEntry) && <Button variant="secondary" compact aria-label="Open selected file" onClick={() => actions.openFile(selectedEntry.path)} disabled={!canOpenSelectedFile} title={fileActionBlockedReason || (!hasFileManagerPermission(permissionUser, selectedEntry.path, "view") && !activeServerIsDemo ? "View files permission is required." : "Open selected file read-only")}>
                  <AppIcon name="view" />
                  <span className="selectionActionLabel">Open</span>
                </Button>}
                {selectedEntries.length > 0 && <Button variant="secondary" compact aria-label="Download selected items" onClick={actions.downloadSelectedItems} disabled={!canDownloadSelectedItems} title={fileReadActionBlockedReason || (!selectedEntries.every((entry) => hasFileManagerPermission(permissionUser, entry.path, "download")) && !activeServerIsDemo ? "Download files permission is required for every selected item." : "Download selected items")}>
                  <AppIcon name="download" />
                  <span className="selectionActionLabel">Download</span>
                </Button>}
                {selectedEntry?.type === "file" && <Button variant="secondary" compact className="selectionActionPromoted" aria-label="Duplicate selected file" onClick={actions.openDuplicateDialog} disabled={!canDuplicateSelectedFile} title={fileActionBlockedReason || "Duplicate selected file"}>
                  <AppIcon name="copy" />
                  <span className="selectionActionLabel">Duplicate</span>
                </Button>}
                {selectedEntry && <Button variant="secondary" compact className="selectionActionPromoted" aria-label="Rename selected item" onClick={actions.openRenameDialog} disabled={!canRenameSelectedItem} title={fileActionBlockedReason || "Rename selected item"}>
                  <AppIcon name="rename" />
                  <span className="selectionActionLabel">Rename</span>
                </Button>}
                {selectedEntries.length > 0 && <Button variant="critical" compact className="selectionActionPromoted" aria-label="Delete selected items" onClick={actions.openDeleteDialog} disabled={!canDeleteSelectedItems} title={fileActionBlockedReason || "Delete selected items"}>
                  <AppIcon name="trash" />
                  <span className="selectionActionLabel">Delete</span>
                </Button>}
                {expandedOverflowSelectionActions.length > 0 && <ActionMenu
                  label="More file actions"
                  className="selectionActionMenu selectionActionMenu--expanded"
                  items={expandedOverflowSelectionActions}
                  note={unavailableNote(expandedOverflowSelectionActions)}
                  portal
                  trigger={<AppIcon name="moreHorizontal" />}
                />}
                {secondarySelectionActions.length > 0 && <ActionMenu
                  label="More file actions"
                  className="selectionActionMenu selectionActionMenu--compact"
                  items={secondarySelectionActions}
                  note={unavailableNote(secondarySelectionActions)}
                  portal
                  trigger={<AppIcon name="moreHorizontal" />}
                />}
              </div>
            </div>
          </div>

          <section className="fileListSurface" aria-label="File list">
          {filesError && (
            <InlineState
              tone="error"
              title="Could not load this folder"
              message={`${filesError} Check that the server files are available, then retry.`}
              actionLabel="Retry"
              onAction={() => void actions.refreshCurrentFiles()}
              busy={filesLoading}
            />
          )}

          {initialFilesLoading && <LoadingLabel>Loading files in {listing.path}</LoadingLabel>}
          <div className="fileTable" role="table" aria-label="Server files" aria-busy={filesLoading || Boolean(fileOperationBusy)} aria-rowcount={renderedFileRowCount} ref={fileTableRef} tabIndex={-1} onContextMenu={handleFileTableContextMenu}>
            <div className="fileTableHead uiTableHeader" role="row">
              <label className="fileCheckboxCell fileSelectAllCell" role="columnheader" aria-label={allFilesSelected ? "Clear visible selection" : "Select all visible files"}>
                <input
                  ref={refs.fileSelectAllRef}
                  type="checkbox"
                  checked={allFilesSelected}
                  disabled={sortedFileEntries.length === 0}
                  onChange={actions.toggleSelectAllFiles}
                />
              </label>
              {([
                ["name", "Name"],
                ["modifiedAt", "Date modified"],
                ["type", "Type"],
                ["size", "Size"]
              ] as const).map(([id, label]) => (
                <span
                  className={`fileColumnHeader fileColumnHeader--${id}`}
                  key={id}
                  role="columnheader"
                  aria-sort={simpleTableAriaSort(fileSort, id)}
                >
                  <TableSortButton
                    sorted={fileSort.id === id ? (fileSort.desc ? "desc" : "asc") : false}
                    onClick={() => actions.toggleFileSort(id)}
                    label={label}
                  >
                    {label}
                  </TableSortButton>
                </span>
              ))}
            </div>
            {initialFilesLoading && Array.from({ length: 8 }, (_, index) => <FileTableSkeletonRow key={index} />)}
            {emptyFolderVisible && (
              <div className="fileTableState" role="row">
                <div role="cell">
                  <InlineState tone="empty" title={listing.entries.length > 0 ? "No matching files" : "This folder is empty"}
                    message={listing.entries.length > 0 ? "Try a different name or clear the filter to see everything in this folder." : "There are no files or folders here yet. Upload a file or create a folder to add content."}
                    actionLabel={fileSearch ? "Clear filter" : undefined} onAction={fileSearch ? () => actions.changeFileSearch("") : undefined} />
                </div>
              </div>
            )}
            {sortedFileEntries.map((entry) => {
              // Set membership, not a scan of the selection: selecting everything in a large folder
              // otherwise made drawing the table quadratic in the number of rows.
              const selected = selectedFilePathSet.has(entry.path);
              const focusable = focusedFilePath === entry.path || (!focusedFilePath && firstEntryPath === entry.path);
              return (
                <FileTableRow
                  key={entry.path}
                  entry={entry}
                  selected={selected}
                  dragging={draggedFilePath === entry.path}
                  dropTarget={entry.type === "directory" && fileDropTargetPath === entry.path}
                  draggable={actions.canDragFileEntry(entry)}
                  focusable={focusable}
                  dateTimeFormatter={dateTimeFormatter}
                  callbacks={rowCallbacks}
                />
              );
            })}
          </div>
          </section>
        </Surface>
      </section>

      {selectedEntries.length > 0 && <Surface as="aside" className={`fileDetailsPanel${selectedEntries.length > 1 ? " fileDetailsPanel--multiple" : ""}`}>
        {selectedEntries.length > 1 && (
          <div className="fileDetailsContent">
            <h2>{selectedEntries.length} items selected</h2>
            <dl>
              {selectedEntries.some((entry) => entry.type === "directory") && <div><dt>Folders</dt><dd>{selectedEntries.filter((entry) => entry.type === "directory").length}</dd></div>}
              {selectedEntries.some((entry) => entry.type === "file") && <div><dt>Files</dt><dd>{selectedEntries.filter((entry) => entry.type === "file").length}</dd></div>}
              {selectedEntries.some((entry) => entry.type === "file") && <div><dt>File size</dt><dd>{formatBytes(selectedTotalSize)}{selectedEntries.some((entry) => entry.type === "directory") ? " plus folders" : ""}</dd></div>}
            </dl>
            <ul className="fileDetailsSelection" aria-label="Selected items">
              {selectedEntries.slice(0, 8).map((entry) => (
                <li key={entry.path} title={entry.path}>
                  <FileTypeIcon entry={entry} />
                  <span className="fileDetailsSelectionName">{entry.name}</span>
                  <small>{entry.type === "file" ? formatBytes(entry.size) : "Folder"}</small>
                </li>
              ))}
              {selectedEntries.length > 8 && <li className="fileDetailsSelectionMore">and {selectedEntries.length - 8} more</li>}
            </ul>
            <div className="fileDetailsActions">
              <Button variant="secondary" compact onClick={actions.downloadSelectedItems} disabled={!canDownloadSelectedItems} title={fileReadActionBlockedReason || "Download selected items"}><AppIcon name="download" />Download</Button>
              <Button variant="critical" compact onClick={actions.openDeleteDialog} disabled={!canDeleteSelectedItems} title={fileActionBlockedReason || "Delete selected items"}><AppIcon name="trash" />Delete</Button>
            </div>
          </div>
        )}
        {selectedEntry && (
          <div className="fileDetailsContent">
            <div className="fileDetailsTitle">
              <FileTypeIcon entry={selectedEntry} />
              <div>
                <h2 title={selectedEntry.name}>{selectedEntry.name}</h2>
                <span>{fileDisplayType(selectedEntry)}</span>
              </div>
            </div>
            <dl>
              <div><dt>Location</dt><dd title={selectedEntry.path}>{selectedEntry.path}</dd></div>
              <div><dt>Type</dt><dd>{fileDisplayType(selectedEntry)}</dd></div>
              <div><dt>Size</dt><dd>{selectedEntry.type === "file" ? formatBytes(selectedEntry.size) : "—"}</dd></div>
              <div><dt>Modified</dt><dd>{dateTimeFormatter.format(new Date(selectedEntry.modifiedAt))}</dd></div>
              {selectedEntry.permissions && <div><dt>Permissions</dt><dd>{selectedEntry.permissions}</dd></div>}
              {selectedEntry.owner && <div><dt>Owner</dt><dd>{selectedEntry.owner}</dd></div>}
              {/* "OK" is every ordinary file; the row is only worth a line when something is off. */}
              {fileStatusLabel(selectedEntry) !== "OK" && <div><dt>Status</dt><dd>{fileStatusLabel(selectedEntry)}</dd></div>}
            </dl>
            {selectedEntry.type === "file" && <section className="filePreviewPanel">
              <h3>Preview</h3>
              {(filePreview.loading || filePreview.path !== selectedEntry.path) && <FilePreviewSkeleton />}
              {filePreview.path === selectedEntry.path && filePreview.error && <InlineState tone="error" title="Preview is unavailable" message={`${filePreview.error} You can still download or edit supported text files from the toolbar.`} />}
              {filePreview.path === selectedEntry.path && !filePreview.loading && !filePreview.error && filePreview.data?.preview === "text" && (
                <pre>
                  {(filePreview.data.content ?? "").split(/\r?\n/).slice(0, 80).map((line, index) => (
                    <span key={`${index}-${line.slice(0, 8)}`}><b>{index + 1}</b>{line || " "}</span>
                  ))}
                </pre>
              )}
              {filePreview.path === selectedEntry.path && !filePreview.loading && !filePreview.error && filePreview.data?.preview !== "text" && (
                <div className="previewUnavailable">
                  <FileTypeIcon entry={selectedEntry} />
                  <strong>Preview unavailable</strong>
                  <span>{previewUnavailableMessage(filePreview.data?.message)}</span>
                  {canDownloadSelectedItems && <Button variant="secondary" compact onClick={actions.downloadSelectedItems}><AppIcon name="download" />Download</Button>}
                </div>
              )}
            </section>}
          </div>
        )}
      </Surface>}

      {fileContextMenu && (
        <ContextMenu
          key={fileContextMenu.invocationId}
          label={fileContextMenu.kind === "selection" ? "File actions" : "Folder actions"}
          items={fileContextMenu.kind === "selection" ? selectionContextActions : backgroundContextActions}
          note={unavailableNote(fileContextMenu.kind === "selection" ? selectionContextActions : backgroundContextActions)}
          x={fileContextMenu.x}
          y={fileContextMenu.y}
          returnFocus={fileContextMenu.returnFocus}
          onClose={() => setFileContextMenu(null)}
        />
      )}

      {fileActionDialog && (
        <FileActionModal
          dialog={fileActionDialog}
          location={listing.path}
          busy={Boolean(fileOperationBusy)}
          onValueChange={actions.setFileActionDialogValue}
          onCancel={actions.closeFileActionDialog}
          onSubmit={actions.submitFileActionDialog}
        />
      )}

      {zipDestinationListing && (
        <DialogSurface backdrop className="modalPanel zipDestinationModal" labelledBy="zip-destination-title" onClose={() => actions.setZipDestinationListing(null)}>
          <header className="modalHeader">
            <div><h2 id="zip-destination-title">Choose extraction folder</h2><p>Extract into {zipDestinationListing.path}</p></div>
            <Button iconOnly variant="secondary" onClick={() => actions.setZipDestinationListing(null)} aria-label="Close destination picker"><AppIcon name="x" /></Button>
          </header>
          <div className="modalBody zipDestinationBody">
            <div className="zipDestinationPath">{zipDestinationListing.path}</div>
            {zipDestinationListing.path !== "/" && <button type="button" className="zipFolderChoice" onClick={() => actions.loadZipDestination(zipDestinationListing.path.split("/").slice(0, -1).join("/") || "/")}><AppIcon name="arrowUp" /> Parent folder</button>}
            {zipDestinationLoading && <LoadingLabel>Loading extraction folders</LoadingLabel>}
            {zipDestinationLoading && Array.from({ length: 4 }, (_, index) => <div className="zipFolderChoice zipFolderSkeleton" key={index} aria-hidden="true"><SkeletonBlock className="uiSkeleton--icon" /><SkeletonBlock className="uiSkeleton--text" /></div>)}
            {zipDestinationListing.entries.filter((entry) => entry.type === "directory").map((entry) => (
              <button type="button" className="zipFolderChoice" key={entry.path} onClick={() => actions.loadZipDestination(entry.path)}><FileTypeIcon entry={entry} /> {entry.name}</button>
            ))}
            {!zipDestinationLoading && !zipDestinationListing.entries.some((entry) => entry.type === "directory") && <p className="muted">This folder has no subfolders.</p>}
          </div>
          <footer className="modalFooter">
            <Button variant="secondary" onClick={() => actions.setZipDestinationListing(null)}>Cancel</Button>
            <Button onClick={actions.confirmZipDestination} disabled={zipDestinationLoading}>{zipDestinationLoading ? "Loading" : "Extract here"}</Button>
          </footer>
        </DialogSurface>
      )}

      <FileEditorModal
        selectedPath={selectedPath}
        editorText={editorText}
        dirty={dirty}
        fileOpening={fileOpening}
        fileOpenFailed={fileOpenFailed}
        fileReadError={fileReadError}
        fileSaveError={fileSaveError}
        fileSaving={fileSaving}
        editing={fileEditMode}
        editBusy={fileLeaseBusy}
        editMessage={fileLeaseMessage}
        editDisabled={fileMutationLocked || !canEditSelectedPath || !selectedPath || fileOpenFailed}
        editDisabledReason={editDisabledReason}
        editorDisabled={!fileEditMode || fileMutationLocked || !canEditSelectedPath || !selectedPath || fileOpenFailed}
        saveDisabled={!fileEditMode || fileSaving || fileMutationLocked || !canEditSelectedPath || !selectedPath || !dirty || fileOpening || fileOpenFailed}
        discardRequestOpen={Boolean(discardEditorRequest)}
        onTextChange={(nextText) => {
          actions.setEditorText(nextText);
        }}
        onRequestClose={actions.requestCloseEditor}
        onCancel={actions.cancelFileEdit}
        onSave={actions.saveFile}
        onCopy={() => onCopyText(editorText)}
        onEnterEdit={actions.enterFileEditMode}
        onRetryOpen={() => {
          if (selectedPath) void actions.openFile(selectedPath, true);
        }}
        onKeepEditing={() => actions.setDiscardEditorRequest(null)}
        onDiscardChanges={actions.discardEditorChanges}
      />
    </section>
  );
}

/** A folder for a sentence: "the server root" rather than a bare "/" before a full stop. */
function folderName(path: string) {
  return path === "/" ? "the server root" : <code>{path}</code>;
}

type FileTableRowCallbacks = {
  onDragStart: (event: DragEvent<HTMLDivElement>, entry: FileEntry) => void;
  onDragEnd: () => void;
  onDragOver: (event: DragEvent<HTMLElement>, destinationPath: string) => void;
  onDragLeave: (event: DragEvent<HTMLElement>, destinationPath: string) => void;
  onDrop: (event: DragEvent<HTMLElement>, destinationPath: string) => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>, path: string) => void;
  onSelectPointer: (event: MouseEvent<HTMLElement>, path: string) => void;
  onActivate: (entry: FileEntry) => void;
  onToggleSelect: (path: string) => void;
  onFocus: (path: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, path: string) => void;
  setButtonRef: (path: string, node: HTMLButtonElement | null) => void;
};

/**
 * Memoized row so selecting a file, loading its preview, or updating drag targets in a large
 * folder only re-renders the rows whose own state actually changed.
 */
const FileTableRow = memo(function FileTableRow({
  entry,
  selected,
  dragging,
  dropTarget,
  draggable,
  focusable,
  dateTimeFormatter,
  callbacks
}: {
  entry: FileEntry;
  selected: boolean;
  dragging: boolean;
  dropTarget: boolean;
  draggable: boolean;
  focusable: boolean;
  dateTimeFormatter: Intl.DateTimeFormat;
  callbacks: FileTableRowCallbacks;
}) {
  const displayType = fileDisplayType(entry);
  const formattedSize = entry.type === "file" ? formatBytes(entry.size) : "—";
  const formattedDate = useMemo(() => dateTimeFormatter.format(new Date(entry.modifiedAt)), [dateTimeFormatter, entry.modifiedAt]);

  return (
    <div
      className={`fileTableRow uiTableRow ${selected ? "selected" : ""} ${dragging ? "fileDragging" : ""} ${dropTarget ? "fileDropTarget" : ""}`.trim()}
      role="row"
      aria-selected={selected}
      draggable={draggable}
      onDragStart={(event) => callbacks.onDragStart(event, entry)}
      onDragEnd={callbacks.onDragEnd}
      onDragOver={entry.type === "directory" ? (event) => callbacks.onDragOver(event, entry.path) : undefined}
      onDragLeave={entry.type === "directory" ? (event) => callbacks.onDragLeave(event, entry.path) : undefined}
      onDrop={entry.type === "directory" ? (event) => callbacks.onDrop(event, entry.path) : undefined}
      onContextMenu={(event) => callbacks.onContextMenu(event, entry.path)}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest(".fileCheckboxCell")) return;
        if (fileEntryPointerIntent("click").select) callbacks.onSelectPointer(event, entry.path);
      }}
      onDoubleClick={(event) => {
        if ((event.target as HTMLElement).closest(".fileCheckboxCell")) return;
        if (fileEntryPointerIntent("double-click").activate) callbacks.onActivate(entry);
      }}
    >
      <label className="fileCheckboxCell" role="cell" aria-label={`Select ${entry.name}`}>
        <input
          type="checkbox"
          checked={selected}
          onChange={() => callbacks.onToggleSelect(entry.path)}
        />
      </label>
      <button
        type="button"
        role="rowheader"
        aria-label={entry.name}
        aria-description={`${displayType}${entry.type === "file" ? `, ${formattedSize}` : ""}`}
        className="fileNameCell"
        ref={(node) => callbacks.setButtonRef(entry.path, node)}
        tabIndex={focusable ? 0 : -1}
        onFocus={() => callbacks.onFocus(entry.path)}
        onClick={(event) => {
          event.stopPropagation();
          callbacks.onSelectPointer(event, entry.path);
        }}
        onKeyDown={(event) => callbacks.onKeyDown(event, entry.path)}
        title={`${entry.path} — Double-click or press Enter to open`}
      >
        <FileTypeIcon entry={entry} />
        <span className="fileNameText"><span>{entry.name}</span><small className="fileCompactMetadata">{displayType}{entry.type === "file" ? ` · ${formattedSize}` : ""}</small></span>
      </button>
      <span className="fileModifiedCell" role="cell">{formattedDate}</span>
      <span className="fileTypeCell" role="cell">{displayType}</span>
      <span className="fileSizeCell" role="cell">{formattedSize}</span>
    </div>
  );
});

function itemCount(count: number) {
  return `${count} ${count === 1 ? "item" : "items"}`;
}

/** The services answer an unsupported or binary file with the heading's own words, so those get a reason instead. */
function previewUnavailableMessage(message?: string) {
  return message && message !== "Preview unavailable" ? message : "Only text files can be previewed here.";
}

function FileTableSkeletonRow() {
  return (
    <div className="fileTableRow fileTableSkeletonRow" role="row" aria-hidden="true">
      <span className="fileCheckboxCell"><SkeletonBlock className="fileCheckboxSkeleton" /></span>
      <div className="fileNameCell"><SkeletonBlock className="uiSkeleton--icon" /><SkeletonBlock className="fileNameSkeleton" /></div>
      <span className="fileModifiedCell"><SkeletonBlock className="uiSkeleton--text" /></span>
      <span className="fileTypeCell"><SkeletonBlock className="uiSkeleton--text" /></span>
      <span className="fileSizeCell"><SkeletonBlock className="fileSizeSkeleton" /></span>
    </div>
  );
}

function FilePreviewSkeleton() {
  return (
    <div className="filePreviewSkeleton" aria-busy="true">
      <LoadingLabel>Loading file preview</LoadingLabel>
      {Array.from({ length: 10 }, (_, index) => (
        <SkeletonBlock key={index} className="filePreviewLineSkeleton" style={{ width: `${58 + (index * 17) % 38}%` }} />
      ))}
    </div>
  );
}

export function FileActionModal({
  dialog,
  location = "/",
  busy,
  onValueChange,
  onCancel,
  onSubmit
}: {
  dialog: FileActionDialog;
  /** The folder a new folder is created in. */
  location?: string;
  busy: boolean;
  onValueChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const title = dialog.kind === "create" ? "Create a new folder"
    : dialog.kind === "rename" ? `Rename ${dialog.entry.name}`
      : dialog.kind === "duplicate" ? `Duplicate ${dialog.entry.name}`
        : dialog.entries.length === 1 ? `Delete ${dialog.entries[0].name}?` : `Delete ${dialog.entries.length} items?`;
  const submitLabel = dialog.kind === "create" ? "Create folder"
    : dialog.kind === "rename" ? "Rename"
      : dialog.kind === "duplicate" ? "Duplicate"
        : dialog.entries.length === 1 ? "Delete item" : `Delete ${dialog.entries.length} items`;
  const busyLabel = dialog.kind === "create" ? "Creating…"
    : dialog.kind === "rename" ? "Renaming…"
      : dialog.kind === "duplicate" ? "Duplicating…"
        : "Deleting…";

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    onSubmit();
  }

  const nameInputRef = useRef<HTMLInputElement>(null);
  const namedEntryType = dialog.kind === "rename" || dialog.kind === "duplicate" ? dialog.entry.type : null;

  // Runs when the dialog opens, after it has focused the field. Selecting the name up to its
  // extension is what a desktop file manager does, since a rename most often keeps the extension.
  // Later keystrokes change only the value, so they never reselect it.
  useEffect(() => {
    const input = nameInputRef.current;
    if (!input || !namedEntryType) return;
    const extension = namedEntryType === "file" ? input.value.lastIndexOf(".") : -1;
    input.setSelectionRange(0, extension > 0 ? extension : input.value.length);
  }, [dialog.kind, namedEntryType]);

  const error = dialog.error;
  const namedEntryFolder = dialog.kind === "rename" || dialog.kind === "duplicate" ? parentPath(dialog.entry.path) || "/" : "";

  // A name is checked when the dialog is submitted, as every form dialog here does, and the field
  // takes focus back so the message and the fix are in the same place.
  useEffect(() => {
    if (error && dialog.kind !== "delete") nameInputRef.current?.focus();
  }, [error, dialog.kind]);
  const folders = dialog.kind === "delete" ? dialog.entries.filter((entry) => entry.type === "directory").length : 0;
  const files = dialog.kind === "delete" ? dialog.entries.length - folders : 0;

  return (
    <DialogSurface backdrop="fileActionBackdrop" dismissible={!busy} className="modalPanel fileActionModal" labelledBy="file-action-title" describedBy="file-action-description" onClose={onCancel} initialFocusRef={dialog.kind === "delete" ? undefined : nameInputRef}>
      <form onSubmit={handleSubmit}>
        <header className="modalHeader">
          <div>
            <h2 id="file-action-title">{title}</h2>
            <p id="file-action-description">
              {dialog.kind === "create" ? <>The folder is created in {folderName(location)}.</>
                : dialog.kind === "rename" ? <>It stays in {folderName(namedEntryFolder)}.</>
                  : dialog.kind === "duplicate" ? <>The copy is created beside it in {folderName(namedEntryFolder)}.</>
                    : "Review the affected items before continuing."}
            </p>
          </div>
          <Button iconOnly variant="secondary" onClick={onCancel} disabled={busy} aria-label="Close file action dialog"><AppIcon name="x" /></Button>
        </header>
        <div className="modalBody fileActionBody">
          {dialog.kind !== "delete" ? (
            <label className="fileNameField">
              <span>{dialog.kind === "create" ? "Folder name" : "Name"}</span>
              <input ref={nameInputRef} value={dialog.value} onChange={(event) => onValueChange(event.target.value)} disabled={busy} aria-invalid={Boolean(error)} aria-describedby={error ? "file-action-error" : undefined} />
              {error && <small id="file-action-error" className="fileNameError" role="alert">{error}</small>}
            </label>
          ) : (
            <>
              <div className="deleteSummary" aria-label="Items to delete">
                <p className="deleteSummaryCounts">
                  {files > 0 && <span><strong>{files}</strong> {files === 1 ? "file" : "files"}</span>}
                  {files > 0 && folders > 0 && " · "}
                  {folders > 0 && <span><strong>{folders}</strong> {folders === 1 ? "folder" : "folders"}</span>}
                </p>
                <ul className="deletePathList">
                  {dialog.entries.slice(0, 6).map((entry) => <li key={entry.path}>{entry.path}</li>)}
                  {dialog.entries.length > 6 && <li>…and {dialog.entries.length - 6} more</li>}
                </ul>
              </div>
              <Banner tone="error" compact title={folders > 0 ? "Selected folders and everything inside them will be deleted. This cannot be undone." : "This cannot be undone."} />
            </>
          )}
          {error && dialog.kind === "delete" && <Banner tone="error" compact id="file-action-error" title="Could not complete this action" message={error} />}
        </div>
        <footer className="modalFooter">
          <Button variant="secondary" onClick={onCancel} disabled={busy}>Cancel</Button>
          <Button variant={dialog.kind === "delete" ? "critical" : "primary"} type="submit" disabled={busy} reserveLabel={busyLabel}>{busy ? busyLabel : submitLabel}</Button>
        </footer>
      </form>
    </DialogSurface>
  );
}
