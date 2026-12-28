import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createSecureContext } from 'node:tls'

const HOST = 'android-studio/host-v1'
const PHONES = 'android-studio/phones-v1'
export const digestPattern = /^[a-f0-9]{64}$/
export const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

// Only constant code is executed. Private material is never in argv, a file,
// a process environment variable or an error delivered to the UI.
const common = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
function Seal([byte[]]$bytes) {
  [Console]::Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,'CurrentUser')))
}
`
const scripts = {
  generate: `
  $key = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=DSH Android Studio', $key, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $now = [DateTimeOffset]::UtcNow
  $certificate = $request.CreateSelfSigned($now.AddDays(-1), $now.AddYears(5))
  try { Seal ($certificate.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, '')) }
  finally { $certificate.Dispose(); $key.Dispose() }
  `,
  seal: 'Seal ([Convert]::FromBase64String([Console]::In.ReadToEnd()))',
  open: `
  $data = [Convert]::FromBase64String([Console]::In.ReadToEnd())
  $bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($data,$null,'CurrentUser')
  [Console]::OpenStandardOutput().Write($bytes,0,$bytes.Length)
  `,
}

export function windowsKey(operation, input = '', signal) {
  if (process.platform !== 'win32' || !Object.hasOwn(scripts, operation)) {
    throw new Error('此版需要 Windows 和当前用户的系统密钥保护。')
  }
  const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', common + scripts[operation]]
    const child = execFile(exe, args, { windowsHide: true, encoding: 'buffer', timeout: 12000, maxBuffer: 65536, signal }, (error, out) => {
      if (error || !out.length) return reject(new Error('无法使用 Windows 密钥保护。请检查当前 Windows 账户和 PowerShell。'))
      resolve(operation === 'open' ? out : out.toString('ascii'))
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

export async function hostContext(store, signal) {
  let pfx
  try {
    const record = await store.modifyRecord(HOST, async current => {
      if (current) return undefined
      return { kind: 'grant', payload: { sealed: await windowsKey('generate', '', signal) } }
    })
    const sealed = record?.payload?.sealed
    if (typeof sealed !== 'string' || !sealed || sealed.length > 32768) throw new Error()
    pfx = await windowsKey('open', sealed, signal)
    return createSecureContext({ pfx, passphrase: '', minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' })
  } catch {
    throw new Error('电脑身份不可用。请确认 Windows 账户、系统密钥保护和 DSH 凭据服务可用。')
  } finally {
    pfx?.fill(0)
  }
}

function records(record) {
  if (!record) return []
  const rows = record.payload?.phones
  if (record.kind !== 'grant' || !Array.isArray(rows) || rows.some(row =>
    !row || !uuidPattern.test(row.id) || !digestPattern.test(row.pin) || typeof row.model !== 'string'
  ) || new Set(rows.map(r => r.id)).size !== rows.length || new Set(rows.map(r => r.pin)).size !== rows.length) {
    throw new Error('绑定记录异常，请检查 DSH 凭据存储，不能自动覆盖。')
  }
  return rows
}

// Transport IDs, model names, addresses, and the temporary grant are never
// used to re-identify a phone. Only a verified certificate pin can do that.
export class Registry {
  constructor(store) { this.store = store }
  async list() { return records(await this.store.readRecord(PHONES)) }
  async remember(pin, model) {
    if (!digestPattern.test(pin) || typeof model !== 'string') throw new Error('设备身份无效。')
    const result = await this.store.modifyRecord(PHONES, async current => {
      const rows = records(current)
      if (rows.some(row => row.pin === pin)) return undefined
      const phone = { pin, model, id: randomUUID() }
      return { kind: 'grant', payload: { phones: [...rows, phone] } }
    })
    const row = records(result).find(r => r.pin === pin)
    if (!row) throw new Error('未能保存设备绑定。')
    return row
  }
  async remove(id) {
    await this.store.modifyRecord(PHONES, async current => {
      const rows = records(current)
      if (!rows.some(r => r.id === id)) return undefined
      return { kind: 'grant', payload: { phones: rows.filter(r => r.id !== id) } }
    })
  }
}
