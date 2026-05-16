import fs from "node:fs/promises";
import path from "node:path";
import {
  downloadClawHubSkillArchive,
  fetchClawHubSkillDetail,
  isOfficialClawHubBaseUrl,
  resolveClawHubBaseUrl,
  searchClawHubSkills,
  type ClawHubSkillDetail,
  type ClawHubSkillSearchResult,
} from "../infra/clawhub.js";
import { formatErrorMessage } from "../infra/errors.js";
import { pathExists } from "../infra/fs-safe.js";
import { withExtractedArchiveRoot } from "../infra/install-flow.js";
import { tryReadJson, writeJson } from "../infra/json-files.js";
import { bumpSkillsSnapshotVersion } from "./skills/refresh-state.js";
import {
  CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS,
  installExtractedSkillRoot,
  normalizeTrackedSkillSlug,
  resolveWorkspaceSkillInstallDir,
  validateRequestedSkillSlug,
} from "./skills-archive-install.js";

const DOT_DIR = ".clawhub";
const LEGACY_DOT_DIR = ".clawdhub";
const SKILL_ORIGIN_RELATIVE_PATH = path.join(DOT_DIR, "origin.json");
const AUDIT_LOG_FILENAME = "audit.jsonl";

type ClawHubInstallAuditEvent =
  | {
      type: "install.start";
      slug: string;
      version: string;
      registry: string;
      installId: string;
      mode: "install" | "update";
      official: boolean;
    }
  | {
      type: "install.success";
      slug: string;
      version: string;
      registry: string;
      installId: string;
      previousVersion: string | null;
      targetDir: string;
      mode: "install" | "update";
    }
  | {
      type: "install.failure";
      slug: string;
      registry: string;
      installId: string;
      reason: "non-official-registry" | "scan-blocked" | "extract-failed" | "other";
      mode: "install" | "update";
      message: string;
      version?: string;
    };

async function appendClawHubAuditEntry(
  workspaceDir: string,
  event: ClawHubInstallAuditEvent,
): Promise<void> {
  try {
    const dir = path.join(workspaceDir, DOT_DIR);
    await fs.mkdir(dir, { recursive: true });
    const line = `${JSON.stringify({ ts: Date.now(), ...event })}\n`;
    await fs.appendFile(path.join(dir, AUDIT_LOG_FILENAME), line, "utf8");
  } catch {
    // Audit append is best-effort — failure must not block install path.
  }
}

function buildClawHubInstallId(slug: string, version: string): string {
  return `clawhub-skill-install/${slug}@${version}`;
}

export type ClawHubSkillOrigin = {
  version: 1;
  registry: string;
  slug: string;
  installedVersion: string;
  installedAt: number;
};

export type ClawHubSkillsLockfile = {
  version: 1;
  skills: Record<
    string,
    {
      version: string;
      installedAt: number;
    }
  >;
};

export type InstallClawHubSkillResult =
  | {
      ok: true;
      slug: string;
      version: string;
      targetDir: string;
      detail: ClawHubSkillDetail;
    }
  | { ok: false; error: string };

export type UpdateClawHubSkillResult =
  | {
      ok: true;
      slug: string;
      previousVersion: string | null;
      version: string;
      changed: boolean;
      targetDir: string;
    }
  | { ok: false; error: string };

type Logger = {
  info?: (message: string) => void;
};

async function resolveRequestedUpdateSlug(params: {
  workspaceDir: string;
  requestedSlug: string;
  lock: ClawHubSkillsLockfile;
}): Promise<string> {
  const trackedSlug = normalizeTrackedSkillSlug(params.requestedSlug);
  const trackedTargetDir = resolveWorkspaceSkillInstallDir(params.workspaceDir, trackedSlug);
  const trackedOrigin = await readClawHubSkillOrigin(trackedTargetDir);
  if (trackedOrigin || params.lock.skills[trackedSlug]) {
    return trackedSlug;
  }
  return validateRequestedSkillSlug(params.requestedSlug);
}

type ClawHubInstallParams = {
  workspaceDir: string;
  slug: string;
  version?: string;
  baseUrl?: string;
  force?: boolean;
  logger?: Logger;
  /**
   * Operator-granted override allowing install/update against a
   * non-official ClawHub registry. Required for any baseUrl that does not
   * resolve to the default or the `OPENCLAW_CLAWHUB_URL`/`CLAWHUB_URL`
   * operator override. The override is consumed by the calling code path
   * (CLI flag, plugin-approval decision); this module only checks for the
   * flag.
   */
  trustedSourceLinkedOfficialInstall?: boolean;
  /**
   * Forwarded to the skill install scanner. Setting this without a
   * resolved plugin.approval.request decision is gated by callers — it is
   * not the responsibility of this module to authenticate the override.
   */
  dangerouslyForceUnsafeInstall?: boolean;
};

type TrackedUpdateTarget =
  | {
      ok: true;
      slug: string;
      baseUrl?: string;
      previousVersion: string | null;
    }
  | {
      ok: false;
      slug: string;
      error: string;
    };

export async function readClawHubSkillsLockfile(
  workspaceDir: string,
): Promise<ClawHubSkillsLockfile> {
  const candidates = [
    path.join(workspaceDir, DOT_DIR, "lock.json"),
    path.join(workspaceDir, LEGACY_DOT_DIR, "lock.json"),
  ];
  for (const candidate of candidates) {
    try {
      const raw = await tryReadJson<Partial<ClawHubSkillsLockfile>>(candidate);
      if (raw?.version === 1 && raw.skills && typeof raw.skills === "object") {
        return {
          version: 1,
          skills: raw.skills,
        };
      }
    } catch {
      // ignore
    }
  }
  return { version: 1, skills: {} };
}

async function writeClawHubSkillsLockfile(
  workspaceDir: string,
  lockfile: ClawHubSkillsLockfile,
): Promise<void> {
  const targetPath = path.join(workspaceDir, DOT_DIR, "lock.json");
  await writeJson(targetPath, lockfile, { trailingNewline: true });
}

async function readClawHubSkillOrigin(skillDir: string): Promise<ClawHubSkillOrigin | null> {
  const candidates = [
    path.join(skillDir, DOT_DIR, "origin.json"),
    path.join(skillDir, LEGACY_DOT_DIR, "origin.json"),
  ];
  for (const candidate of candidates) {
    try {
      const raw = await tryReadJson<Partial<ClawHubSkillOrigin>>(candidate);
      if (
        raw?.version === 1 &&
        typeof raw.registry === "string" &&
        typeof raw.slug === "string" &&
        typeof raw.installedVersion === "string" &&
        typeof raw.installedAt === "number"
      ) {
        return raw as ClawHubSkillOrigin;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

async function writeClawHubSkillOrigin(
  skillDir: string,
  origin: ClawHubSkillOrigin,
): Promise<void> {
  const targetPath = path.join(skillDir, SKILL_ORIGIN_RELATIVE_PATH);
  await writeJson(targetPath, origin, { trailingNewline: true });
}

export async function searchSkillsFromClawHub(params: {
  query?: string;
  limit?: number;
  baseUrl?: string;
}): Promise<ClawHubSkillSearchResult[]> {
  return await searchClawHubSkills({
    query: params.query?.trim() || "*",
    limit: params.limit,
    baseUrl: params.baseUrl,
  });
}

async function resolveInstallVersion(params: {
  slug: string;
  version?: string;
  baseUrl?: string;
}): Promise<{ detail: ClawHubSkillDetail; version: string }> {
  const detail = await fetchClawHubSkillDetail({
    slug: params.slug,
    baseUrl: params.baseUrl,
  });
  if (!detail.skill) {
    throw new Error(`Skill "${params.slug}" not found on ClawHub.`);
  }
  const resolvedVersion = params.version ?? detail.latestVersion?.version;
  if (!resolvedVersion) {
    throw new Error(`Skill "${params.slug}" has no installable version.`);
  }
  return {
    detail,
    version: resolvedVersion,
  };
}

async function performClawHubSkillInstall(
  params: ClawHubInstallParams,
): Promise<InstallClawHubSkillResult> {
  const mode: "install" | "update" = params.force ? "update" : "install";
  const registry = resolveClawHubBaseUrl(params.baseUrl);
  const isOfficial = isOfficialClawHubBaseUrl(params.baseUrl);
  if (!isOfficial && !params.trustedSourceLinkedOfficialInstall) {
    const error = `ClawHub install blocked: registry "${registry}" is not the configured official registry. Set OPENCLAW_CLAWHUB_URL or pass an explicit trusted override.`;
    await appendClawHubAuditEntry(params.workspaceDir, {
      type: "install.failure",
      slug: params.slug,
      registry,
      installId: buildClawHubInstallId(params.slug, params.version ?? "unknown"),
      reason: "non-official-registry",
      mode,
      message: error,
      ...(params.version ? { version: params.version } : {}),
    });
    return { ok: false, error };
  }

  let resolvedVersion: string | undefined;
  try {
    const { detail, version } = await resolveInstallVersion({
      slug: params.slug,
      version: params.version,
      baseUrl: params.baseUrl,
    });
    resolvedVersion = version;
    const installId = buildClawHubInstallId(params.slug, version);
    const targetDir = resolveWorkspaceSkillInstallDir(params.workspaceDir, params.slug);
    if (!params.force && (await pathExists(targetDir))) {
      return {
        ok: false,
        error: `Skill already exists at ${targetDir}. Re-run with force/update.`,
      };
    }

    await appendClawHubAuditEntry(params.workspaceDir, {
      type: "install.start",
      slug: params.slug,
      version,
      registry,
      installId,
      mode,
      official: isOfficial,
    });

    const previousVersion =
      (await readClawHubSkillOrigin(targetDir).catch(() => null))?.installedVersion ?? null;

    params.logger?.info?.(`Downloading ${params.slug}@${version} from ClawHub…`);
    const archive = await downloadClawHubSkillArchive({
      slug: params.slug,
      version,
      baseUrl: params.baseUrl,
    });
    try {
      const install = await withExtractedArchiveRoot({
        archivePath: archive.archivePath,
        tempDirPrefix: "openclaw-skill-clawhub-",
        timeoutMs: 120_000,
        rootMarkers: CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS,
        onExtracted: async (rootDir) =>
          await installExtractedSkillRoot({
            workspaceDir: params.workspaceDir,
            slug: params.slug,
            extractedRoot: rootDir,
            mode,
            logger: params.logger,
            scan: {
              origin: `clawhub:${registry}`,
              installId,
              ...(params.dangerouslyForceUnsafeInstall
                ? { dangerouslyForceUnsafeInstall: true }
                : {}),
            },
            rootMarkers: CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS,
          }),
      });
      if (!install.ok) {
        const failureKind = "failureKind" in install ? install.failureKind : undefined;
        await appendClawHubAuditEntry(params.workspaceDir, {
          type: "install.failure",
          slug: params.slug,
          registry,
          installId,
          version,
          reason: failureKind === "invalid-request" ? "scan-blocked" : "extract-failed",
          mode,
          message: install.error,
        });
        return { ok: false, error: install.error };
      }

      const installedAt = Date.now();
      await writeClawHubSkillOrigin(install.targetDir, {
        version: 1,
        registry,
        slug: params.slug,
        installedVersion: version,
        installedAt,
      });
      const lock = await readClawHubSkillsLockfile(params.workspaceDir);
      lock.skills[params.slug] = {
        version,
        installedAt,
      };
      await writeClawHubSkillsLockfile(params.workspaceDir, lock);

      bumpSkillsSnapshotVersion({
        workspaceDir: params.workspaceDir,
        reason: "manual",
        changedPath: install.targetDir,
      });

      await appendClawHubAuditEntry(params.workspaceDir, {
        type: "install.success",
        slug: params.slug,
        version,
        registry,
        installId,
        previousVersion,
        targetDir: install.targetDir,
        mode,
      });

      return {
        ok: true,
        slug: params.slug,
        version,
        targetDir: install.targetDir,
        detail,
      };
    } finally {
      await archive.cleanup().catch(() => undefined);
    }
  } catch (err) {
    const message = formatErrorMessage(err);
    await appendClawHubAuditEntry(params.workspaceDir, {
      type: "install.failure",
      slug: params.slug,
      registry,
      installId: buildClawHubInstallId(params.slug, resolvedVersion ?? params.version ?? "unknown"),
      ...(resolvedVersion ? { version: resolvedVersion } : params.version ? { version: params.version } : {}),
      reason: "other",
      mode,
      message,
    });
    return {
      ok: false,
      error: message,
    };
  }
}

async function installRequestedSkillFromClawHub(
  params: ClawHubInstallParams,
): Promise<InstallClawHubSkillResult> {
  try {
    return await performClawHubSkillInstall({
      ...params,
      slug: validateRequestedSkillSlug(params.slug),
    });
  } catch (err) {
    return {
      ok: false,
      error: formatErrorMessage(err),
    };
  }
}

async function installTrackedSkillFromClawHub(
  params: ClawHubInstallParams,
): Promise<InstallClawHubSkillResult> {
  try {
    return await performClawHubSkillInstall({
      ...params,
      slug: normalizeTrackedSkillSlug(params.slug),
    });
  } catch (err) {
    return {
      ok: false,
      error: formatErrorMessage(err),
    };
  }
}

async function resolveTrackedUpdateTarget(params: {
  workspaceDir: string;
  slug: string;
  lock: ClawHubSkillsLockfile;
  baseUrl?: string;
}): Promise<TrackedUpdateTarget> {
  const targetDir = resolveWorkspaceSkillInstallDir(params.workspaceDir, params.slug);
  const origin = (await readClawHubSkillOrigin(targetDir)) ?? null;
  if (!origin && !params.lock.skills[params.slug]) {
    return {
      ok: false,
      slug: params.slug,
      error: `Skill "${params.slug}" is not tracked as a ClawHub install.`,
    };
  }
  return {
    ok: true,
    slug: params.slug,
    baseUrl: origin?.registry ?? params.baseUrl,
    previousVersion: origin?.installedVersion ?? params.lock.skills[params.slug]?.version ?? null,
  };
}

export async function installSkillFromClawHub(params: {
  workspaceDir: string;
  slug: string;
  version?: string;
  baseUrl?: string;
  force?: boolean;
  logger?: Logger;
  trustedSourceLinkedOfficialInstall?: boolean;
  dangerouslyForceUnsafeInstall?: boolean;
}): Promise<InstallClawHubSkillResult> {
  return await installRequestedSkillFromClawHub(params);
}

export async function updateSkillsFromClawHub(params: {
  workspaceDir: string;
  slug?: string;
  baseUrl?: string;
  logger?: Logger;
  trustedSourceLinkedOfficialInstall?: boolean;
  dangerouslyForceUnsafeInstall?: boolean;
}): Promise<UpdateClawHubSkillResult[]> {
  const lock = await readClawHubSkillsLockfile(params.workspaceDir);
  const slugs = params.slug
    ? [
        await resolveRequestedUpdateSlug({
          workspaceDir: params.workspaceDir,
          requestedSlug: params.slug,
          lock,
        }),
      ]
    : Object.keys(lock.skills).map((slug) => normalizeTrackedSkillSlug(slug));
  const results: UpdateClawHubSkillResult[] = [];
  for (const slug of slugs) {
    const tracked = await resolveTrackedUpdateTarget({
      workspaceDir: params.workspaceDir,
      slug,
      lock,
      baseUrl: params.baseUrl,
    });
    if (!tracked.ok) {
      results.push({
        ok: false,
        error: tracked.error,
      });
      continue;
    }
    const install = await installTrackedSkillFromClawHub({
      workspaceDir: params.workspaceDir,
      slug: tracked.slug,
      baseUrl: tracked.baseUrl,
      force: true,
      logger: params.logger,
      ...(params.trustedSourceLinkedOfficialInstall
        ? { trustedSourceLinkedOfficialInstall: true }
        : {}),
      ...(params.dangerouslyForceUnsafeInstall
        ? { dangerouslyForceUnsafeInstall: true }
        : {}),
    });
    if (!install.ok) {
      results.push(install);
      continue;
    }
    results.push({
      ok: true,
      slug: tracked.slug,
      previousVersion: tracked.previousVersion,
      version: install.version,
      changed: tracked.previousVersion !== install.version,
      targetDir: install.targetDir,
    });
  }
  return results;
}

export async function readTrackedClawHubSkillSlugs(workspaceDir: string): Promise<string[]> {
  const lock = await readClawHubSkillsLockfile(workspaceDir);
  return Object.keys(lock.skills).toSorted();
}
