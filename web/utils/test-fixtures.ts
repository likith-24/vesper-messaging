import type { Account } from './api'

// The local acceptance harness gives each test account a six-hex run suffix.
export function isTestFixture({name, handle}: Pick<Account, 'name' | 'handle'>) {
  const match = /^(alex|river|observer)_([0-9a-f]{6})$/.exec(handle)
  if (match) return name === match[1][0].toUpperCase() + match[1].slice(1) + ' ' + match[2]
  return name === 'Signup check' && /^check_[0-9]{13}$/.test(handle)
}
