import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canAddProjectFile, isProjectPath, maxProjectFiles } from '../src/project-files.ts'

test('project paths are relative and stay inside the project', () => {
  for (const path of ['index.html', 'src/a b/main-1.js', '.gitignore']) assert.equal(isProjectPath(path), true, path)
  for (const path of ['', '/a', 'a/', 'a//b', '..', 'a/../b', './a', 'ü.html', 'a\\b', 'a'.repeat(201), undefined, 1]) assert.equal(isProjectPath(path), false, String(path))
})
test('a new file must not exist, replace a folder or be inside of a file', () => {
  const files = ['README.md', 'src/main.js']
  assert.equal(canAddProjectFile(files, 'src/index.html'), true)
  assert.equal(canAddProjectFile(files, 'src/main.jsx'), true)
  for (const path of ['README.md', 'src', 'README.md/a']) assert.equal(canAddProjectFile(files, path), false, path)
})
test('the number of project files is limited', () => {
  const files = Array.from({ length: maxProjectFiles }, (_, index) => `${index}.txt`)
  assert.equal(canAddProjectFile(files, 'new.txt'), false)
  assert.equal(canAddProjectFile(files.slice(1), 'new.txt'), true)
})
