/**
 * Install this plugin into the active DSH profile as a local `file:` bundle.
 *
 *   node install-local.mjs [--profile <path>] [--dry-run]
 *
 * Defaults to %USERPROFILE%/.dsh/profiles/desktop. It copies the plugin next to the
 * profile's other local plugins, backs up package.json, then adds the dependency and
 * the bundle row. Restart DSH afterwards (or use the plugin panel) to activate.
 */
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const profileArg = args.indexOf('--profile')
const profileRoot = resolve(
  profileArg >= 0 ? args[profileArg + 1] : join(homedir(), '.dsh', 'profiles', 'desktop'),
)

const bundleName = 'dsh-live-edits'
const target = join(profileRoot, 'plugins', bundleName)
const modulePath = join(profileRoot, 'node_modules', bundleName)

if (!existsSync(join(profileRoot, 'package.json'))) {
  console.error(`not a DSH profile: ${profileRoot}`)
  process.exit(1)
}

console.log(`profile : ${profileRoot}`)
console.log(`install : ${target}`)

if (dryRun) {
  console.log('dry run — nothing written')
  process.exit(0)
}

mkdirSync(dirname(target), { recursive: true })
cpSync(here, target, {
  recursive: true,
  filter: (source) => !source.includes('node_modules'),
})

const packagePath = join(profileRoot, 'package.json')
const raw = readFileSync(packagePath, 'utf8')
const profile = JSON.parse(raw)
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
writeFileSync(`${packagePath}.bak-${stamp}`, raw)

profile.dependencies = profile.dependencies || {}
profile.dependencies[bundleName] = `file:${target.replace(/\\/g, '/')}`

const bundles = (profile.dsh && profile.dsh.profile && profile.dsh.profile.bundles) || []
if (!bundles.includes(bundleName)) bundles.push(bundleName)
profile.dsh = profile.dsh || {}
profile.dsh.profile = profile.dsh.profile || {}
profile.dsh.profile.bundles = bundles

writeFileSync(packagePath, JSON.stringify(profile, null, 2) + '\n')

console.log(`dependency ${bundleName} -> file:${target.replace(/\\/g, '/')}`)
console.log(`bundles    ${bundles.join(', ')}`)
console.log(`backup     ${packagePath}.bak-${stamp}`)

// The profile resolver reads bundles from node_modules; a junction keeps the copy
// above as the single source of truth without running a full pnpm install.
if (existsSync(modulePath)) {
  try {
    if (!lstatSync(modulePath).isSymbolicLink()) rmSync(modulePath, { recursive: true, force: true })
  } catch (error) {
    rmSync(modulePath, { recursive: true, force: true })
  }
}
mkdirSync(dirname(modulePath), { recursive: true })
try {
  symlinkSync(target, modulePath, 'junction')
  console.log(`link       ${modulePath} -> ${target}`)
} catch (error) {
  console.warn(`link failed (${error.message}); copy the folder into node_modules manually`)
}

console.log('restart DSH (or reload from the plugin panel) to activate.')
