// Rules for project files, shared by the server and the workbench client, so
// that a client never sends a file which the server has to reject.
export const maxProjectFiles = 100
export const maxProjectLength = 500_000

export const sampleFiles: Readonly<Record<string, string>> = {
  'README.md': '# Shared project\n\nEdit together.\n',
  'src/main.js': 'console.log("Hello collaborators")\n',
}

export const isProjectPath = (path: unknown): path is string =>
  typeof path === 'string' && path.length <= 200 && /^[\w. -]+(?:\/[\w. -]+)*$/.test(path) && !path.split('/').some(part => part === '..' || part === '.')

// A path cannot be a file for one participant and a folder for another one.
export const canAddProjectFile = (files: readonly string[], path: unknown): path is string =>
  isProjectPath(path) && files.length < maxProjectFiles && !files.some(file => file === path || file.startsWith(`${path}/`) || path.startsWith(`${file}/`))
