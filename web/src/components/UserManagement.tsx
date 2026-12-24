import { ChangeEvent, FormEvent, useEffect, useId, useMemo, useState } from 'react';
import type { PermissionKey, PublicUser, RolePreset } from '../types';
import { AppIcon } from './FileTypeIcon';
import { Banner, Button, EmptyState, FormField, HelpTooltip, LoadingLabel, SkeletonBlock, StatusBadge } from './UiPrimitives';
import { DialogSurface } from './DialogSurface';
import { ActionMenu } from './ActionMenu';
import { SearchField } from "./SearchField";
import { TableSortButton } from './TableControls';
import {
  PERMISSION_DEPENDENCIES,
  PERMISSION_GROUPS,
  dependentPermissions,
  displayedRolePreset,
  expandPermissions,
  inferRolePreset,
  isPermissionKey,
  permissionsForPreset,
  rolePresetLabel,
  userPermissions
} from '../utils/permissions';
import { usernameInputPattern } from '../utils/inputPatterns';
import { nextTableSort, simpleTableAriaSort, type SimpleTableSort } from '../utils/table';

type UserSortColumn = "username" | "role";

const userTextCollator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const userIdCollator = new Intl.Collator();

export function UserManagement({
  users,
  currentUserId,
  editingUser,
  canManageUsers = true,
  onOpenEdit,
  onCloseModal,
  onCreate,
  onUpdate,
  onResetPassword,
  onDelete,
  busy = false,
  loading = false,
  loadFailed = false
}: {
  users: PublicUser[];
  currentUserId?: string;
  editingUser: "create" | PublicUser | null;
  busy?: boolean;
  loading?: boolean;
  /** The list request failed: an empty list is unknown, not "no users", so the empty row is withheld. */
  loadFailed?: boolean;
  canManageUsers?: boolean;
  onOpenEdit: (user: PublicUser) => void;
  onCloseModal: () => void;
  onCreate: (event: FormEvent<HTMLFormElement>) => void;
  onUpdate: (event: FormEvent<HTMLFormElement>, user: PublicUser) => void;
  onResetPassword: (event: FormEvent<HTMLFormElement>, user: PublicUser) => Promise<boolean>;
  onDelete: (user: PublicUser) => void;
}) {
  const [query, setQuery] = useState("");
  const modalUser = editingUser && editingUser !== "create" ? editingUser : null;
  const [passwordUser, setPasswordUser] = useState<PublicUser | null>(null);
  const [sort, setSort] = useState<SimpleTableSort<UserSortColumn>>({ id: "username", desc: false });
  const initialLoading = loading && users.length === 0;
  const sortedUsers = useMemo(() => {
    const keyed = users.map((user) => {
      const preset = displayedRolePreset(user);
      const roleLabel = rolePresetLabel(preset);
      return { user, preset, roleLabel };
    });
    keyed.sort((left, right) => {
      const leftValue = sort.id === "username" ? left.user.username : left.roleLabel;
      const rightValue = sort.id === "username" ? right.user.username : right.roleLabel;
      const comparison = userTextCollator.compare(leftValue, rightValue)
        || userTextCollator.compare(left.user.username, right.user.username)
        || userIdCollator.compare(left.user.id, right.user.id);
      return sort.desc ? -comparison : comparison;
    });
    return keyed;
  }, [sort, users]);

  const visibleUsers = useMemo(() => {
    const search = query.trim().toLocaleLowerCase();
    if (!search) return sortedUsers;
    return sortedUsers.filter(({ user, roleLabel }) => `${user.username} ${roleLabel}`.toLocaleLowerCase().includes(search));
  }, [query, sortedUsers]);

  return (
    <div className="usersSettings uiTableViewport">
      {users.length > 0 && <SearchField label="Search users and roles" value={query} onChange={setQuery} />}
      <table className="usersTable uiDataTable" aria-label="Users" aria-busy={initialLoading}>
        <thead className="uiTableHeader">
          <tr>
            <th scope="col" aria-sort={simpleTableAriaSort(sort, "username")}>
              <TableSortButton sorted={sort.id === "username" ? (sort.desc ? "desc" : "asc") : false} onClick={() => setSort((current) => nextTableSort(current, "username"))} label="User">User</TableSortButton>
            </th>
            <th scope="col" aria-sort={simpleTableAriaSort(sort, "role")}>
              <TableSortButton sorted={sort.id === "role" ? (sort.desc ? "desc" : "asc") : false} onClick={() => setSort((current) => nextTableSort(current, "role"))} label="Role">Role</TableSortButton>
            </th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {initialLoading && (
            <tr className="srOnly"><td colSpan={3}><LoadingLabel>Loading users</LoadingLabel></td></tr>
          )}
          {initialLoading && Array.from({ length: 3 }, (_, index) => (
            <tr className="userSkeletonRow" key={`user-skeleton-${index}`} aria-hidden="true">
              <td><SkeletonBlock className="userNameSkeleton" /></td>
              <td><SkeletonBlock className="uiSkeleton--badge" /></td>
              <td><div className="userActions"><SkeletonBlock className="userActionSkeleton" /><SkeletonBlock className="userActionSkeleton short" /><SkeletonBlock className="userActionSkeleton short" /></div></td>
            </tr>
          ))}
          {visibleUsers.map(({ user, preset, roleLabel }) => (
            <tr className="uiTableRow" key={user.id}>
              <td data-label="User">
                <div className="userNameCell">
                  {/* The cell truncates a long username, so the full value stays reachable. */}
                  <strong title={user.username}>{user.username}</strong>
                  {user.id === currentUserId && <span className="currentUserMark">Current user</span>}
                </div>
              </td>
              <td data-label="Role">
                <div className="roleCell">
                  <StatusBadge className={`roleBadge ${preset}`}>{roleLabel}</StatusBadge>
                  <HelpTooltip label={`${roleLabel} role`} id={`role-tip-${user.id}`}>
                    Roles are presets. Actual access is controlled by permissions.
                  </HelpTooltip>
                </div>
              </td>
              <td data-label="Actions">
                <div className="userActions">
                  <ActionMenu
                    label={`Actions for ${user.username}`}
                    className="userActionMenu"
                    portal
                    triggerClassName="userActionMenuTrigger"
                    disabled={busy}
                    items={[
                      { id: "reset-password", label: "Reset password", icon: <AppIcon name="refresh" />, onSelect: () => setPasswordUser(user), disabled: !canManageUsers, title: !canManageUsers ? "Manage users permission is required" : "Reset password" },
                      { id: "edit", label: "Edit", icon: <AppIcon name="edit" />, onSelect: () => onOpenEdit(user), disabled: !canManageUsers, title: !canManageUsers ? "Manage users permission is required" : "Edit user" },
                      {
                        id: "delete",
                        label: "Delete",
                        icon: <AppIcon name="trash" />,
                        onSelect: () => onDelete(user),
                        disabled: user.id === currentUserId || !canManageUsers,
                        title: user.id === currentUserId ? "You cannot delete your current user" : !canManageUsers ? "Manage users permission is required" : `Delete ${user.username}`,
                        critical: true,
                        separatorBefore: true
                      }
                    ]}
                    trigger={<AppIcon name="moreHorizontal" />}
                  />
                </div>
              </td>
            </tr>
          ))}
          {!initialLoading && !(loadFailed && users.length === 0) && visibleUsers.length === 0 && (
            <tr>
              <td colSpan={3}>
                <EmptyState compact className="emptyInline noBorder" title={users.length ? "No matching users" : "No users yet"} message={users.length ? "Try a different name or role, or clear the search." : "Create a user to give someone access to this serverSENTINEL panel."} />
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {editingUser && (
        <UserPermissionModal
          user={modalUser}
          busy={busy}
          onClose={onCloseModal}
          onSubmit={(event) => modalUser ? onUpdate(event, modalUser) : onCreate(event)}
        />
      )}

      {passwordUser && (
        <ResetPasswordModal
          user={passwordUser}
          busy={busy}
          onClose={() => setPasswordUser(null)}
          onSubmit={async (event) => {
            const saved = await onResetPassword(event, passwordUser);
            if (saved) setPasswordUser(null);
          }}
        />
      )}
    </div>
  );
}

function UserPermissionModal({
  user,
  busy,
  onClose,
  onSubmit
}: {
  user: PublicUser | null;
  busy?: boolean;
  onClose: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const fieldId = useId();
  const initialPermissions = useMemo(() => userPermissions(user), [user]);
  const [permissions, setPermissions] = useState<PermissionKey[]>(initialPermissions);
  const [selectedPreset, setSelectedPreset] = useState<RolePreset>(inferRolePreset(initialPermissions));
  const displayedPermissions = useMemo(() => new Set(permissions), [permissions]);
  const unknownPermissions = useMemo(() => {
    const raw = (user?.permissions ?? []) as string[];
    return raw.filter((permission) => !isPermissionKey(permission));
  }, [user]);
  const inferredPreset = inferRolePreset(permissions);
  const adminPermissionsLocked = Boolean(user && inferRolePreset(initialPermissions) === "admin");
  const canSave = permissions.length > 0;

  useEffect(() => {
    const nextPermissions = userPermissions(user);
    setPermissions(nextPermissions);
    setSelectedPreset(inferRolePreset(nextPermissions));
  }, [user]);

  function changePreset(event: ChangeEvent<HTMLSelectElement>) {
    const preset = event.target.value as RolePreset;
    setSelectedPreset(preset);
    if (preset !== "custom") {
      setPermissions(permissionsForPreset(preset));
    }
  }

  function togglePermission(permission: PermissionKey, checked: boolean) {
    const next = new Set(permissions);
    if (checked) {
      next.add(permission);
      expandPermissions([permission]).forEach((dependency) => next.add(dependency));
    } else {
      next.delete(permission);
      const removeDependents = (base: PermissionKey) => {
        for (const dependent of dependentPermissions(base)) {
          next.delete(dependent);
          removeDependents(dependent);
        }
      };
      removeDependents(permission);
    }
    const normalized = expandPermissions([...next]);
    setPermissions(normalized);
    setSelectedPreset(inferRolePreset(normalized));
  }

  // Escape closes this form, but a stray backdrop click must not discard in-progress edits.
  return (
    <DialogSurface backdrop dismissible={!busy} backdropDismiss={false} className="modalPanel userModalPanel" labelledBy="user-modal-title" onClose={onClose}>
      <form onSubmit={onSubmit} className="userModalForm">
        <div className="userModalHeader">
          <h2 id="user-modal-title">{user ? "Edit user" : "New user"}</h2>
          <Button
            variant="secondary"
            iconOnly
            className="iconButton modalCloseButton"
            onClick={onClose}
            disabled={busy}
            aria-label="Close user dialog"
            title={busy ? "User changes are still saving" : "Close user dialog"}
          >
            <AppIcon name="x" />
          </Button>
        </div>

        <fieldset disabled={busy} className="userModalBody">
          <input type="hidden" name="rolePreset" value={inferredPreset} />
          <input type="hidden" name="permissions" value={JSON.stringify(permissions)} />

          <div className="userModalFields">
            <FormField label="Username" htmlFor={`${fieldId}-username`} required descriptionPlacement="after" description={<span id="user-modal-username-hint">3 to 32 characters: letters, numbers, dots, dashes, and underscores.</span>}>
              <input
                id={`${fieldId}-username`}
                name="username"
                autoComplete="off"
                required
                minLength={3}
                maxLength={32}
                pattern={usernameInputPattern}
                defaultValue={user?.username ?? ""}
                aria-describedby="user-modal-username-hint"
                title="Letters, numbers, dots, dashes, and underscores."
              />
            </FormField>
            {!user && (
              <FormField label="Password" htmlFor={`${fieldId}-password`} required>
                <input id={`${fieldId}-password`} name="password" type="password" autoComplete="new-password" required minLength={8} maxLength={256} placeholder="At least 8 characters" />
              </FormField>
            )}
            <FormField
              label="Role preset"
              htmlFor={`${fieldId}-preset`}
              descriptionPlacement="after"
              description={<span className="presetSummary" aria-live="polite">Current preset: <strong>{rolePresetLabel(inferredPreset)}</strong></span>}
            >
              <select id={`${fieldId}-preset`} name="presetPicker" value={selectedPreset} onChange={changePreset} disabled={adminPermissionsLocked}>
                <option value="viewer">Viewer</option>
                <option value="operator">Operator</option>
                <option value="maintainer">Maintainer</option>
                <option value="manager">Manager</option>
                <option value="admin">Admin</option>
                <option value="custom">Custom</option>
              </select>
            </FormField>
          </div>

          {unknownPermissions.length > 0 && (
            <Banner
              tone="warning"
              compact
              title="Unknown permissions"
              message={`This user has permissions not recognized by this panel: ${unknownPermissions.join(", ")}.`}
            />
          )}

          <div className="permissionsSection">
            <div className="permissionsHeader">
              <h3>Permissions</h3>
              {adminPermissionsLocked && <span>Admin permissions are locked.</span>}
              {!canSave && <span id="user-modal-permission-hint">Choose at least one permission.</span>}
            </div>
            <div className="permissionGrid">
              {PERMISSION_GROUPS.map((group) => (
                <section className="permissionGroup" key={group.title}>
                  <h4>{group.title}</h4>
                  <div className="permissionRows">
                    {group.permissions.map(({ key, label }) => {
                      const dependency = PERMISSION_DEPENDENCIES[key][0];
                      const dependents = dependentPermissions(key);
                      const title = dependency
                        ? `Requires ${permissionShortLabel(dependency)}`
                        : dependents.length > 0
                          ? "Disabling this also disables dependent actions"
                          : undefined;
                      return (
                        <label className={`permissionRow ${dependency ? "dependent" : ""}`} key={key} title={title}>
                          <input
                            type="checkbox"
                            checked={displayedPermissions.has(key)}
                            disabled={adminPermissionsLocked}
                            onChange={(event) => togglePermission(key, event.target.checked)}
                          />
                          <span>
                            {label}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          </div>
        </fieldset>

        <div className="userModalFooter">
          <Button variant="secondary" onClick={onClose} disabled={busy} title={busy ? "User changes are still saving" : "Cancel"}>Cancel</Button>
          <Button type="submit" disabled={busy || !canSave} aria-describedby={!canSave ? "user-modal-permission-hint" : undefined} title={!canSave ? "Choose at least one permission." : busy ? "User changes are still saving" : user ? "Save user changes" : "Create user"} reserveLabel={user ? "Save changes" : "Create user"}>
            {busy ? "Saving…" : user ? "Save changes" : "Create user"}
          </Button>
        </div>
      </form>
    </DialogSurface>
  );
}

function ResetPasswordModal({
  user,
  busy,
  onClose,
  onSubmit
}: {
  user: PublicUser;
  busy?: boolean;
  onClose: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const fieldId = useId();
  // Escape closes this form, but a stray backdrop click must not discard in-progress edits.
  return (
    <DialogSurface backdrop dismissible={!busy} backdropDismiss={false} className="modalPanel userModalPanel" labelledBy="reset-password-title" onClose={onClose}>
      <form onSubmit={onSubmit} className="userModalForm">
        <div className="userModalHeader">
          <h2 id="reset-password-title">Reset password</h2>
          <Button
            variant="secondary"
            iconOnly
            className="iconButton modalCloseButton"
            onClick={onClose}
            disabled={busy}
            aria-label="Close reset password dialog"
            title={busy ? "Password reset is still saving" : "Close reset password dialog"}
          >
            <AppIcon name="x" />
          </Button>
        </div>
        <fieldset disabled={busy} className="userModalBody">
          <div className="userModalFields">
            <FormField className="userModalFieldWide" label="User" htmlFor={`${fieldId}-user`}>
              <input id={`${fieldId}-user`} value={user.username} readOnly />
            </FormField>
            <FormField label="New password" htmlFor={`${fieldId}-password`} required>
              <input id={`${fieldId}-password`} name="password" type="password" autoComplete="new-password" required minLength={8} maxLength={256} placeholder="At least 8 characters" />
            </FormField>
            <FormField label="Confirm password" htmlFor={`${fieldId}-confirmPassword`} required>
              <input id={`${fieldId}-confirmPassword`} name="confirmPassword" type="password" autoComplete="new-password" required minLength={8} maxLength={256} placeholder="Repeat password" />
            </FormField>
          </div>
        </fieldset>
        <div className="userModalFooter">
          <Button variant="secondary" onClick={onClose} disabled={busy} title={busy ? "Password reset is still saving" : "Cancel"}>Cancel</Button>
          <Button type="submit" disabled={busy} title={busy ? "Password reset is still saving" : "Reset password"} reserveLabel="Reset password">{busy ? "Saving…" : "Reset password"}</Button>
        </div>
      </form>
    </DialogSurface>
  );
}

function permissionShortLabel(permission: PermissionKey) {
  for (const group of PERMISSION_GROUPS) {
    const found = group.permissions.find((item) => item.key === permission);
    if (found) return found.label;
  }
  return permission;
}
