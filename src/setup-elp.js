const core = require('@actions/core')
const exec = require('@actions/exec')
const httpClient = require('@actions/http-client')
const toolCache = require('@actions/tool-cache')
const fs = require('node:fs/promises')
const path = require('path')
const semver = require('semver')

async function main() {
  prepareLocal()
  const elpVersion = getInput('elp-version', false) || 'latest'
  const elpTarball = getInput('elp-tarball', false)
  assertArchsPlatforms()
  if (elpTarball) {
    await installElpTarball(elpTarball)
  } else {
    await installElp(elpVersion)
  }
}

main().catch((error) => {
  core.setFailed(error.message)
})

async function installElp(elpVersion) {
  const otp = otpVersionRange(getInput('otp-version', false) || (await otpMajorMinor()))
  const release = await elpRelease(elpVersion)
  const build = elpBuild(release, otp)

  // We to this because tool-cache only likes semver
  const elpVersionForCache = semverFromELPVersion(release.tag)

  // One cache entry per Erlang/OTP build of a release
  const toolName = `elp-otp-${build.otp}`
  let cachePath = toolCache.find(toolName, elpVersionForCache)

  if (cachePath === '') {
    core.debug(
      `ELP ${release.tag} (cache version: '${elpVersionForCache}') is not cached as a tool`,
    )
    core.debug(`ELP download URL is '${build.url}'`)
    const file = await toolCache.downloadTool(build.url)
    const targetDir = await toolCache.extractTar(file)
    cachePath = await toolCache.cacheDir(targetDir, toolName, elpVersionForCache)
  } else {
    core.debug(`ELP ${release.tag} (cache version: '${elpVersionForCache}') is cached as a tool`)
  }

  await addToPath(cachePath)
}

// The release's tag (`latest` resolved) and its assets
async function elpRelease(elpVersion) {
  const repo = 'https://api.github.com/repos/WhatsApp/erlang-language-platform'
  const release = elpVersion === 'latest' ? 'latest' : `tags/${encodeURIComponent(elpVersion)}`
  const url = `${repo}/releases/${release}`
  const headers = { accept: 'application/vnd.github+json' }
  const token = getInput('github-token', false)
  if (token) {
    headers.authorization = `Bearer ${token}`
  }
  core.debug(`ELP release URL is '${url}'`)
  const client = new httpClient.HttpClient('setup-elp')
  let response
  try {
    response = await client.getJson(url, headers)
  } catch (error) {
    throw new Error(`Could not get ELP release '${elpVersion}' (${url}): ${error.message}`)
  }
  if (response.result === null) {
    throw new Error(`ELP release '${elpVersion}' not found (${url})`)
  }
  return {
    tag: response.result.tag_name,
    assets: response.result.assets.map((asset) => ({
      name: asset.name,
      url: asset.browser_download_url,
    })),
  }
}

// The Erlang/OTP version to pick the ELP build for, as a semver range, like `setup-beam`'s loose
// versions: e.g. `29` (any 29.x), `29.1`, `29.1.3`, `29.x`, `>27` or `latest`
function otpVersionRange(version) {
  const spec = version.replace(/^OTP-/, '').replace(/^(\d+\.\d+\.\d+)(?:\.\d+)+$/, '$1')
  const range = spec === 'latest' ? '*' : semver.validRange(spec, { loose: true })
  if (range === null) {
    throw new Error(`Unsupported Erlang/OTP version '${version}'`)
  }
  core.debug(`Erlang/OTP version '${version}' is range '${range}'`)
  return { version, range }
}

// The release's newest build matching the Erlang/OTP version range. A build for <major>.<minor>
// matches any <major>.<minor>.<patch>
function elpBuild(release, otp) {
  const prefix = elpTarGzPrefix()
  const builds = release.assets.flatMap((asset) => {
    const match = asset.name.startsWith(prefix)
      ? asset.name.slice(prefix.length).match(/^(\d+)\.(\d+)\.tar\.gz$/)
      : null
    return match
      ? [{ ...asset, otp: `${match[1]}.${match[2]}`, major: match[1], minor: match[2] }]
      : []
  })
  const build = builds
    .filter((build) => semver.intersects(`${build.otp}.x`, otp.range))
    .sort((a, b) => Number(b.major) - Number(a.major) || Number(b.minor) - Number(a.minor))[0]

  if (!build) {
    const available = builds.map((build) => build.otp).join(', ') || 'none'
    throw new Error(
      `ELP ${release.tag} has no build for Erlang/OTP ${otp.version} ` +
        `(${prefix}*.tar.gz). Erlang/OTP versions with a build: ${available}`,
    )
  }
  core.info(`Using the ELP ${release.tag} build for Erlang/OTP ${build.otp}`)
  core.debug(`ELP .tar.gz is '${build.name}'`)
  return build
}

// An ELP build that is not a release (e.g. built from a pull request), as a .tar.gz with the
// `elp` binary at its root, like the release assets. It is not cached: its content can change
// under the same name
async function installElpTarball(elpTarball) {
  core.debug(`Installing ELP from '${elpTarball}'`)
  const isUrl = /^https?:\/\//.test(elpTarball)
  const file = isUrl ? await toolCache.downloadTool(elpTarball) : elpTarball
  const targetDir = await toolCache.extractTar(file)
  await addToPath(targetDir)
}

async function addToPath(elpDir) {
  // We want a deterministic name per runner (helpful for self-hosted, for example)
  const runnerToolPath = path.join(process.env.RUNNER_TEMP, '.setup-elp', 'elp')
  await fs.cp(elpDir, runnerToolPath, { recursive: true })
  core.addPath(runnerToolPath)

  await reportInstalledELPVersion()
}

function semverFromELPVersion(elpVersion) {
  let [major, minor, patch, build] = elpVersion.split(/[-_]/).slice(0, 4)
  return `${Number(major)}.${Number(minor)}.${Number(patch)}+${Number(build) || 1}`
}

async function reportInstalledELPVersion() {
  const cmd = 'elp'
  const args = ['version']
  const version = await exec_(cmd, args)
  core.debug(`ELP installed version is '${version}'`)
}

function assertArchsPlatforms() {
  const knownArchsPlatforms = ['arm64:darwin', 'x64:darwin', 'arm64:linux', 'x64:linux']
  const archPlatform = `${arch()}:${platform()}`

  if (!knownArchsPlatforms.includes(archPlatform)) {
    const knownPlatformsPr = knownArchsPlatforms.join("', '")
    throw new Error(
      `Unknown <arch>:<platform> '${archPlatform}'. Must be one of ['${knownPlatformsPr}']`,
    )
  }
  core.debug(`<arch>:<platform> is '${archPlatform}'`)
}

function getInput(name, required) {
  const input = core.getInput(name, { required: required })
  core.debug(`input ${name} (required: ${required}) is '${input}'`)
  return input
}

function arch() {
  return process.arch
}

function platform() {
  return process.platform
}

function archToELPArch() {
  const elpArchs = {
    arm64: 'aarch64',
    x64: 'x86_64',
  }
  const elpArch = elpArchs[arch()]
  core.debug(`ELP arch. is '${elpArch}'`)
  return elpArch
}

function platformToELPPlatform() {
  const elpPlatforms = {
    linux: 'linux',
    darwin: 'macos',
  }
  const elpPlatform = elpPlatforms[platform()]
  core.debug(`ELP platform is '${elpPlatform}'`)
  return elpPlatform
}

function elpPlatformSuffix() {
  const elpPlatformSuffixes = {
    linux: 'unknown-linux-gnu',
    darwin: 'apple-darwin',
  }
  const elpPlatformSuffix = elpPlatformSuffixes[platform()]
  core.debug(`ELP platform suffix is '${elpPlatformSuffix}'`)
  return elpPlatformSuffix
}

async function otpMajorMinor() {
  const cmd = 'erl'
  const args = [
    '-eval',
    `
    Root = code:root_dir(),
    OTPRelease = erlang:system_info(otp_release),
    OTPVersionFile = filename:join([Root, "releases", OTPRelease, "OTP_VERSION"]),
    {ok, Version} = file:read_file(OTPVersionFile),
    io:fwrite(Version),
    halt().
    `,
    '-noshell',
  ]
  let otpMajorMinor = await exec_(cmd, args)
  const [major, minor] = otpMajorMinor.split('.').slice(0, 2)
  otpMajorMinor = `${major}.${minor}`
  core.debug(`Erlang/OTP <major>.<minor> is '${otpMajorMinor}'`)
  return otpMajorMinor
}

// The release assets' name, up to the Erlang/OTP <major>.<minor>
function elpTarGzPrefix() {
  const platform = platformToELPPlatform()
  const arch = archToELPArch()
  const suffix = elpPlatformSuffix()
  return `elp-${platform}-${arch}-${suffix}-otp-`
}

async function exec_(cmd, args) {
  let output = ''
  await exec.exec(cmd, args, {
    listeners: {
      stdout: (data) => {
        output += data.toString()
      },
    },
    silent: true,
  })
  return output.replace('\n', '')
}

function prepareLocal() {
  process.env.RUNNER_TOOL_CACHE = process.env.RUNNER_TOOL_CACHE || '/tmp'
  process.env.RUNNER_TEMP = process.env.RUNNER_TEMP || '/tmp'
}
