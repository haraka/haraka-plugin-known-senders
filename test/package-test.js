import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)

describe('package entry', () => {
  it('import() exposes the plugin', async () => {
    const plugin = await import('haraka-plugin-known-senders')
    assert.equal(typeof plugin.register, 'function')
    assert.equal(typeof plugin.get_recipient_domains_by_txn, 'function')
  })

  it('require() returns the same module, as plugin loaders do', async () => {
    const plugin = require('haraka-plugin-known-senders')
    const esm = await import('haraka-plugin-known-senders')
    assert.equal(plugin.has_spf_match, esm.has_spf_match)
  })

  it('rejects deep imports', async () => {
    await assert.rejects(
      import('haraka-plugin-known-senders/config/known-senders.ini'),
      {
        code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
      },
    )
  })
})
