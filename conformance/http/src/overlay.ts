import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HTTP_DIR, type AppName } from "./config";

/**
 * A conformance overlay: the few routes the three starters do not share, written once per framework. `files/` is laid
 * over the starter, and `patches.json` lists the exact text edits that register the routes. Overlays are only ever
 * applied to the harness's own copies of an app, never to a clone or to the checkout of the TS starter.
 */
export interface Overlay {
  app: AppName;
  dir: string;
  /** Paths relative to the app root, for each file in `files/`. */
  files: string[];
  patches: Patch[];
  /** Changes whenever a file or patch does, so that a cached build is rebuilt. */
  hash: string;
}

export interface Patch {
  file: string;
  find: string;
  replace: string;
}

export const OVERLAYS_DIR = path.join(HTTP_DIR, "overlays");

function listRelative(root: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current).sort()) {
      const full = path.join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(path.relative(root, full));
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

export function loadOverlay(app: AppName, overlaysDir = OVERLAYS_DIR): Overlay {
  const dir = path.join(overlaysDir, app);
  const filesDir = path.join(dir, "files");
  const patchesFile = path.join(dir, "patches.json");
  if (!existsSync(filesDir) || !existsSync(patchesFile)) {
    throw new Error(`Overlay for ${app} not found: expected ${filesDir} and ${patchesFile}.`);
  }
  const patches = JSON.parse(readFileSync(patchesFile, "utf8")) as Patch[];
  for (const patch of patches) {
    if (!patch.file || typeof patch.find !== "string" || patch.find === "" || typeof patch.replace !== "string") {
      throw new Error(`${patchesFile}: every patch needs "file", a non-empty "find" and a "replace".`);
    }
  }
  const files = listRelative(filesDir);
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file);
    hash.update("\0");
    hash.update(readFileSync(path.join(filesDir, file)));
    hash.update("\0");
  }
  hash.update(JSON.stringify(patches));
  return { app, dir, files, patches, hash: hash.digest("hex").slice(0, 16) };
}

/** Lay `files/` over `dest`. */
export function copyOverlayFiles(overlay: Overlay, dest: string): void {
  for (const file of overlay.files) {
    const target = path.join(dest, file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(overlay.dir, "files", file), target);
  }
}

/** Remove what an earlier overlay added, so a build directory can be reused for a changed overlay. */
export function removeOverlayFiles(files: string[], dest: string): void {
  for (const file of files) rmSync(path.join(dest, file), { force: true });
}

/**
 * Apply each patch's text edit. A patch must match exactly once: when the upstream starter changes the lines a patch
 * hooks into, the run stops and says which patch to update, instead of silently leaving the overlay unregistered.
 */
export function applyOverlayPatches(overlay: Overlay, dest: string): void {
  const touched = new Map<string, string>();
  for (const patch of overlay.patches) {
    const file = path.join(dest, patch.file);
    if (!existsSync(file)) {
      throw new Error(`Overlay patch for ${overlay.app} targets ${patch.file}, which the starter no longer has. Update ${path.join(overlay.dir, "patches.json")}.`);
    }
    const source = touched.get(file) ?? readFileSync(file, "utf8");
    const occurrences = source.split(patch.find).length - 1;
    if (occurrences !== 1) {
      throw new Error(
        `Overlay patch for ${overlay.app} matches ${occurrences} time(s) in ${patch.file} (expected exactly 1). The upstream starter changed; update ${path.join(overlay.dir, "patches.json")}.\nLooking for:\n${patch.find}`,
      );
    }
    touched.set(file, source.replace(patch.find, () => patch.replace));
  }
  for (const [file, text] of touched) writeFileSync(file, text);
}
