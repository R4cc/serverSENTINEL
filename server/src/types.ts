import type {
  FileEditLease as PublicFileEditLease,
  ManagedNodeCore,
  ManagedServerCore,
  Permission,
  ReleaseChannel,
  RolePreset
} from "@serversentinel/contracts";

export type {
  ModHistoryEntry,
  JavaMajorVersion,
  ManagedServerPort,
  ModCompatibility,
  ModrinthInstallVersionStatus,
  OperationRecord,
  OperationStatus,
  OperationType,
  Permission,
  PlayerSnapshot,
  PlayerSnapshotErrorCode,
  PublicNode,
  PublicServer,
  PublicUser,
  ReleaseChannel,
  ResolvedServerVersions,
  RestartRequiredChange,
  RestartRequiredModSnapshot,
  RolePreset,
  RuntimeVersion,
  ServerRuntimeIssue,
  ScheduleProcedure,
  ScheduleStep,
  ScheduledActiveRun,
  ScheduledExecution,
  ScheduledRun,
  ScheduledRunDetails,
  ScheduledRunStepDetails,
  ServerActivity,
  ServerEvent,
  ServerTimelineEvent,
  ServerTimelinePlayerActivity,
  ServerTimelinePlayerSession,
  ServerTimelineResourcePoint,
  ServerTimelineScheduleMarker,
  ServerRuntimeProfile,
  ServerRuntimeType
} from "@serversentinel/contracts";

export type AppSettings = {
  modrinthApiKey?: string;
  playerHeadsEnabled: boolean;
  playerHeadsOnboardingCompleted: boolean;
  maxmindAccountId?: string;
  maxmindLicenseKey?: string;
};

export type StoredUser = {
  id: string;
  username: string;
  passwordHash: string;
  salt: string;
  rolePreset: RolePreset;
  permissions: Permission[];
  createdAt: string;
  updatedAt: string;
};

export type Session = {
  id: string;
  userId: string;
  createdAt: string;
};

export type ModPreference = {
  channel: ReleaseChannel;
  modrinth?: InstalledModMetadata;
};

export type InstalledModMetadata = {
  projectId: string;
  versionId: string;
  filename: string;
  versionNumber: string;
  versionType?: ReleaseChannel;
  gameVersions: string[];
  loaders: string[];
  hashes?: Record<string, string>;
  installedAt: string;
  installedWithForceIncompatible: boolean;
  incompatibilityReason?: string;
  overrideMinecraftVersion?: boolean;
  overrideReason?: string;
  clientSide?: string;
  serverSide?: string;
  iconUrl?: string;
  forceIncompatible?: boolean;
  reviewAcknowledgedVersionId?: string;
  reviewAcknowledgedAt?: string;
};

export type ModrinthVersion = {
  id: string;
  project_id?: string;
  version_number: string;
  version_type: string;
  date_published?: string;
  game_versions: string[];
  loaders: string[];
  files: Array<{ url: string; filename: string; primary: boolean; size?: number; hashes?: Record<string, string> }>;
  dependencies?: Array<{ project_id?: string; version_id?: string; dependency_type?: string }>;
};

export type ModrinthProject = {
  project_id?: string;
  id?: string;
  project_type?: string;
  all_project_types?: string[];
  slug?: string;
  title?: string;
  description?: string;
  downloads?: number;
  icon_url?: string | null;
  date_modified?: string;
  categories?: string[];
  versions?: string[];
  game_versions?: string[];
  client_side?: string;
  server_side?: string;
};

export type FileEditLease = PublicFileEditLease & {
  sessionId: string;
};

/** Contains credential hashes; send PublicNode to clients. */
export type ManagedNode = ManagedNodeCore & {
  secretHash?: string;
  joinTokenHash?: string;
};

/** Contains host paths; send PublicServer to clients. */
export type ManagedServer = ManagedServerCore & {
  serverDir: string;
  configurationRevision?: string;
  dockerMountSource?: string;
  dockerWorkingDir?: string;
  portConflictUnresolved?: boolean;
};

export type DockerState = "running" | "exited" | "created" | "paused" | "restarting" | "removing" | "dead" | "unknown";
