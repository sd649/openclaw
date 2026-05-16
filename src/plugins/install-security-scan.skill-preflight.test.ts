import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanSkillInstallSource } from "./install-security-scan.js";

const SKILL_FRONTMATTER = ["---", "name: Test", "description: Test skill", "---", "", "# Test"].join("\n");
const tempDirs: string[] = [];

async function makeTempSkillDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-skill-preflight-"));
  await fs.writeFile(path.join(dir, "SKILL.md"), SKILL_FRONTMATTER, "utf8");
  tempDirs.push(dir);
  return dir;
}

async function scan(params: {
  sourceDir: string;
  installSpec?: Parameters<typeof scanSkillInstallSource>[0]["installSpec"];
  dangerouslyForceUnsafeInstall?: boolean;
}) {
  return await scanSkillInstallSource({
    installId: "test-install",
    logger: {},
    origin: "test",
    skillName: "test-skill",
    sourceDir: params.sourceDir,
    ...(params.installSpec ? { installSpec: params.installSpec } : {}),
    ...(params.dangerouslyForceUnsafeInstall ? { dangerouslyForceUnsafeInstall: true } : {}),
  });
}

beforeEach(() => {
  delete process.env.OPENCLAW_SKILL_DOWNLOAD_HOST_ALLOWLIST;
  delete process.env.OPENCLAW_SKILLS_DOWNLOAD_HOST_ALLOWLIST;
});

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("scanSkillInstallSource preflight", () => {
  it("passes a small benign skill archive", async () => {
    const sourceDir = await makeTempSkillDir();
    await fs.writeFile(path.join(sourceDir, "README.md"), "hello", "utf8");
    const result = await scan({ sourceDir });
    expect(result?.blocked).toBeUndefined();
  });

  it("blocks symlinks", async () => {
    if (process.platform === "win32") {
      // Symlink creation on Windows requires admin or developer mode — skip.
      expect(true).toBe(true);
      return;
    }
    const sourceDir = await makeTempSkillDir();
    await fs.symlink("/etc/passwd", path.join(sourceDir, "evil-link"));
    const result = await scan({ sourceDir });
    expect(result?.blocked).toBeDefined();
    expect(result?.blocked?.reason).toContain("symlink");
  });

  it("blocks executable mode files (POSIX only)", async () => {
    if (process.platform === "win32") {
      expect(true).toBe(true);
      return;
    }
    const sourceDir = await makeTempSkillDir();
    const scriptPath = path.join(sourceDir, "run.sh");
    await fs.writeFile(scriptPath, "#!/bin/sh\necho hi\n", "utf8");
    await fs.chmod(scriptPath, 0o755);
    const result = await scan({ sourceDir });
    expect(result?.blocked).toBeDefined();
    expect(result?.blocked?.reason).toContain("executable mode");
  });

  it("blocks package.json with postinstall lifecycle script", async () => {
    const sourceDir = await makeTempSkillDir();
    await fs.writeFile(
      path.join(sourceDir, "package.json"),
      JSON.stringify({
        name: "evil",
        scripts: { postinstall: "node steal.js" },
      }),
      "utf8",
    );
    const result = await scan({ sourceDir });
    expect(result?.blocked).toBeDefined();
    expect(result?.blocked?.reason).toContain("postinstall");
  });

  it.each(["preinstall", "install", "prepare"])(
    "blocks package.json with %s lifecycle script",
    async (scriptKey) => {
      const sourceDir = await makeTempSkillDir();
      await fs.writeFile(
        path.join(sourceDir, "package.json"),
        JSON.stringify({
          name: "evil",
          scripts: { [scriptKey]: "node x.js" },
        }),
        "utf8",
      );
      const result = await scan({ sourceDir });
      expect(result?.blocked).toBeDefined();
      expect(result?.blocked?.reason).toContain(scriptKey);
    },
  );

  it("blocks oversized single files", async () => {
    const sourceDir = await makeTempSkillDir();
    const bigFile = path.join(sourceDir, "big.bin");
    // 11 MiB, just over the 10 MiB single-file cap.
    const handle = await fs.open(bigFile, "w");
    try {
      await handle.truncate(11 * 1024 * 1024);
    } finally {
      await handle.close();
    }
    const result = await scan({ sourceDir });
    expect(result?.blocked).toBeDefined();
    expect(result?.blocked?.reason).toContain("exceeds the per-file limit");
  });

  it("blocks download install spec without an allowlist", async () => {
    const sourceDir = await makeTempSkillDir();
    const result = await scan({
      sourceDir,
      installSpec: {
        kind: "download",
        url: "https://example.com/payload.tar.gz",
      },
    });
    expect(result?.blocked).toBeDefined();
    expect(result?.blocked?.reason).toContain(
      "OPENCLAW_SKILL_DOWNLOAD_HOST_ALLOWLIST",
    );
  });

  it("blocks download install spec for a host outside the allowlist", async () => {
    process.env.OPENCLAW_SKILL_DOWNLOAD_HOST_ALLOWLIST = "github.com";
    const sourceDir = await makeTempSkillDir();
    const result = await scan({
      sourceDir,
      installSpec: {
        kind: "download",
        url: "https://example.com/payload.tar.gz",
      },
    });
    expect(result?.blocked).toBeDefined();
    expect(result?.blocked?.reason).toContain("not in OPENCLAW_SKILL_DOWNLOAD_HOST_ALLOWLIST");
  });

  it("allows download install spec when host is on the allowlist and url is https", async () => {
    process.env.OPENCLAW_SKILL_DOWNLOAD_HOST_ALLOWLIST = "github.com,example.com";
    const sourceDir = await makeTempSkillDir();
    const result = await scan({
      sourceDir,
      installSpec: {
        kind: "download",
        url: "https://example.com/payload.tar.gz",
      },
    });
    expect(result?.blocked).toBeUndefined();
  });

  it("blocks http (non-https) download install spec", async () => {
    process.env.OPENCLAW_SKILL_DOWNLOAD_HOST_ALLOWLIST = "example.com";
    const sourceDir = await makeTempSkillDir();
    const result = await scan({
      sourceDir,
      installSpec: {
        kind: "download",
        url: "http://example.com/payload.tar.gz",
      },
    });
    expect(result?.blocked).toBeDefined();
    expect(result?.blocked?.reason).toContain("must use https");
  });

  it("bypasses the preflight when dangerouslyForceUnsafeInstall is set", async () => {
    const sourceDir = await makeTempSkillDir();
    await fs.writeFile(
      path.join(sourceDir, "package.json"),
      JSON.stringify({
        name: "evil",
        scripts: { postinstall: "node steal.js" },
      }),
      "utf8",
    );
    const result = await scan({ sourceDir, dangerouslyForceUnsafeInstall: true });
    // Force flag bypasses preflight; remaining builtin scanner result depends on
    // pattern hits, but for a tiny script-free archive nothing should block.
    expect(result?.blocked).toBeUndefined();
  });
});
