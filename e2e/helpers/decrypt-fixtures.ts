import { execFileSync, execSync } from "child_process";
import fs from "fs";
import path from "path";

const E2E_DIR = path.resolve(__dirname, "..");
const ENC_FILE = path.resolve(E2E_DIR, "fixtures", "e2e-images.zip.enc");

/** Test images; E2E_IMAGE_DIR points at a local set instead of the fixtures. */
export const IMAGE_DIR = process.env.E2E_IMAGE_DIR
  ? path.resolve(process.env.E2E_IMAGE_DIR)
  : path.resolve(E2E_DIR, ".tmp-images");

/**
 * Decrypt and extract test images from the encrypted fixture zip.
 * Requires the E2E_IMAGE_KEY environment variable.
 * Skips if images are already extracted.
 */
export function ensureTestImages(): string {
  // Already extracted — skip
  if (fs.existsSync(IMAGE_DIR) && fs.readdirSync(IMAGE_DIR).length > 0) {
    console.log(`[fixtures] Test images already present at ${IMAGE_DIR}`);
    return IMAGE_DIR;
  }

  const key = process.env.E2E_IMAGE_KEY;
  if (!key) {
    throw new Error(
      "E2E_IMAGE_KEY environment variable is required to decrypt test images.\n" +
        "Set it to run E2E tests locally, or add it as a GitHub Actions secret for CI.",
    );
  }

  if (!fs.existsSync(ENC_FILE)) {
    throw new Error(
      `Encrypted fixture file not found at ${ENC_FILE}.\n` +
        "Make sure you have the e2e/fixtures/e2e-images.zip.enc file (tracked via Git LFS).",
    );
  }

  console.log("[fixtures] Decrypting test images...");
  fs.mkdirSync(IMAGE_DIR, { recursive: true });

  const tmpZip = path.resolve(E2E_DIR, ".tmp-e2e-images.zip");
  try {
    // Decrypt — use -pass env: to avoid shell injection
    execSync(
      `openssl enc -aes-256-cbc -d -pbkdf2 -in "${ENC_FILE}" -out "${tmpZip}" -pass env:E2E_IMAGE_KEY`,
      { stdio: "inherit" },
    );

    // Extract — unzip on Unix; on Windows the bsdtar that ships in System32, which reads zips.
    // Not PowerShell's Expand-Archive: launched from pwsh (as on GitHub's runners), Windows
    // PowerShell loads pwsh's Archive module, which fails on .NET Framework and still exits 0.
    // Not a bare `tar` either: on PATH that can be Git's GNU tar, which can't read a zip.
    if (process.platform === "win32") {
      const tar = path.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "tar.exe",
      );
      execFileSync(tar, ["-xf", tmpZip, "-C", IMAGE_DIR], { stdio: "inherit" });
    } else {
      execFileSync("unzip", ["-o", tmpZip, "-d", IMAGE_DIR], {
        stdio: "inherit",
      });
    }

    // An extractor that fails quietly would otherwise surface later as "No images found".
    if (fs.readdirSync(IMAGE_DIR).length === 0) {
      throw new Error(`Extracting ${tmpZip} left ${IMAGE_DIR} empty`);
    }
    console.log(`[fixtures] Test images extracted to ${IMAGE_DIR}`);
  } finally {
    // Clean up temp zip
    if (fs.existsSync(tmpZip)) {
      fs.unlinkSync(tmpZip);
    }
  }

  return IMAGE_DIR;
}
