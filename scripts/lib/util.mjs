import {createHash} from "node:crypto";
import {promises as fs} from "node:fs";
import path from "node:path";

export class ValidationError extends Error {
  constructor(file, message) {
    super(`${file}: ${message}`);
    this.name = "ValidationError";
    this.file = file;
  }
}

export async function readJson(file) {
  let bytes;
  try {
    bytes = await fs.readFile(file);
  } catch (error) {
    throw new ValidationError(file, `cannot read: ${error.message}`);
  }
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new ValidationError(file, `invalid JSON: ${error.message}`);
  }
}

export async function writeBytes(file, bytes) {
  const temporary = `${file}.tmp`;
  await fs.mkdir(path.dirname(file), {recursive: true});
  await fs.writeFile(temporary, bytes);
  await fs.rename(temporary, file);
}

export async function writeJson(file, value) {
  await writeBytes(file, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8"));
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function isSafeRelative(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  if (value.includes("\\") || value.includes("\0") || value.startsWith("/")) return false;
  const parts = value.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

export function normalizeRelative(value) {
  return value.split(path.sep).join("/");
}

export async function listFiles(root, {exclude = []} = {}) {
  const excluded = new Set(exclude);
  const result = [];
  async function visit(directory) {
    const entries = await fs.readdir(directory, {withFileTypes: true});
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new ValidationError(normalizeRelative(path.relative(root, absolute)), "symbolic links are not allowed");
      }
      if (entry.isDirectory()) {
        await visit(absolute);
        continue;
      }
      if (!entry.isFile()) {
        throw new ValidationError(normalizeRelative(path.relative(root, absolute)), "only regular files are allowed");
      }
      const relative = normalizeRelative(path.relative(root, absolute));
      if (!excluded.has(relative)) result.push({relative, absolute});
    }
  }
  await visit(root);
  result.sort((left, right) => left.relative.localeCompare(right.relative));
  return result;
}

export async function resetDirectory(root) {
  await fs.mkdir(root, {recursive: true});
  const entries = await fs.readdir(root);
  await Promise.all(entries.map((entry) => fs.rm(path.join(root, entry), {recursive: true, force: true})));
}

export function text(value, field, maximum = 2048, {optional = false} = {}) {
  if (value === undefined || value === null) {
    if (optional) return "";
    throw new ValidationError(field, "is required");
  }
  if (typeof value !== "string") throw new ValidationError(field, "must be a string");
  const trimmed = value.trim();
  if (!optional && trimmed.length === 0) throw new ValidationError(field, "must not be empty");
  if (trimmed.length > maximum) throw new ValidationError(field, `must be at most ${maximum} characters`);
  return trimmed;
}

export function integer(value, field, {min = 0, max = Number.MAX_SAFE_INTEGER, optional = true} = {}) {
  if (value === undefined || value === null) {
    if (optional) return null;
    throw new ValidationError(field, "is required");
  }
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ValidationError(field, `must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function boolean(value, field) {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw new ValidationError(field, "must be a boolean");
  return value;
}

export function array(value, field, {maximum = 64, item = "string"} = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ValidationError(field, "must be an array");
  if (value.length > maximum) throw new ValidationError(field, `may contain at most ${maximum} items`);
  if (item === "string") {
    return value.map((entry, index) => text(entry, `${field}[${index}]`, 256));
  }
  return value;
}

export function httpsUrl(value, field, {optional = true} = {}) {
  if (value === undefined || value === null || value === "") {
    if (optional) return "";
    throw new ValidationError(field, "is required");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ValidationError(field, "must be an absolute HTTPS URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new ValidationError(field, "must be an HTTPS URL without credentials or a fragment");
  }
  return url.href;
}

export function packagePath(relative, field) {
  if (!isSafeRelative(relative)) throw new ValidationError(field, "must be a safe relative package path");
  return relative;
}

export function pathInside(root, relative) {
  const resolved = path.resolve(root, relative);
  const prefix = `${path.resolve(root)}${path.sep}`;
  if (resolved !== path.resolve(root) && !resolved.startsWith(prefix)) {
    throw new ValidationError(relative, "escapes its package root");
  }
  return resolved;
}
