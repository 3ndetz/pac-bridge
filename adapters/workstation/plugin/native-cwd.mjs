// Git Bash reports /d/project, but Windows filesystem APIs require D:/project.
// Normalize only the cwd passed to the native process, never command text or Linux paths.
export function nativeCwd(cwd, platform = process.platform) {
  if (platform !== 'win32' || typeof cwd !== 'string') return cwd;
  return cwd.replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`);
}
