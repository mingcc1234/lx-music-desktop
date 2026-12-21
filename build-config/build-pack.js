/* eslint-disable no-template-curly-in-string */

const path = require('path')

// 打包所需工具（Electron 压缩包、NSIS、7zip 等）缓存到项目 .cache 目录，首次下载后后续打包直接复用，无需重新下载
const cacheDir = path.join(__dirname, '../.cache')
process.env.ELECTRON_BUILDER_CACHE ??= path.join(cacheDir, 'electron-builder')

const builder = require('electron-builder')
const beforePack = require('./build-before-pack')
const afterPack = require('./build-after-pack')

/**
* @type {import('electron-builder').Configuration}
* @see https://www.electron.build/configuration/configuration
*/
const options = {
  appId: 'cn.toside.music.desktop',
  productName: 'lx-music-desktop',
  beforePack,
  afterPack,
  // 原生依赖均使用预编译产物（better-sqlite3 由 beforePack 替换，bufferutil/utf-8-validate 为 N-API 预编译包），无需 node-gyp 重编，避免构建机缺少 Python/VS 编译环境时失败
  npmRebuild: false,
  electronDownload: {
    cache: path.join(cacheDir, 'electron'),
  },
  protocols: {
    name: 'lx-music-protocol',
    schemes: [
      'lxmusic',
    ],
  },
  directories: {
    buildResources: './resources',
    output: './build',
  },
  toolsets: {
    appimage: '1.0.3',
  },
  files: [
    '!node_modules/**/*',
    'node_modules/font-list',
    'node_modules/better-sqlite3/lib',
    'node_modules/better-sqlite3/package.json',
    'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
    'node_modules/electron-font-manager/index.js',
    'node_modules/electron-font-manager/package.json',
    'node_modules/electron-font-manager/build/Release/font_manager.node',
    'node_modules/node-gyp-build',
    'node_modules/bufferutil',
    'node_modules/utf-8-validate',
    'node_modules/onnxruntime-common/package.json',
    'node_modules/onnxruntime-common/dist/**/*',
    'node_modules/onnxruntime-node/package.json',
    'node_modules/onnxruntime-node/dist/**/*',
    'dist/**/*',
  ],
  asar: {
    smartUnpack: false,
  },
  asarUnpack: [
    'node_modules/onnxruntime-node/**/*',
  ],
  extraResources: [
    './licenses',
    { from: './models', to: 'models', filter: ['*.onnx'] },
    { from: './resources/ktv-apk', to: 'ktv-apk' },
    { from: './resources/music-source', to: 'music-source', filter: ['**/*', '!archive/**', '!archive'] },
  ],
  publish: [
    {
      provider: 'github',
      owner: 'lyswhut',
      repo: 'lx-music-desktop',
    },
  ],
}
/**
 * @type {import('electron-builder').Configuration}
 * @see https://www.electron.build/configuration/configuration
 */
const winOptions = {
  win: {
    icon: './resources/icons/icon.ico',
    legalTrademarks: 'lyswhut',
    // artifactName: '${productName}-v${version}-${env.ARCH}-${env.TARGET}.${ext}',
  },
  nsis: {
    oneClick: false,
    language: '2052',
    allowToChangeInstallationDirectory: true,
    // differentialPackage: true,
    license: './licenses/license.rtf',
    shortcutName: 'LX Music',
  },
}
/**
 * @type {import('electron-builder').Configuration}
 * @see https://www.electron.build/configuration/configuration
 */
const linuxOptions = {
  linux: {
    maintainer: 'lyswhut <lyswhut@qq.com>',
    // artifactName: '${productName}-${version}.${env.ARCH}.${ext}',
    icon: './resources/icons',
    category: 'Utility;AudioVideo;Audio;Player;Music;',
    desktop: {
      // https://www.electron.build/app-builder-lib.interface.linuxdesktopfile
      // https://www.electronjs.org/docs/latest/tutorial/linux-desktop-actions
      // https://specifications.freedesktop.org/desktop-entry-spec/latest/example.html
      // https://developer.gnome.org/documentation/guidelines/maintainer/integrating.html#desktop-files
      entry: {
        Name: 'LX Music',
        'Name[zh_CN]': 'LX Music',
        'Name[zh_TW]': 'LX Music',
        Encoding: 'UTF-8',
        MimeType: 'x-scheme-handler/lxmusic',
        StartupNotify: 'false',
      },
    },
  },
  appImage: {
    license: './licenses/license_zh.txt',
    category: 'Utility;AudioVideo;Audio;Player;Music;',
  },
}
/**
 * @type {import('electron-builder').Configuration}
 * @see https://www.electron.build/configuration/configuration
 */
const macOptions = {
  mac: {
    icon: './resources/icons/icon.icns',
    category: 'public.app-category.music',
    // artifactName: '${productName}-${version}.${ext}',
    extendInfo: {
      NSLocalNetworkUsageDescription: '此应用需要访问本地网络，以连接局域网中的设备和服务。',
    },
  },
  dmg: {
    window: {
      width: 530,
      height: 380,
    },
    contents: [
      {
        x: 140,
        y: 200,
      },
      {
        x: 390,
        y: 200,
        type: 'link',
        path: '/Applications',
      },
    ],
    title: 'LX Music v${version}',
  },
}

// win: {
// tagret: {
//   setup: ['nsis', '${productName}-v${version}-${env.ARCH}-Setup.${ext}'],
//   green: ['7z', '${productName}-v${version}-${env.ARCH}-green.${ext}'],
//   portable: ['portable', '${productName}-v${version}-${env.ARCH}-portable.${ext}'],
// },
// },
// linux: {
// platform: Platform.WINDOWS,
// arch: {
//   x64: builder.Arch.x64,
//   arm64: builder.Arch.arm64,
//   armv7l: builder.Arch.armv7l,
// },
// tagret: {
//   deb: ['deb', '${productName}_${version}_${env.ARCH}.${ext}'],
//   appImage: ['AppImage', '${productName}_${version}_${env.ARCH}.${ext}'],
//   pacman: ['pacman', '${productName}_${version}_${env.ARCH}.${ext}'],
//   rpm: ['rpm', '${productName}-${version}.${env.ARCH}.${ext}'],
// },
// },
// mac: {
// arch: {
//   x64: builder.Arch.x64,
//   x86: builder.Arch.ia32,
//   arm64: builder.Arch.arm64,
// },
// tagret: {
//   dmg: ['dmg', '${productName}-${version}-${env.ARCH}.${ext}'],
// },
// },

const createTarget = {
  /**
   *
   * @param {*} arch
   * @param {*} packageType
   * @returns {{ buildOptions: import('electron-builder').CliOptions, options: import('electron-builder').Configuration }}
   */
  win(arch, packageType) {
    switch (packageType) {
      case 'setup':
        winOptions.artifactName = `\${productName}-v\${version}-${arch}-Setup.\${ext}`
        return {
          buildOptions: { win: ['nsis'] },
          options: winOptions,
        }
      case 'green':
        winOptions.artifactName = `\${productName}-v\${version}-win_${arch}-green.\${ext}`
        return {
          buildOptions: { win: ['7z'] },
          options: winOptions,
        }
      case 'win7_setup':
        winOptions.artifactName = `\${productName}-v\${version}-win7_${arch}-Setup.\${ext}`
        return {
          buildOptions: { win: ['nsis'] },
          options: winOptions,
        }
      case 'win7_green':
        winOptions.artifactName = `\${productName}-v\${version}-win7_${arch}-green.\${ext}`
        return {
          buildOptions: { win: ['7z'] },
          options: winOptions,
        }
      case 'portable':
        winOptions.artifactName = `\${productName}-v\${version}-${arch}-portable.\${ext}`
        return {
          buildOptions: { win: ['portable'] },
          options: winOptions,
        }
      default: throw new Error('Unknown package type: ' + packageType)
    }
  },
  /**
   *
   * @param {*} arch
   * @param {*} packageType
   * @returns {{ buildOptions: import('electron-builder').CliOptions, options: import('electron-builder').Configuration }}
   */
  linux(arch, packageType) {
    switch (packageType) {
      case 'deb':
        linuxOptions.artifactName = `\${productName}_\${version}_${arch == 'x64' ? 'amd64' : arch}.\${ext}`
        return {
          buildOptions: { linux: ['deb'] },
          options: linuxOptions,
        }
      case 'appImage':
        linuxOptions.artifactName = `\${productName}_\${version}_${arch}.\${ext}`
        return {
          buildOptions: { linux: ['AppImage'] },
          options: linuxOptions,
        }
      case 'pacman':
        linuxOptions.artifactName = `\${productName}_\${version}_${arch}.\${ext}`
        return {
          buildOptions: { linux: ['pacman'] },
          options: linuxOptions,
        }
      case 'rpm':
        linuxOptions.artifactName = `\${productName}-\${version}.${arch}.\${ext}`
        return {
          buildOptions: { linux: ['rpm'] },
          options: linuxOptions,
        }
      default: throw new Error('Unknown package type: ' + packageType)
    }
  },
  /**
   *
   * @param {*} arch
   * @param {*} packageType
   * @returns {{ buildOptions: import('electron-builder').CliOptions, options: import('electron-builder').Configuration }}
   */
  mac(arch, packageType) {
    switch (packageType) {
      case 'dmg':
        macOptions.artifactName = `\${productName}-\${version}-${arch}.\${ext}`
        return {
          buildOptions: { mac: ['dmg'] },
          options: macOptions,
        }
      default: throw new Error('Unknown package type: ' + packageType)
    }
  },
}

/**
 *
 * @param {'win' | 'mac' | 'linux' | 'dir'} target 构建目标平台
 * @param {'x86_64' | 'x64' | 'x86' | 'arm64' | 'armv7l'} arch 包架构
 * @param {*} packageType 包类型
 * @param {'onTagOrDraft' | 'always' | 'never'} publishType 发布类型
 */
// onnxruntime-node 的各平台原生库：只打包当前构建目标对应的目录，避免包体暴增
const getOrtNativeFiles = (target, arch) => {
  const platformMap = { win: 'win32', mac: 'darwin', linux: 'linux' }
  const archMap = { x64: 'x64', x86_64: 'x64', ia32: 'ia32', x86: 'ia32', arm64: 'arm64', armv7l: 'arm' }
  const allowed = {
    win32: ['x64', 'arm64'],
    darwin: ['arm64'],
    linux: ['x64', 'arm64'],
  }
  const platform = platformMap[target] ?? process.platform
  const ortArch = arch ? (archMap[arch] ?? arch) : process.arch
  if (!allowed[platform]?.includes(ortArch)) return []
  return [`node_modules/onnxruntime-node/bin/napi-v6/${platform}/${ortArch}/**/*`]
}

const build = async(target, arch, packageType, publishType) => {
  const ortFiles = getOrtNativeFiles(target, arch)
  if (target == 'dir') {
    await builder.build({
      dir: true,
      config: { ...options, files: [...options.files, ...ortFiles], ...winOptions, ...linuxOptions, ...macOptions },
    })
    return []
  }
  const targetInfo = createTarget[target](arch, packageType)
  // Promise is returned
  const artifacts = await builder.build({
    ...targetInfo.buildOptions,
    publish: publishType ?? 'never',
    x64: arch == 'x64' || arch == 'x86_64',
    ia32: arch == 'x86' || arch == 'x86_64',
    arm64: arch == 'arm64',
    armv7l: arch == 'armv7l',
    config: { ...options, files: [...options.files, ...ortFiles], ...targetInfo.options },
  })
  return (artifacts ?? []).filter(file => !file.endsWith('.blockmap'))
}

const params = {}

for (const param of process.argv.slice(2)) {
  const [name, value] = param.split('=')
  params[name] = value
}

if (params.target == null) throw new Error('Missing target')
if (params.target != 'dir' && params.arch == null) throw new Error('Missing arch')
if (params.target != 'dir' && params.type == null) throw new Error('Missing type')

const main = async() => {
  console.log(params.target, params.arch, params.type, params.publish ?? '')
  const outputs = []
  if (params.target == 'dir') {
    await build('dir')
  }
  else {
    // type 支持用逗号分隔多个目标（如 setup,green），全部打包完成后统一输出产物路径
    for (const type of params.type.split(',').map(t => t.trim()).filter(Boolean)) {
      outputs.push(...await build(params.target, params.arch, type, params.publish))
    }
  }
  if (outputs.length > 0) {
    console.log('\n打包成功，输出文件：')
    for (const file of outputs) console.log(`  ${file}`)
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
