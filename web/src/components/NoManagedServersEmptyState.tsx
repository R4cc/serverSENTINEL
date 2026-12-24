import { Button, EmptyState } from "./UiPrimitives";

export function NoManagedServersEmptyState({
  title,
  message,
  needsNodeFirst,
  onAddNode,
  addNodeDisabled,
  addNodeDisabledReason,
  onCreateServer,
  createServerDisabled,
  createServerDisabledReason
}: {
  title: string;
  message: string;
  needsNodeFirst: boolean;
  onAddNode: () => void;
  addNodeDisabled: boolean;
  addNodeDisabledReason: string;
  onCreateServer: () => void;
  createServerDisabled: boolean;
  createServerDisabledReason: string;
}) {
  return (
    <EmptyState
      title={title}
      message={message}
      action={needsNodeFirst ? (
        <Button
          onClick={onAddNode}
          disabled={addNodeDisabled}
          title={addNodeDisabled ? addNodeDisabledReason : "Add a node to host managed servers"}
        >
          Add node
        </Button>
      ) : (
        <Button onClick={onCreateServer} disabled={createServerDisabled} title={createServerDisabled ? createServerDisabledReason : "Create a managed server"}>Create managed server</Button>
      )}
    />
  );
}
