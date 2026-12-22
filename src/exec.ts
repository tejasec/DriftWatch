import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

function trustedBinaryDirs(): readonly string[] {
  const dirs = [
    dirname(process.execPath),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/usr/bin",
    "/bin",
  ];
  if (process.platform === "win32") {
    dirs.push("C:\\Program Files\\Git\\cmd", "C:\\Windows\\System32");
  }
  return dirs;
}

export function resolveExecutable(command: string): string {
  if (isAbsolute(command)) {
    return command;
  }
  const dirs = trustedBinaryDirs();
  for (const dir of dirs) {
    const candidate = join(dir, command);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Executable "${command}" not found in trusted directories: ${dirs.join(", ")}`
  );
}
