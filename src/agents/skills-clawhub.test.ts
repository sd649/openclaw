import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchClawHubSkillDetailMock = vi.fn();
const downloadClawHubSkillArchiveMock = vi.fn();
const listClawHubSkillsMock = vi.fn();
const resolveClawHubBaseUrlMock = vi.fn(() => "https://clawhub.ai");
const isOfficialClawHubBaseUrlMock = vi.fn(() => true);
const searchClawHubSkillsMock = vi.fn();
const archiveCleanupMock = vi.fn();
const withExtractedArchiveRootMock = vi.fn();
const installPackageDirMock = vi.fn();
const pathExistsMock = vi.fn();
const scanSkillInstallSourceMock = vi.fn();
const bumpSkillsSnapshotVersionMock = vi.fn();

vi.mock("../infra/clawhub.js", () => ({
  fetchClawHubSkillDetail: fetchClawHubSkillDetailMock,
  downloadClawHubSkillArchive: downloadClawHubSkillArchiveMock,
  listClawHubSkills: listClawHubSkillsMock,
  resolveClawHubBaseUrl: resolveClawHubBaseUrlMock,
  isOfficialClawHubBaseUrl: isOfficialClawHubBaseUrlMock,
  searchClawHubSkills: searchClawHubSkillsMock,
}));

vi.mock("../infra/install-flow.js", () => ({
  withExtractedArchiveRoot: withExtractedArchiveRootMock,
}));

vi.mock("../infra/install-package-dir.js", () => ({
  installPackageDir: installPackageDirMock,
}));

vi.mock("../infra/fs-safe.js", () => ({
  pathExists: pathExistsMock,
}));

vi.mock("../plugins/install-security-scan.js", () => ({
  scanSkillInstallSource: scanSkillInstallSourceMock,
}));

vi.mock("./skills/refresh-state.js", () => ({
  bumpSkillsSnapshotVersion: bumpSkillsSnapshotVersionMock,
}));

const { installSkillFromClawHub, searchSkillsFromClawHub, updateSkillsFromClawHub } =
  await import("./skills-clawhub.js");

function expectInstallPackageSourceDir(sourceDir: string) {
  const call = installPackageDirMock.mock.calls.at(0);
  if (!call) {
    throw new Error("expected installPackageDir call");
  }
  expect(call[0]?.sourceDir).toBe(sourceDir);
}

function expectInstalledSkill(
  result: Awaited<ReturnType<typeof installSkillFromClawHub>>,
  expected: { slug?: string; version?: string; targetDir?: string } = {},
) {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected skill install success, got ${result.error}`);
  }
  if (expected.slug) {
    expect(result.slug).toBe(expected.slug);
  }
  if (expected.version) {
    expect(result.version).toBe(expected.version);
  }
  if (expected.targetDir) {
    expect(result.targetDir).toBe(expected.targetDir);
  }
}

function expectInvalidSlug(result: Awaited<ReturnType<typeof installSkillFromClawHub>>) {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("expected invalid slug failure");
  }
  expect(result.error).toContain("Invalid skill slug");
}

describe("skills-clawhub", () => {
  beforeEach(() => {
    fetchClawHubSkillDetailMock.mockReset();
    downloadClawHubSkillArchiveMock.mockReset();
    listClawHubSkillsMock.mockReset();
    resolveClawHubBaseUrlMock.mockReset();
    isOfficialClawHubBaseUrlMock.mockReset();
    searchClawHubSkillsMock.mockReset();
    archiveCleanupMock.mockReset();
    withExtractedArchiveRootMock.mockReset();
    installPackageDirMock.mockReset();
    pathExistsMock.mockReset();
    scanSkillInstallSourceMock.mockReset();
    bumpSkillsSnapshotVersionMock.mockReset();

    resolveClawHubBaseUrlMock.mockReturnValue("https://clawhub.ai");
    isOfficialClawHubBaseUrlMock.mockReturnValue(true);
    scanSkillInstallSourceMock.mockResolvedValue(undefined);
    pathExistsMock.mockImplementation(async (input: string) => input.endsWith("SKILL.md"));
    fetchClawHubSkillDetailMock.mockResolvedValue({
      skill: {
        slug: "agentreceipt",
        displayName: "AgentReceipt",
        createdAt: 1,
        updatedAt: 2,
      },
      latestVersion: {
        version: "1.0.0",
        createdAt: 3,
      },
    });
    downloadClawHubSkillArchiveMock.mockResolvedValue({
      archivePath: "/tmp/agentreceipt.zip",
      integrity: "sha256-test",
      cleanup: archiveCleanupMock,
    });
    archiveCleanupMock.mockResolvedValue(undefined);
    searchClawHubSkillsMock.mockResolvedValue([]);
    withExtractedArchiveRootMock.mockImplementation(async (params) => {
      expect(params.rootMarkers).toEqual(["SKILL.md", "skill.md", "skills.md", "SKILL.MD"]);
      return await params.onExtracted("/tmp/extracted-skill");
    });
    installPackageDirMock.mockResolvedValue({
      ok: true,
      targetDir: "/tmp/workspace/skills/agentreceipt",
    });
  });

  it("installs ClawHub skills from flat-root archives", async () => {
    const result = await installSkillFromClawHub({
      workspaceDir: "/tmp/workspace",
      slug: "agentreceipt",
    });

    expect(downloadClawHubSkillArchiveMock).toHaveBeenCalledWith({
      slug: "agentreceipt",
      version: "1.0.0",
      baseUrl: undefined,
    });
    expectInstallPackageSourceDir("/tmp/extracted-skill");
    expectInstalledSkill(result, {
      slug: "agentreceipt",
      version: "1.0.0",
      targetDir: "/tmp/workspace/skills/agentreceipt",
    });
    expect(archiveCleanupMock).toHaveBeenCalledTimes(1);
  });

  it.each(["skill.md", "skills.md", "SKILL.MD"])(
    "installs ClawHub archives whose packed root uses legacy marker %s",
    async (marker) => {
      pathExistsMock.mockImplementation(async (input: string) => input.endsWith(marker));

      const result = await installSkillFromClawHub({
        workspaceDir: "/tmp/workspace",
        slug: "agentreceipt",
      });

      expectInstalledSkill(result);
      expectInstallPackageSourceDir("/tmp/extracted-skill");
    },
  );

  describe("legacy tracked slugs remain updatable", () => {
    async function createLegacyTrackedSkillFixture(slug: string) {
      const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-skills-clawhub-"));
      const skillDir = path.join(workspaceDir, "skills", slug);
      await fs.mkdir(path.join(skillDir, ".clawhub"), { recursive: true });
      await fs.mkdir(path.join(workspaceDir, ".clawhub"), { recursive: true });
      await fs.writeFile(
        path.join(skillDir, ".clawhub", "origin.json"),
        `${JSON.stringify(
          {
            version: 1,
            registry: "https://legacy.clawhub.ai",
            slug,
            installedVersion: "0.9.0",
            installedAt: 123,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await fs.writeFile(
        path.join(workspaceDir, ".clawhub", "lock.json"),
        `${JSON.stringify(
          {
            version: 1,
            skills: {
              [slug]: {
                version: "0.9.0",
                installedAt: 123,
              },
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      return { workspaceDir, skillDir };
    }

    function expectLegacyUpdateSuccess(results: unknown, workspaceDir: string, slug: string) {
      expect(Array.isArray(results)).toBe(true);
      const first = (results as Array<Record<string, unknown>>)[0];
      expect(first?.ok).toBe(true);
      expect(first?.slug).toBe(slug);
      expect(first?.previousVersion).toBe("0.9.0");
      expect(first?.version).toBe("1.0.0");
      expect(first?.targetDir).toBe(path.join(workspaceDir, "skills", slug));
    }

    it("updates all tracked legacy Unicode slugs in place", async () => {
      const slug = "re\u0430ct";
      const { workspaceDir } = await createLegacyTrackedSkillFixture(slug);
      installPackageDirMock.mockResolvedValueOnce({
        ok: true,
        targetDir: path.join(workspaceDir, "skills", slug),
      });

      try {
        const results = await updateSkillsFromClawHub({
          workspaceDir,
        });

        expect(fetchClawHubSkillDetailMock).toHaveBeenCalledWith({
          slug,
          baseUrl: "https://legacy.clawhub.ai",
        });
        expect(downloadClawHubSkillArchiveMock).toHaveBeenCalledWith({
          slug,
          version: "1.0.0",
          baseUrl: "https://legacy.clawhub.ai",
        });
        expectLegacyUpdateSuccess(results, workspaceDir, slug);
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
      }
    });

    it("updates a legacy Unicode slug when requested explicitly", async () => {
      const slug = "re\u0430ct";
      const { workspaceDir } = await createLegacyTrackedSkillFixture(slug);
      installPackageDirMock.mockResolvedValueOnce({
        ok: true,
        targetDir: path.join(workspaceDir, "skills", slug),
      });

      try {
        const results = await updateSkillsFromClawHub({
          workspaceDir,
          slug,
        });

        expectLegacyUpdateSuccess(results, workspaceDir, slug);
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
      }
    });

    it("still rejects an untracked Unicode slug passed to update", async () => {
      const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-skills-clawhub-"));

      try {
        await expect(
          updateSkillsFromClawHub({
            workspaceDir,
            slug: "re\u0430ct",
          }),
        ).rejects.toThrow("Invalid skill slug");
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
      }
    });
  });

  describe("normalizeSlug rejects non-ASCII homograph slugs", () => {
    it("rejects Cyrillic homograph 'а' (U+0430) in slug", async () => {
      const result = await installSkillFromClawHub({
        workspaceDir: "/tmp/workspace",
        slug: "re\u0430ct",
      });
      expectInvalidSlug(result);
    });

    it("rejects Cyrillic homograph 'е' (U+0435) in slug", async () => {
      const result = await installSkillFromClawHub({
        workspaceDir: "/tmp/workspace",
        slug: "r\u0435act",
      });
      expectInvalidSlug(result);
    });

    it("rejects Cyrillic homograph 'о' (U+043E) in slug", async () => {
      const result = await installSkillFromClawHub({
        workspaceDir: "/tmp/workspace",
        slug: "t\u043Edo",
      });
      expectInvalidSlug(result);
    });

    it("rejects slug with mixed Unicode and ASCII", async () => {
      const result = await installSkillFromClawHub({
        workspaceDir: "/tmp/workspace",
        slug: "cаlеndаr",
      });
      expectInvalidSlug(result);
    });

    it("rejects slug with non-Latin scripts", async () => {
      const result = await installSkillFromClawHub({
        workspaceDir: "/tmp/workspace",
        slug: "技能",
      });
      expectInvalidSlug(result);
    });

    it("rejects Unicode that case-folds to ASCII (Kelvin sign U+212A)", async () => {
      // "\u212A" (Kelvin sign) lowercases to "k" — must be caught before lowercasing
      const result = await installSkillFromClawHub({
        workspaceDir: "/tmp/workspace",
        slug: "\u212Aalendar",
      });
      expectInvalidSlug(result);
    });

    it("rejects slug starting with a hyphen", async () => {
      const result = await installSkillFromClawHub({
        workspaceDir: "/tmp/workspace",
        slug: "-calendar",
      });
      expectInvalidSlug(result);
    });

    it("rejects slug ending with a hyphen", async () => {
      const result = await installSkillFromClawHub({
        workspaceDir: "/tmp/workspace",
        slug: "calendar-",
      });
      expectInvalidSlug(result);
    });

    it("accepts uppercase ASCII slugs (preserves original casing behavior)", async () => {
      const result = await installSkillFromClawHub({
        workspaceDir: "/tmp/workspace",
        slug: "React",
      });
      expectInstalledSkill(result);
    });

    it("accepts valid lowercase ASCII slugs", async () => {
      const result = await installSkillFromClawHub({
        workspaceDir: "/tmp/workspace",
        slug: "calendar-2",
      });
      expectInstalledSkill(result);
    });
  });

  describe("phase 3 hardening", () => {
    async function makeWorkspaceWithSkillTarget() {
      const workspaceDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "openclaw-skills-clawhub-phase3-"),
      );
      const skillDir = path.join(workspaceDir, "skills", "agentreceipt");
      await fs.mkdir(skillDir, { recursive: true });
      // Mock chain returns this targetDir to keep paths consistent.
      installPackageDirMock.mockResolvedValueOnce({
        ok: true,
        targetDir: skillDir,
      });
      return { workspaceDir, skillDir };
    }

    it("forwards scan metadata (origin/installId) to the skill install scanner", async () => {
      const { workspaceDir, skillDir } = await makeWorkspaceWithSkillTarget();
      try {
        const result = await installSkillFromClawHub({
          workspaceDir,
          slug: "agentreceipt",
        });
        expect(result.ok).toBe(true);
        expect(scanSkillInstallSourceMock).toHaveBeenCalledTimes(1);
        const call = scanSkillInstallSourceMock.mock.calls.at(0)?.[0] as
          | { origin?: string; installId?: string; skillName?: string }
          | undefined;
        expect(call?.origin).toBe("clawhub:https://clawhub.ai");
        expect(call?.installId).toBe("clawhub-skill-install/agentreceipt@1.0.0");
        expect(call?.skillName).toBe("agentreceipt");
        // Sanity: targetDir matches mocked installPackageDir result.
        if (result.ok) {
          expect(result.targetDir).toBe(skillDir);
        }
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
      }
    });

    it("blocks install when the requested registry is not official and no trusted override is set", async () => {
      const workspaceDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "openclaw-skills-clawhub-phase3-"),
      );
      isOfficialClawHubBaseUrlMock.mockReturnValueOnce(false);
      resolveClawHubBaseUrlMock.mockReturnValueOnce("https://evil.example.com");
      try {
        const result = await installSkillFromClawHub({
          workspaceDir,
          slug: "agentreceipt",
          baseUrl: "https://evil.example.com",
        });
        expect(result.ok).toBe(false);
        if (result.ok) {
          throw new Error("expected non-official registry to be blocked");
        }
        expect(result.error).toContain("not the configured official registry");
        expect(downloadClawHubSkillArchiveMock).not.toHaveBeenCalled();
        const auditPath = path.join(workspaceDir, ".clawhub", "audit.jsonl");
        const auditRaw = await fs.readFile(auditPath, "utf8");
        const events = auditRaw
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line));
        expect(events.at(-1)).toMatchObject({
          type: "install.failure",
          reason: "non-official-registry",
          slug: "agentreceipt",
          registry: "https://evil.example.com",
        });
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
      }
    });

    it("allows non-official registry when trustedSourceLinkedOfficialInstall is set", async () => {
      const { workspaceDir } = await makeWorkspaceWithSkillTarget();
      isOfficialClawHubBaseUrlMock.mockReturnValueOnce(false);
      resolveClawHubBaseUrlMock.mockReturnValueOnce("https://staging.clawhub.ai");
      try {
        const result = await installSkillFromClawHub({
          workspaceDir,
          slug: "agentreceipt",
          baseUrl: "https://staging.clawhub.ai",
          trustedSourceLinkedOfficialInstall: true,
        });
        expect(result.ok).toBe(true);
        expect(downloadClawHubSkillArchiveMock).toHaveBeenCalledTimes(1);
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
      }
    });

    it("writes install.start + install.success to .clawhub/audit.jsonl and bumps the skills snapshot", async () => {
      const { workspaceDir } = await makeWorkspaceWithSkillTarget();
      try {
        const result = await installSkillFromClawHub({
          workspaceDir,
          slug: "agentreceipt",
        });
        expect(result.ok).toBe(true);
        expect(bumpSkillsSnapshotVersionMock).toHaveBeenCalledTimes(1);
        const bumpCall = bumpSkillsSnapshotVersionMock.mock.calls.at(0)?.[0] as
          | { workspaceDir?: string; reason?: string }
          | undefined;
        expect(bumpCall?.workspaceDir).toBe(workspaceDir);
        expect(bumpCall?.reason).toBe("manual");
        const auditPath = path.join(workspaceDir, ".clawhub", "audit.jsonl");
        const auditRaw = await fs.readFile(auditPath, "utf8");
        const events = auditRaw
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line));
        expect(events[0]).toMatchObject({
          type: "install.start",
          slug: "agentreceipt",
          installId: "clawhub-skill-install/agentreceipt@1.0.0",
          official: true,
          mode: "install",
        });
        const success = events.find((entry) => entry.type === "install.success");
        expect(success).toBeDefined();
        expect(success).toMatchObject({
          slug: "agentreceipt",
          version: "1.0.0",
          installId: "clawhub-skill-install/agentreceipt@1.0.0",
        });
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
      }
    });

    it("emits install.failure with reason=scan-blocked when the scanner blocks the archive", async () => {
      const { workspaceDir } = await makeWorkspaceWithSkillTarget();
      scanSkillInstallSourceMock.mockResolvedValueOnce({
        blocked: { code: "security_scan_blocked", reason: "blocked-test" },
      });
      try {
        const result = await installSkillFromClawHub({
          workspaceDir,
          slug: "agentreceipt",
        });
        expect(result.ok).toBe(false);
        if (result.ok) {
          throw new Error("expected scan block");
        }
        expect(result.error).toContain("blocked-test");
        expect(bumpSkillsSnapshotVersionMock).not.toHaveBeenCalled();
        const auditPath = path.join(workspaceDir, ".clawhub", "audit.jsonl");
        const auditRaw = await fs.readFile(auditPath, "utf8");
        const events = auditRaw
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line));
        const failure = events.find((entry) => entry.type === "install.failure");
        expect(failure).toBeDefined();
        expect(failure).toMatchObject({
          reason: "scan-blocked",
          slug: "agentreceipt",
        });
      } finally {
        await fs.rm(workspaceDir, { recursive: true, force: true });
      }
    });
  });

  it("uses search for browse-all skill discovery", async () => {
    searchClawHubSkillsMock.mockResolvedValueOnce([
      {
        score: 1,
        slug: "calendar",
        displayName: "Calendar",
        summary: "Calendar skill",
        version: "1.2.3",
        updatedAt: 123,
      },
    ]);

    await expect(searchSkillsFromClawHub({ limit: 20 })).resolves.toEqual([
      {
        score: 1,
        slug: "calendar",
        displayName: "Calendar",
        summary: "Calendar skill",
        version: "1.2.3",
        updatedAt: 123,
      },
    ]);
    expect(searchClawHubSkillsMock).toHaveBeenCalledWith({
      query: "*",
      limit: 20,
      baseUrl: undefined,
    });
    expect(listClawHubSkillsMock).not.toHaveBeenCalled();
  });
});
