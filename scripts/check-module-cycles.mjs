import { readdir } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { API } from 'typescript/unstable/sync'

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url))
const sourceRoot = join(repositoryRoot, 'src')
const sourceExtensions = ['.ts', '.tsx', '.mts', '.cts']
const javascriptSpecifierExtensions = new Map([
  ['.js', sourceExtensions],
  ['.jsx', ['.tsx']],
  ['.mjs', ['.mts']],
  ['.cjs', ['.cts']],
])

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name)
      return entry.isDirectory() ? sourceFiles(path) : [path]
    }),
  )
  return nested
    .flat()
    .filter((path) => sourceExtensions.includes(extname(path)))
    .sort()
}

function isRelativeSpecifier(specifier) {
  return (
    specifier === '.' ||
    specifier === '..' ||
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  )
}

function candidatesFor(raw) {
  const extension = extname(raw)
  if (sourceExtensions.includes(extension)) return [raw]

  const mappedExtensions =
    javascriptSpecifierExtensions.get(extension) ??
    (extension === '' ? sourceExtensions : undefined)
  if (!mappedExtensions) return []

  const base = extension === '' ? raw : raw.slice(0, -extension.length)
  return [
    ...mappedExtensions.map((candidateExtension) => `${base}${candidateExtension}`),
    ...mappedExtensions.map((candidateExtension) => join(base, `index${candidateExtension}`)),
  ]
}

function resolveSpecifier(importer, specifier, modules, root) {
  if (!isRelativeSpecifier(specifier)) return undefined
  const raw = resolve(dirname(importer), specifier)
  const target = candidatesFor(raw).find((candidate) => modules.has(candidate))
  if (!target) {
    throw new Error(
      `Unresolved relative TypeScript import: ${displayPath(root, importer)} -> ${specifier}`,
    )
  }
  return target
}

function displayPath(root, path) {
  const value = relative(root, path)
  return value === '' ? '.' : value
}

function moduleSpecifiers(sourceFile) {
  return sourceFile.imports.map((specifier) => specifier.text)
}

function graphFromFiles(files, root, specifiersForFile) {
  if (files.length === 0) throw new Error('Module graph scan found zero TypeScript modules')
  const modules = new Set(files)
  const graph = new Map(files.map((file) => [file, new Set()]))
  for (const file of files) {
    for (const specifier of specifiersForFile(file)) {
      const target = resolveSpecifier(file, specifier, modules, root)
      if (target) graph.get(file).add(target)
    }
  }
  return graph
}

async function moduleGraph() {
  const files = await sourceFiles(sourceRoot)
  const api = new API({ cwd: repositoryRoot })
  let snapshot
  try {
    snapshot = api.updateSnapshot({ openProjects: [join(repositoryRoot, 'tsconfig.json')] })
    const project = snapshot
      .getProjects()
      .find((candidate) => candidate.program.getSourceFileNames().includes(files[0]))
    if (!project) throw new Error('TypeScript project does not include the src tree')
    return graphFromFiles(files, repositoryRoot, (file) => {
      const sourceFile = project.program.getSourceFile(file)
      if (!sourceFile)
        throw new Error(`TypeScript project did not parse ${displayPath(repositoryRoot, file)}`)
      return moduleSpecifiers(sourceFile)
    })
  } finally {
    snapshot?.dispose()
    api.close()
  }
}

function cyclicComponents(graph) {
  let nextIndex = 0
  const indices = new Map()
  const lowLinks = new Map()
  const stack = []
  const onStack = new Set()
  const components = []

  function visit(node) {
    indices.set(node, nextIndex)
    lowLinks.set(node, nextIndex)
    nextIndex += 1
    stack.push(node)
    onStack.add(node)
    for (const target of graph.get(node)) {
      if (!indices.has(target)) {
        visit(target)
        lowLinks.set(node, Math.min(lowLinks.get(node), lowLinks.get(target)))
      } else if (onStack.has(target)) {
        lowLinks.set(node, Math.min(lowLinks.get(node), indices.get(target)))
      }
    }
    if (lowLinks.get(node) !== indices.get(node)) return
    const component = []
    let member
    do {
      member = stack.pop()
      onStack.delete(member)
      component.push(member)
    } while (member !== node)
    component.sort()
    if (component.length > 1 || graph.get(component[0]).has(component[0])) {
      components.push(component)
    }
  }

  for (const node of graph.keys()) if (!indices.has(node)) visit(node)
  return components.sort((left, right) => left[0].localeCompare(right[0]))
}

function edgeCount(graph) {
  return [...graph.values()].reduce((total, targets) => total + targets.size, 0)
}

function cycleReport(graph, components, root) {
  const lines = [
    `Module graph: modules=${graph.size}; edges=${edgeCount(graph)}; cyclicSccs=${components.length}`,
  ]
  for (const [index, component] of components.entries()) {
    lines.push(`SCC ${index + 1} (size=${component.length}):`)
    for (const member of component) lines.push(`  ${displayPath(root, member)}`)
    const members = new Set(component)
    lines.push('  internal edges:')
    for (const source of component) {
      for (const target of graph.get(source)) {
        if (members.has(target)) {
          lines.push(`    ${displayPath(root, source)} -> ${displayPath(root, target)}`)
        }
      }
    }
  }
  return lines.join('\n')
}

function assertAcyclic(graph, label, root) {
  const components = cyclicComponents(graph)
  if (components.length > 0) {
    throw new Error(`${label} contains module cycles\n${cycleReport(graph, components, root)}`)
  }
  return components
}

async function main() {
  const graph = await moduleGraph()
  const components = assertAcyclic(graph, 'src', repositoryRoot)
  process.stdout.write(`${cycleReport(graph, components, repositoryRoot)}\n`)
}

try {
  await main()
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
