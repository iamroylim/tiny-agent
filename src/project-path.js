export const fileLimit = 200
export const fileBytes = 256 * 1024
export const projectBytes = 2 * 1024 * 1024
export const pathBytes = 512
const encoder = new TextEncoder()
const segment = /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_. -]*$/u
const reserved = new Set([...Object.getOwnPropertyNames(Object.prototype).map(name => name.toLowerCase()),
  'prototype', 'node_modules'])
const privateName = /^(?:secrets?|credentials?|passwords?|tokens?|private[-_ ]?keys?|service[-_ ]?accounts?|id_(?:rsa|dsa|ecdsa|ed25519))(?:[._ -]|$)/i
const deviceName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i
const fileType = /\.(?:[cm]?[jt]s|[jt]sx|jsonc?|mdx?|markdown|txt|ya?ml|toml|ini|cfg|xml|html?|css|scss|sass|less|svg|csv|tsv|sql|graphql|gql|py|go|mod|sum|rs|rb|php|java|kt[s]?|swift|c|cc|cpp|h|hpp|cs|vue|svelte|sh|bash|zsh|ps1|lua|r|dart|rst|adoc|proto|gradle)$/i
const plainName = /^(?:readme|license|licence|copying|notice|authors|changelog|makefile|dockerfile|containerfile|gemfile|rakefile|procfile)$/i

/** @param {string} path */
export function isProjectPath(path) {
  return path.length <= pathBytes && encoder.encode(path).length <= pathBytes &&
    !/[\p{C}\p{Default_Ignorable_Code_Point}]/u.test(path) &&
    path.split('/').every(part => segment.test(part) && !/[. ]$/.test(part) &&
      encoder.encode(part).length <= 255 && !reserved.has(part.toLowerCase()) &&
      !privateName.test(part) && !deviceName.test(part))
}

/** @param {string} path */
export function isFilePath(path) {
  return isProjectPath(path) && (fileType.test(path) || plainName.test(path.split('/').at(-1) ?? ''))
}
