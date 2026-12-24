import "../../styles/export-import.css";
import { useId } from "react";
import { AppIcon } from "../../components/FileTypeIcon";
import { Banner, Button, FormField, HelpTooltip } from "../../components/UiPrimitives";
import { DialogSurface } from "../../components/DialogSurface";
import { formatBytes } from "../../utils/format";
import type { ContextNode } from "../../types";
import type { ExportWorkspace } from "./useExportWorkspace";

export function ImportModal({
  workspace,
  nodes,
  onImported
}: {
  workspace: ExportWorkspace;
  nodes: ContextNode[];
  onImported: () => void | Promise<void>;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const fileId = useId();
  const nodeId = useId();
  const validation = workspace.importValidation;
  // The panel writes imported files to its own servers directory, so a remote node is never a valid
  // destination; offering one would only fail after the whole archive was uploaded.
  const importNodes = nodes.filter((node) => node.isInternal);
  const canApply = Boolean(validation?.valid) && !workspace.importBusy;
  const portConflicts = validation?.warnings.filter((warning) => warning.code === "conflicting_port") ?? [];
  const otherWarnings = validation?.warnings.filter((warning) => warning.code !== "conflicting_port") ?? [];

  return (
    <DialogSurface
      backdrop
      className="modalPanel exportModalPanel"
      labelledBy={titleId}
      describedBy={descriptionId}
      onClose={workspace.closeImport}
      dismissible={!workspace.importBusy}
    >
      <header className="modalHeader">
        <h2 id={titleId}>Import servers</h2>
        <Button
          variant="secondary"
          iconOnly
          className="iconButton modalCloseButton"
          onClick={workspace.closeImport}
          disabled={workspace.importBusy}
          aria-label="Close import dialog"
          title="Close dialog"
        >
          <AppIcon name="x" />
        </Button>
      </header>

      <div className="modalBody exportModalBody">
        <p id={descriptionId} className="uiFormFieldDescription">
          Every server in the archive is created as a new server; nothing existing is overwritten.
        </p>

        <FormField label="Export archive" htmlFor={fileId} required>
          <input
            id={fileId}
            type="file"
            accept=".zip,application/zip"
            disabled={workspace.importBusy || importNodes.length === 0}
            onChange={(event) => {
              const file = event.target.files?.[0] ?? null;
              workspace.setImportFile(file);
              if (file) void workspace.uploadAndValidate(file, workspace.importTargetNodeId);
            }}
          />
        </FormField>

        <FormField
          label="Target node"
          htmlFor={nodeId}
          help={<HelpTooltip label="import target node">Imports are restored onto the panel's own node. Move the server afterwards if needed.</HelpTooltip>}
        >
          <select
            id={nodeId}
            value={workspace.importTargetNodeId}
            disabled={workspace.importBusy || importNodes.length <= 1}
            onChange={(event) => {
              workspace.setImportTargetNodeId(event.target.value);
              if (workspace.importFile) void workspace.uploadAndValidate(workspace.importFile, event.target.value);
            }}
          >
            {importNodes.map((node) => (
              <option key={node.id} value={node.id}>{node.name}</option>
            ))}
          </select>
        </FormField>
        {importNodes.length === 0 && <Banner tone="warning" title="No local node available" message="Imports are restored onto the panel's own node, which is not available right now." />}

        {workspace.importTask && (
          <div className="exportProgress" role="status">
            <progress aria-label="Import progress" value={workspace.importProgress} max={100} />
            <span>{workspace.importTask}</span>
          </div>
        )}

        {validation && (
          <div className="importPlan">
            <h3>This archive contains</h3>
            <ul>
              {validation.plan.servers.map((server) => (
                <li key={server.newId}>
                  <strong>{server.displayName}</strong>
                  <span>
                    {server.fileCount} {server.fileCount === 1 ? "file" : "files"} · {formatBytes(server.totalBytes)}
                    {server.lockfileCount > 0 && ` · ${server.lockfileCount} mod or plugin ${server.lockfileCount === 1 ? "re-download" : "re-downloads"}`}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {validation?.issues.length ? (
          <Banner
            tone="error"
            title="This archive cannot be imported yet"
            message={validation.issues.map((issue) => issue.message).join(" ")}
          />
        ) : null}

        {portConflicts.length ? (
          <Banner
            tone="warning"
            title="Imported servers will need a port change"
            message={`${portConflicts.map((warning) => warning.message).join(" ")} The files will still import now. Affected servers appear with an Unresolved port conflict status and cannot start until you change the port in Properties.`}
          />
        ) : null}

        {otherWarnings.length ? (
          <Banner
            tone="info"
            title="Before you import"
            message={otherWarnings.map((warning) => warning.message).join(" ")}
          />
        ) : null}

        {workspace.importError && (
          <Banner
            tone="error"
            title="Import failed"
            message={workspace.importError}
            // A failed import releases its upload; the selected file can be sent again without
            // re-picking it (re-picking the same file does not fire a change event).
            action={workspace.importFile && !validation && !workspace.importBusy
              ? <Button variant="secondary" compact onClick={() => workspace.importFile && void workspace.uploadAndValidate(workspace.importFile, workspace.importTargetNodeId)}>Retry upload</Button>
              : undefined}
          />
        )}
      </div>

      <footer className="modalFooter">
        <Button variant="secondary" onClick={workspace.closeImport} disabled={workspace.importBusy}>Cancel</Button>
        <Button
          variant="primary"
          onClick={() => void workspace.runImport(onImported)}
          disabled={!canApply}
          title={workspace.importBusy
            ? "Import is still running."
            : validation ? validation.valid ? undefined : "Fix the archive issues listed above before importing." : "Choose an export archive first."}
        >
          {workspace.importBusy ? "Importing…" : portConflicts.length ? "Import with unresolved issue" : "Import"}
        </Button>
      </footer>
    </DialogSurface>
  );
}
